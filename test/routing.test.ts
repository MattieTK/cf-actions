import { describe, expect, it } from "vitest";
import { routeJob } from "../src/routing";
import { parseSettings } from "../src/settings";
import { parseRunnerName, runnerNameFor, sizeByLabel } from "../src/sizes";

const settings = parseSettings({});
const privateJob = (labels: string[], owner = "acme") => ({ labels, owner, privateRepo: true });

describe("routeJob", () => {
	it("accepts a single size label", () => {
		const decision = routeJob(privateJob(["cf-2cpu"]), settings);
		expect(decision).toMatchObject({ kind: "accept", size: { label: "cf-2cpu" } });
	});

	it("accepts the generic self-hosted labels alongside a size, in any case", () => {
		const decision = routeJob(privateJob(["self-hosted", "Linux", "x64", "CF-4CPU"]), settings);
		expect(decision).toMatchObject({ kind: "accept", size: { label: "cf-4cpu" } });
	});

	it("ignores GitHub-hosted labels", () => {
		expect(routeJob(privateJob(["ubuntu-latest"]), settings)).toMatchObject({ kind: "ignore" });
	});

	it("refuses jobs that also require labels our runners do not have", () => {
		const decision = routeJob(privateJob(["cf-2cpu", "gpu"]), settings);
		expect(decision).toEqual({ kind: "refuse", reason: "unsupported labels: gpu" });
	});

	it("refuses a size that does not exist, which is probably a typo", () => {
		const decision = routeJob(privateJob(["cf-8cpu"]), settings);
		expect(decision).toEqual({ kind: "refuse", reason: "no such size: cf-8cpu (use cf-1cpu, cf-2cpu, cf-4cpu)" });
		expect(routeJob(privateJob(["cf-deploy"]), settings)).toMatchObject({ kind: "ignore" });
	});

	it("refuses jobs asking for two sizes", () => {
		expect(routeJob(privateJob(["cf-2cpu", "cf-4cpu"]), settings)).toMatchObject({ kind: "refuse" });
	});

	it("refuses public repositories unless allowed", () => {
		const job = { labels: ["cf-2cpu"], owner: "acme", privateRepo: false };
		expect(routeJob(job, settings)).toMatchObject({ kind: "refuse" });
		expect(routeJob(job, parseSettings({ ALLOW_PUBLIC_REPOS: "true" }))).toMatchObject({ kind: "accept" });
	});

	it("enforces ALLOWED_OWNERS case-insensitively", () => {
		const restricted = parseSettings({ ALLOWED_OWNERS: "Acme, other-org" });
		expect(routeJob(privateJob(["cf-2cpu"], "ACME"), restricted)).toMatchObject({ kind: "accept" });
		expect(routeJob(privateJob(["cf-2cpu"], "intruder"), restricted)).toMatchObject({ kind: "refuse" });
	});
});

describe("runner names", () => {
	it("round-trips size and job ID", () => {
		const size = sizeByLabel("cf-1cpu")!;
		const name = runnerNameFor(size, 41234567890);
		expect(name).toBe("cf-1cpu-41234567890");
		expect(parseRunnerName(name)).toEqual({ size, jobId: 41234567890, attempt: 1 });
	});

	it("suffixes later launch attempts for the same job, and parses them back", () => {
		const size = sizeByLabel("cf-2cpu")!;
		expect(runnerNameFor(size, 777, 1)).toBe("cf-2cpu-777");
		expect(runnerNameFor(size, 777, 2)).toBe("cf-2cpu-777-2");
		expect(parseRunnerName("cf-2cpu-777-2")).toEqual({ size, jobId: 777, attempt: 2 });
	});

	it("rejects names that are not ours", () => {
		expect(parseRunnerName("GitHub Actions 12")).toBeUndefined();
		expect(parseRunnerName("cf-3cpu-1")).toBeUndefined();
		expect(parseRunnerName(null)).toBeUndefined();
		// Attempt 1 has no suffix, so "-1" (or "-0") is never one of our names.
		expect(parseRunnerName("cf-2cpu-777-1")).toBeUndefined();
		expect(parseRunnerName("cf-2cpu-777-0")).toBeUndefined();
	});
});

describe("parseSettings", () => {
	it("prefers values from the dashboard over the configuration", () => {
		const parsed = parseSettings({ IDLE_TIMEOUT_MINUTES: "5", MAX_RUNNERS_PER_SIZE: "3" }, { MAX_RUNNERS_PER_SIZE: 20, MAX_JOB_MINUTES: 90 });
		expect(parsed).toMatchObject({ maxRunnersPerSize: 20, maxJobMs: 90 * 60_000, idleTimeoutMs: 5 * 60_000 });
	});

	it("uses defaults for missing or invalid values", () => {
		const parsed = parseSettings({ IDLE_TIMEOUT_MINUTES: "abc", MAX_JOB_MINUTES: "-5", RUNNER_GROUP_ID: "" });
		expect(parsed).toMatchObject({ idleTimeoutMs: 600_000, maxJobMs: 21_600_000, runnerGroupId: 1, allowPublicRepos: false });
		expect(parsed.allowedOwners.size).toBe(0);
	});

	it("parses configured values", () => {
		const parsed = parseSettings({ IDLE_TIMEOUT_MINUTES: "5", MAX_JOB_MINUTES: "60", RUNNER_GROUP_ID: "7" });
		expect(parsed).toMatchObject({ idleTimeoutMs: 300_000, maxJobMs: 3_600_000, runnerGroupId: 7 });
	});
});
