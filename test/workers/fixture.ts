import { env } from "cloudflare:test";
import type { AppEnv } from "../../src/launch";
import worker from "../../src/index";

/** A dashboard with its own ledger and App registry, a fake GitHub and a fake runner. */
export async function dashboard(options: { actions?: "read" | "write" } = {}) {
	const ledger = env.JOB_LEDGER.getByName(crypto.randomUUID());
	const registry = env.APP_REGISTRY.getByName(crypto.randomUUID());
	const github = new Map<string, () => Response>();
	const calls: string[] = [];
	const launches: string[] = [];

	// The installation token is cached per App and installation, so each dashboard gets its own App.
	const appId = crypto.getRandomValues(new Uint32Array(1))[0]!;
	const pair = (await crypto.subtle.generateKey(
		{ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" },
		true,
		["sign", "verify"],
	)) as CryptoKeyPair;
	const der = new Uint8Array((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
	const privateKey = `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
	const addApp = () =>
		registry.saveApp({
			appId,
			slug: "cf-actions-x",
			name: "cf-actions-x",
			ownerLogin: "acme",
			ownerType: "Organization",
			htmlUrl: "https://github.com/apps/cf-actions-x",
			privateKey,
			webhookSecret: "secret",
		});

	const fakeFetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		const url = new URL(String(input));
		if (url.pathname.endsWith("/access_tokens")) {
			return Response.json({
				token: "t",
				expires_at: new Date(Date.now() + 3_600_000).toISOString(),
				permissions: { actions: options.actions ?? "read" },
			});
		}
		const key = `${init?.method ?? "GET"} ${url.pathname}`;
		calls.push(key);
		return github.get(key)?.() ?? Response.json({ message: "Not Found" }, { status: 404 });
	};

	const exports = {
		JobLedger: { getByName: () => ledger },
		AppRegistry: { getByName: () => registry },
		JobRunner: {
			getByName: (name: string) => ({
				launch: async () => {
					launches.push(name);
					return "started";
				},
			}),
		},
	};
	const ctx = (access: boolean) =>
		({ exports, waitUntil: () => undefined, passThroughOnException: () => undefined, access: access ? {} : undefined }) as unknown as ExecutionContext;

	const request = async (path: string, init: RequestInit & { access?: boolean } = {}) => {
		const original = globalThis.fetch;
		globalThis.fetch = fakeFetch as typeof fetch;
		try {
			const request = new Request(`https://ci.example${path}`, init) as Parameters<typeof worker.fetch>[0];
			return await worker.fetch(request, env as unknown as Env, ctx(init.access ?? true));
		} finally {
			globalThis.fetch = original;
		}
	};
	const appEnv = { ...env, objects: exports } as unknown as AppEnv;
	return { ledger, registry, github, calls, launches, appId, addApp, request, appEnv };
}
