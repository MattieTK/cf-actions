// The test farm: receives bundled test shards and runs each one in its own Dynamic Worker.
//
// Two ways to fan out, selected with `?via=`:
//   worker  the Worker that received the request loads the Dynamic Worker itself
//   do      the Worker hands the shard to a Durable Object (one per shard), which loads it
// `POST /run` runs one shard per request. `POST /batch` takes many and streams results back as
// NDJSON, so one upload can fan out on Cloudflare's side.
import { DurableObject } from "cloudflare:workers";
import HARNESS from "./generated/harness.txt";

export interface Shard {
	/** Content hash of the bundle. A Dynamic Worker is cached and billed by ID and code. */
	id: string;
	code: string;
}

interface ShardOutcome {
	id: string;
	ok: boolean;
	files?: unknown[];
	error?: string;
	/** The isolate had already run this shard, and these are that run's results. */
	reused?: boolean;
	/** Wall-clock time to load and run the shard, measured around the Dynamic Worker call. */
	wallMs: number;
	/** Identifies the isolate that loaded the Dynamic Worker, to count how many served a run. */
	isolate: string;
	via: "worker" | "do";
	colo?: string;
}

let isolateId: string | undefined;

async function runShard(env: Env, shard: Shard, via: "worker" | "do"): Promise<ShardOutcome> {
	// Random values are not available at global scope, so the isolate is named on first use.
	isolateId ??= crypto.randomUUID().slice(0, 8);
	const started = Date.now();
	try {
		const worker = env.LOADER.get(shard.id, async () => ({
			compatibilityDate: "2026-10-01",
			compatibilityFlags: ["nodejs_compat"],
			mainModule: "shard.js",
			modules: { "shard.js": shard.code, "harness.js": HARNESS },
			// Unit tests should not reach the network. Give shards an outbound to allow it.
			globalOutbound: null,
		}));
		const response = await worker.getEntrypoint().fetch("http://shard/run");
		const body = (await response.json()) as { ok: boolean; files?: unknown[]; error?: string; reused?: boolean };
		return { id: shard.id, ...body, wallMs: Date.now() - started, isolate: isolateId, via };
	} catch (error) {
		const message = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
		return { id: shard.id, ok: false, error: message, wallMs: Date.now() - started, isolate: isolateId, via };
	}
}

/** One instance per shard, so shards do not share the isolate of the Worker that received them. */
export class ShardRunner extends DurableObject<Env> {
	async run(shard: Shard): Promise<ShardOutcome> {
		return runShard(this.env, shard, "do");
	}
}

function dispatch(env: Env, shard: Shard, via: "worker" | "do", hint: string | null, runId: string): Promise<ShardOutcome> {
	if (via === "worker") return runShard(env, shard, "worker");
	// Named per run as well as per shard: a Durable Object runs one shard and is never reused.
	const id = env.SHARD_RUNNER.idFromName(`${runId}:${shard.id}`);
	const options = hint ? { locationHint: hint as DurableObjectLocationHint } : undefined;
	return env.SHARD_RUNNER.get(id, options).run(shard) as Promise<ShardOutcome>;
}

function authorised(request: Request, token: string | undefined): boolean {
	if (!token) return false;
	const given = new TextEncoder().encode(request.headers.get("Authorization") ?? "");
	const expected = new TextEncoder().encode(`Bearer ${token}`);
	if (given.byteLength !== expected.byteLength) return false;
	return crypto.subtle.timingSafeEqual(given, expected);
}

/** Runs tasks with at most `limit` in flight, calling `onDone` as each finishes. */
async function pool<T>(tasks: (() => Promise<T>)[], limit: number, onDone: (value: T) => void): Promise<void> {
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
		while (next < tasks.length) onDone(await tasks[next++]!());
	});
	await Promise.all(workers);
}

export default {
	async fetch(request, env): Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/healthz") return new Response("ok");
		if (!authorised(request, env.FARM_TOKEN)) return new Response("unauthorised", { status: 401 });
		if (request.method !== "POST") return new Response("POST a shard", { status: 405 });

		const via = url.searchParams.get("via") === "do" ? "do" : "worker";
		const hint = url.searchParams.get("hint");
		const runId = url.searchParams.get("run") ?? crypto.randomUUID();
		const colo = (request.cf?.colo as string | undefined) ?? "local";

		if (url.pathname === "/run") {
			const shard = (await request.json()) as Shard;
			return Response.json({ ...(await dispatch(env, shard, via, hint, runId)), colo });
		}

		if (url.pathname === "/batch") {
			const { shards } = (await request.json()) as { shards: Shard[] };
			// A Worker request may have 4 distinct Dynamic Workers in flight. Durable Object calls
			// are subrequests, so they can all go out at once.
			// `?limit=` overrides this, to see what the platform does beyond its documented limit.
			const limit = Number(url.searchParams.get("limit")) || (via === "worker" ? 4 : shards.length);
			const { readable, writable } = new TransformStream();
			const writer = writable.getWriter();
			const encoder = new TextEncoder();
			const work = pool(
				shards.map((shard) => () => dispatch(env, shard, via, hint, runId)),
				limit,
				(outcome) => void writer.write(encoder.encode(`${JSON.stringify({ ...outcome, colo })}\n`)),
			).finally(() => writer.close());
			work.catch((error: unknown) => console.error("batch failed", error));
			return new Response(readable, { headers: { "Content-Type": "application/x-ndjson" } });
		}

		return new Response("not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
