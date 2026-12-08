import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

// cloudflare.config.ts imports the Worker entrypoint, which needs the Workers runtime. Only the
// configuration object matters here.
vi.mock("../src/index", () => ({ default: {} }));

/**
 * The project deploys with either `cf` (cloudflare.config.ts) or Wrangler (wrangler.jsonc). Both
 * files describe the same Worker by hand, so this reduces each to one shape and compares them.
 */
interface Shape {
	name: string;
	compatibilityDate: string;
	observability: boolean;
	crons: string[];
	vars: Record<string, string>;
	/** Binding name → Durable Object class. */
	durableObjects: Record<string, string>;
	sqliteClasses: string[];
	/** Durable Object class → its container application. */
	containers: Record<string, { name: string; dockerfile: string; instanceType: string; maxInstances: number; gracePeriod: number }>;
}

type Loose = any;

function parseJsonc(text: string): Loose {
	// Drop comments, keeping string contents (URLs contain `//`).
	return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/.*$|\/\*[\s\S]*?\*\//gm, "$1"));
}

function fromWrangler(config: Loose): Shape {
	return {
		name: config.name,
		compatibilityDate: config.compatibility_date,
		observability: config.observability?.enabled === true,
		crons: [...(config.triggers?.crons ?? [])].sort(),
		vars: config.vars ?? {},
		durableObjects: Object.fromEntries(
			config.durable_objects.bindings.map((binding: Loose) => [binding.name, binding.class_name]),
		),
		sqliteClasses: config.migrations.flatMap((migration: Loose) => migration.new_sqlite_classes ?? []).sort(),
		containers: Object.fromEntries(
			config.containers.map((container: Loose) => [
				container.class_name,
				{
					name: container.name,
					dockerfile: container.image,
					instanceType: container.instance_type,
					maxInstances: container.max_instances,
					gracePeriod: container.rollout_active_grace_period,
				},
			]),
		),
	};
}

function fromCf(config: Loose): Shape {
	const worker = config.worker;
	const env = Object.entries<Loose>(worker.env);
	const exported = Object.entries<Loose>(worker.exports).filter(([, value]) => value.type === "durable-object");
	return {
		name: worker.name,
		compatibilityDate: worker.compatibilityDate,
		observability: worker.observability?.enabled === true,
		crons: worker.triggers
			.filter((trigger: Loose) => trigger.type === "scheduled")
			.map((trigger: Loose) => trigger.schedule)
			.sort(),
		vars: Object.fromEntries(env.filter(([, value]) => value.type === "text").map(([key, value]) => [key, value.value])),
		durableObjects: Object.fromEntries(
			env.filter(([, value]) => value.type === "durable-object").map(([key, value]) => [key, value.exportName]),
		),
		sqliteClasses: exported
			.filter(([, value]) => value.storage === "sqlite")
			.map(([className]) => className)
			.sort(),
		containers: Object.fromEntries(
			exported
				.filter(([, value]) => value.container)
				.map(([className, value]) => [
					className,
					{
						name: value.container.name,
						dockerfile: value.container.image.dockerfile,
						instanceType: value.container.instanceType,
						maxInstances: value.container.maxInstances,
						gracePeriod: value.container.rollout.activeGracePeriod,
					},
				]),
		),
	};
}

describe("config parity", () => {
	it("wrangler.jsonc describes the same Worker as cloudflare.config.ts", async () => {
		const cf = (await import("../cloudflare.config")).default;
		const wrangler = parseJsonc(readFileSync(join(__dirname, "..", "wrangler.jsonc"), "utf8"));
		expect(fromWrangler(wrangler)).toEqual(fromCf(cf));
	});

	it("declares the secrets the Worker reads only in the cf config, never as plain vars", async () => {
		const cf = (await import("../cloudflare.config")).default as Loose;
		const secrets = Object.entries<Loose>(cf.worker.env)
			.filter(([, value]) => value.type === "secret")
			.map(([key]) => key)
			.sort();
		expect(secrets).toEqual(["ADMIN_TOKEN", "ENCRYPTION_KEY"]);
		const wrangler = parseJsonc(readFileSync(join(__dirname, "..", "wrangler.jsonc"), "utf8"));
		for (const secret of secrets) expect(wrangler.vars).not.toHaveProperty(secret);
	});
});
