import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { accessRules, missingAccessApps, workerNameFromConfig } from "../scripts/setup-worker.mjs";

const worker = { id: "w1", name: "cf-actions" };
const host = "cf-actions.example.workers.dev";
const include = [{ email: { email: "me@example.com" } }];

describe("workerNameFromConfig", () => {
	it("reads the name from the real config", () => {
		expect(workerNameFromConfig(readFileSync("cloudflare.config.ts", "utf8"))).toBe("cf-actions");
	});
});

describe("accessRules", () => {
	it("allows account members by default", () => {
		expect(accessRules("", "acc")).toEqual([{ cloudflare_account_member: { account_id: "acc" } }]);
	});

	it("accepts addresses and domains", () => {
		expect(accessRules("me@example.com, @example.org", "acc")).toEqual([
			{ email: { email: "me@example.com" } },
			{ email_domain: { domain: "example.org" } },
		]);
	});

	it("refuses anything else rather than guessing", () => {
		for (const answer of ["example.com", "me@", "everyone"]) {
			expect(() => accessRules(answer, "acc")).toThrow("not an email address");
		}
	});
});

describe("missingAccessApps", () => {
	it("opens the webhook before it protects the Worker", () => {
		const apps = missingAccessApps({ worker, hosts: [host], apps: [], include });
		expect(apps.map((app) => [app.destinations, app.policies[0].decision])).toEqual([
			[[{ type: "public", uri: `${host}/webhook` }], "bypass"],
			[[{ type: "worker", worker_id: "w1" }], "allow"],
		]);
		expect(apps[1].policies[0].include).toEqual(include);
	});

	it("keeps applications that are already there", () => {
		const existing = [{ destinations: [{ type: "worker", worker_id: "w1" }] }, { type: "warp" }];
		const apps = missingAccessApps({ worker, hosts: [host], apps: existing, include });
		expect(apps.map((app) => app.policies[0].decision)).toEqual(["bypass"]);
		expect(missingAccessApps({ worker, hosts: [host], apps: [...existing, ...apps], include })).toEqual([]);
	});

	it("does not count another Worker's application", () => {
		const existing = [{ destinations: [{ type: "worker", worker_id: "w2" }] }];
		expect(missingAccessApps({ worker, hosts: [host], apps: existing, include })).toHaveLength(2);
	});
});
