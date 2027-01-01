import { env, runInDurableObject } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import type { AppRegistry } from "../../src/durable/app-registry";
import { JobLedger, retryDelayMs } from "../../src/durable/job-ledger";
import type { LaunchRequest } from "../../src/launch";

// A fresh Durable Object per test keeps tests independent of storage isolation settings.
const ledger = () => env.JOB_LEDGER.getByName(crypto.randomUUID());
const registry = () => env.APP_REGISTRY.getByName(crypto.randomUUID());

const RUN = { runId: 50, runAttempt: 1, workflowName: "CI", repoFullName: "acme/app" };
const MINUTE = 60_000;
const T0 = Date.parse("2026-10-11T12:00:00Z");

function request(jobId: number): LaunchRequest {
	return {
		runnerName: `cf-2cpu-${jobId}`,
		size: "cf-2cpu",
		jobId,
		appId: 1,
		installationId: 2,
		owner: "acme",
		ownerType: "Organization",
		repo: "app",
		repoFullName: "acme/app",
	};
}

describe("JobLedger", () => {
	it("records each runner once", async () => {
		const stub = ledger();
		expect(await stub.recordQueued(request(1), "test", T0)).toBe(true);
		expect(await stub.recordQueued(request(1), "test", T0 + 5)).toBe(false);
		const row = await stub.get("cf-2cpu-1");
		expect(row).toMatchObject({ status: "pending", jobName: "test", createdAt: T0, launchAttempts: 0 });
	});

	it("counts launch attempts and reports the row's age", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		expect(await stub.markLaunchAttempt("cf-2cpu-1", T0 + 1)).toEqual({ attempts: 1, createdAt: T0 });
		expect(await stub.markLaunchAttempt("cf-2cpu-1", T0 + 2)).toEqual({ attempts: 2, createdAt: T0 });
		expect(await stub.markLaunchAttempt("cf-2cpu-missing", T0)).toBeNull();
	});

	it("backs off re-drives: 1, 2, 4, 8, then at most 15 minutes after the last attempt", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		const due = async (now: number) => (await stub.listStuckPending(now, now)).map((r) => r.runnerName);

		expect(await due(T0 + 3 * MINUTE)).toEqual(["cf-2cpu-1"]); // never attempted

		let last = T0 + 3 * MINUTE;
		for (const [attempt, wait] of [
			[1, 1],
			[2, 2],
			[3, 4],
			[4, 8],
			[5, 15],
			[9, 15],
		] as const) {
			while ((await stub.markLaunchAttempt("cf-2cpu-1", last))!.attempts < attempt) {}
			expect(await due(last + wait * MINUTE - 1)).toEqual([]);
			expect(await due(last + wait * MINUTE)).toEqual(["cf-2cpu-1"]);
			last += wait * MINUTE;
		}
	});

	it("cancels a pending relaunch that is no longer needed, and stops re-driving it", async () => {
		const stub = ledger();
		await stub.recordQueued({ ...request(1), runnerName: "cf-2cpu-1-2" }, "test", T0);
		await stub.cancelPending("cf-2cpu-1-2", "job is no longer queued (completed)");
		expect(await stub.get("cf-2cpu-1-2")).toMatchObject({ status: "cancelled", error: "job is no longer queued (completed)" });
		expect(await stub.listStuckPending(T0 + 10 * MINUTE, T0 + 10 * MINUTE)).toEqual([]);
	});

	it("leaves rows that are not pending alone when cancelling", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		await stub.cancelPending("cf-2cpu-1", "not needed");
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "running", error: null });
	});

	it("does not re-drive rows that are no longer pending", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.markLaunchFailed("cf-2cpu-1", "boom", true);
		expect(await stub.listStuckPending(T0 + MINUTE, T0 + MINUTE)).toEqual([]);
		expect((await stub.get("cf-2cpu-1"))!.status).toBe("failed");
	});

	it("keeps a launch pending on a retryable failure", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.markLaunchFailed("cf-2cpu-1", "no capacity", false);
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "pending", error: "no capacity" });
	});

	it("limits how many runners of a size hold a slot, and frees slots as runners end", async () => {
		const stub = ledger();
		for (const id of [1, 2, 3, 4]) await stub.recordQueued(request(id), "test", T0);
		const claim = (id: number, size = "cf-2cpu") => stub.claimSlot(`cf-2cpu-${id}`, size, 2);
		// Claimed together, as a burst of webhooks would.
		expect(await Promise.all([claim(1), claim(2), claim(3)])).toEqual([true, true, false]);
		expect(await claim(1)).toBe(true); // already holds one
		expect(await claim(4, "cf-4cpu")).toBe(true); // sizes are counted separately

		await stub.markRunning("cf-2cpu-1", 77, T0);
		expect(await claim(3)).toBe(false);
		await stub.markStopped("cf-2cpu-1", { stoppedAt: T0 + 10, exitCode: 0, reason: "exit" });
		expect(await claim(3)).toBe(true);

		// A failed launch gives its slot up until it is retried.
		await stub.markLaunchFailed("cf-2cpu-2", "boom", false);
		await stub.recordQueued(request(5), "test", T0);
		expect(await claim(5)).toBe(true);
		expect(await claim(2)).toBe(false);
	});

	it("keeps the slot of a cancelled job whose container is still running", async () => {
		const stub = ledger();
		for (const id of [1, 2]) await stub.recordQueued(request(id), "test", T0);
		await stub.claimSlot("cf-2cpu-1", "cf-2cpu", 1);
		await stub.recordCompleted({ runnerName: null, jobId: 1, jobName: "test", conclusion: "cancelled", startedAt: null, completedAt: T0 + 5, run: RUN });
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		expect(await stub.claimSlot("cf-2cpu-2", "cf-2cpu", 1)).toBe(false);
		await stub.markStopped("cf-2cpu-1", { stoppedAt: T0 + 20, exitCode: 0, reason: "exit" });
		expect(await stub.claimSlot("cf-2cpu-2", "cf-2cpu", 1)).toBe(true);
	});

	it("puts a runner whose container never started back in the queue", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		await stub.markStartFailed("cf-2cpu-1", "no capacity", false);
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "pending", startedAt: null, runnerId: null, error: "no capacity" });
		await stub.markRunning("cf-2cpu-1", 78, T0 + 20);
		await stub.markStartFailed("cf-2cpu-1", "no capacity", true);
		expect((await stub.get("cf-2cpu-1"))!.status).toBe("failed");
	});

	it("closes a lost row at the best known time without overwriting a real stop", async () => {
		const stub = ledger();
		for (const id of [1, 2]) await stub.recordQueued(request(id), "test", T0);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		await stub.recordCompleted({ runnerName: "cf-2cpu-1", jobId: 1, jobName: "test", conclusion: "success", startedAt: T0 + 20, completedAt: T0 + 80, run: RUN });
		await stub.markLost("cf-2cpu-1");
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "stopped", stoppedAt: T0 + 80, stopReason: "lost" });
		await stub.markStopped("cf-2cpu-2", { stoppedAt: T0 + 5, exitCode: 0, reason: "exit" });
		await stub.markLost("cf-2cpu-2");
		expect(await stub.get("cf-2cpu-2")).toMatchObject({ stoppedAt: T0 + 5, stopReason: "exit" });
	});

	it("marks running, and recovers failed rows whose container did start", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.markLaunchFailed("cf-2cpu-1", "timeout", true);
		expect(await stub.markRunning("cf-2cpu-1", 77, T0 + 10)).toEqual({ cancelled: false });
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "running", runnerId: 77, startedAt: T0 + 10, error: null });
	});

	it("keeps a cancelled row cancelled when its container starts late, and says so", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.recordCompleted({ runnerName: null, jobId: 1, jobName: "test", conclusion: "cancelled", startedAt: null, completedAt: T0 + 5, run: RUN });
		expect(await stub.markRunning("cf-2cpu-1", 77, T0 + 10)).toEqual({ cancelled: true });
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "cancelled", startedAt: T0 + 10 });
	});

	it("records a stop once, idempotently", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		await stub.noteStopReason("cf-2cpu-1", "idle-timeout");
		await stub.markStopped("cf-2cpu-1", { stoppedAt: T0 + 100, exitCode: 0, reason: "exit" });
		await stub.markStopped("cf-2cpu-1", { stoppedAt: T0 + 999, exitCode: 1, reason: "lost" });
		expect(await stub.get("cf-2cpu-1")).toMatchObject({
			status: "stopped",
			stoppedAt: T0 + 100,
			exitCode: 0,
			stopReason: "idle-timeout",
		});
	});

	it("records assignment and completion against the runner that ran the job", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "first", T0);
		await stub.recordQueued(request(2), "second", T0);
		// Job 2 ran on the runner launched for job 1.
		await stub.recordAssigned("cf-2cpu-1", 2, "second", T0 + 20, RUN);
		const result = await stub.recordCompleted({
			runnerName: "cf-2cpu-1",
			jobId: 2,
			jobName: "second",
			conclusion: "success",
			startedAt: T0 + 20,
			completedAt: T0 + 80, run: RUN,
		});
		expect(result).toEqual({ launched: true, runActive: false });
		expect(await stub.get("cf-2cpu-1")).toMatchObject({
			assignedJobId: 2,
			assignedJobName: "second",
			jobStartedAt: T0 + 20,
			jobCompletedAt: T0 + 80,
			conclusion: "success",
		});
		// Job 2 completed, so the runner launched for it must not be re-driven any more.
		expect((await stub.get("cf-2cpu-2"))!.status).toBe("cancelled");
	});

	it("tells the caller when a completed job was never launched", async () => {
		const stub = ledger();
		const result = await stub.recordCompleted({ runnerName: null, jobId: 5, jobName: "x", conclusion: "cancelled", startedAt: null, completedAt: T0, run: RUN });
		expect(result).toEqual({ launched: false, runActive: false });
	});

	it("lists overdue running rows and prunes old ones", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "old", T0);
		await stub.markRunning("cf-2cpu-1", 1, T0);
		await stub.recordQueued(request(2), "new", T0 + 60 * MINUTE);
		await stub.markRunning("cf-2cpu-2", 2, T0 + 60 * MINUTE);
		expect((await stub.listOverdueRunning(T0 + MINUTE)).map((r) => r.runnerName)).toEqual(["cf-2cpu-1"]);
		expect(await stub.prune(T0 + MINUTE)).toBe(1);
		expect((await stub.listRecent(10)).map((r) => r.runnerName)).toEqual(["cf-2cpu-2"]);
	});

	const run = (runId: number, attempt = 1, repo = "app") => ({
		runId,
		appId: 1,
		installationId: 2,
		owner: "acme",
		repo,
		repoFullName: `acme/${repo}`,
		attempt,
		workflowName: "CI",
		branch: "main",
		sha: "abc",
	});
	const details = (overrides = {}) => ({
		attempt: 1,
		title: "Fix the build",
		workflowName: "CI",
		event: "push",
		branch: "main",
		sha: "abc",
		pullRequest: null,
		status: "completed",
		conclusion: "success",
		createdAt: T0,
		startedAt: T0,
		completedAt: T0 + MINUTE,
		...overrides,
	});

	it("adds the new columns to a table from an earlier release, keeping its rows", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "old", T0);
		await runInDurableObject(stub, async (_instance: JobLedger, state) => {
			for (const index of ["runners_run", "runners_assigned_run"]) state.storage.sql.exec(`DROP INDEX ${index}`);
			for (const column of ["run_id", "run_attempt", "workflow_name", "assigned_repo_full_name", "assigned_run_id", "assigned_run_attempt", "assigned_workflow_name"]) {
				state.storage.sql.exec(`ALTER TABLE runners DROP COLUMN ${column}`);
			}
			new JobLedger(state, env as unknown as Env);
		});
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ jobName: "old", runId: null, assignedRunId: null });
		await stub.recordQueued(request(2), "new", T0 + 1, RUN);
		expect(await stub.get("cf-2cpu-2")).toMatchObject({ runId: 50, runAttempt: 1, workflowName: "CI" });
		expect((await stub.listWithoutRun(10)).map((row) => row.jobId)).toEqual([1]);
		await stub.setRun(1, null);
		expect(await stub.listWithoutRun(10)).toEqual([]);
		expect((await stub.get("cf-2cpu-1"))!.runId).toBeNull();
	});

	it("keeps a relaunched job in its run", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0, RUN);
		await stub.recordQueued({ ...request(1), runnerName: "cf-2cpu-1-2" }, "test", T0 + 10);
		expect(await stub.get("cf-2cpu-1-2")).toMatchObject({ runId: 50, runAttempt: 1, workflowName: "CI" });
	});

	it("asks for a run's details once per attempt, and again if that failed", async () => {
		const stub = ledger();
		expect(await stub.recordRun(run(50), T0)).toBe(true);
		expect(await stub.recordRun(run(50), T0 + 1)).toBe(true);
		await stub.saveRunDetails(50, details(), T0 + 2);
		expect(await stub.recordRun(run(50), T0 + 3)).toBe(false);
		expect(await stub.getRun(50)).toMatchObject({ title: "Fix the build", status: "completed", completedAt: T0 + MINUTE });

		expect(await stub.recordRun(run(50, 2), T0 + 2 * MINUTE)).toBe(true);
		// A late answer about the first attempt does not end the second.
		await stub.saveRunDetails(50, details(), T0 + 2 * MINUTE + 1);
		expect(await stub.getRun(50)).toMatchObject({ attempt: 2, status: "queued", conclusion: null, completedAt: null });
	});

	it("lists runs by state, repository and result, and the newest run of each repository", async () => {
		const stub = ledger();
		const add = async (id: number, repo: string, at: number, overrides: object) => {
			await stub.recordRun(run(id, 1, repo), at);
			await stub.saveRunDetails(id, details({ startedAt: at, ...overrides }), at + 1);
		};
		await add(1, "app", T0, {});
		await add(2, "app", T0 + 10, { conclusion: "timed_out" });
		await add(3, "site", T0 + 20, { conclusion: "cancelled" });
		await add(4, "site", T0 + 30, { status: "in_progress", conclusion: null, completedAt: null });
		const ids = (runs: { runId: number }[]) => runs.map((r) => r.runId);
		expect(ids(await stub.listActiveRuns())).toEqual([4]);
		expect(ids(await stub.listActiveRuns("acme/app"))).toEqual([]);
		expect(ids(await stub.listFinishedRuns({}, 10))).toEqual([3, 2, 1]);
		expect(ids(await stub.listFinishedRuns({}, 1, 1))).toEqual([2]);
		expect(ids(await stub.listFinishedRuns({ repo: "acme/app" }, 10))).toEqual([2, 1]);
		expect(ids(await stub.listFinishedRuns({ result: "failed" }, 10))).toEqual([2]);
		expect(ids(await stub.listFinishedRuns({ result: "cancelled" }, 10))).toEqual([3]);
		expect(ids(await stub.listRepositories())).toEqual([4, 2]);
		expect(ids(await stub.listRunsToCheck(T0 + MINUTE, 10))).toEqual([4]);
		expect(ids(await stub.listRunsToCheck(T0, 10))).toEqual([]);
	});

	it("says whether a run still has jobs here", async () => {
		const stub = ledger();
		for (const id of [1, 2]) await stub.recordQueued(request(id), "test", T0, RUN);
		const complete = (jobId: number) =>
			stub.recordCompleted({ runnerName: `cf-2cpu-${jobId}`, jobId, jobName: "test", conclusion: "success", startedAt: T0, completedAt: T0 + 5, run: RUN });
		expect(await complete(1)).toEqual({ launched: true, runActive: true });
		expect(await complete(2)).toEqual({ launched: true, runActive: false });
		expect((await stub.listForRuns([50])).map((row) => row.jobId)).toEqual([1, 2]);
	});

	it("keeps the result of a job that was cancelled while its runner was starting", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0, RUN);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		await stub.recordCompleted({ runnerName: null, jobId: 1, jobName: "test", conclusion: "cancelled", startedAt: null, completedAt: T0 + 20, run: RUN });
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "running", conclusion: "cancelled" });
		// The idle runner then takes another job, so the result is no longer about this runner.
		await stub.recordAssigned("cf-2cpu-1", 2, "other", T0 + 30, { ...RUN, runId: 51 });
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ conclusion: null, runId: 50, assignedRunId: 51 });
	});

	it("reports what needs attention now", async () => {
		const stub = ledger();
		for (const id of [1, 2, 3]) await stub.recordQueued(request(id), "test", T0 + id, RUN);
		await stub.claimSlot("cf-2cpu-1", "cf-2cpu", 5);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 10);
		await stub.markLaunchFailed("cf-2cpu-2", "no capacity", true);
		for (const jobId of [8, 9]) {
			await stub.recordRefusal({ jobId, repoFullName: "acme/open", jobName: `job ${jobId}`, runId: 60, reason: "public repository" }, T0 + jobId);
		}
		const snapshot = await stub.liveSnapshot(T0);
		expect(snapshot.active.map((row) => row.jobId)).toEqual([1, 3]);
		expect(snapshot.slots).toEqual({ "cf-2cpu": 1 });
		expect(snapshot.failedLaunches.map((row) => row.jobId)).toEqual([2]);
		expect(snapshot.refusals).toEqual([
			{ repoFullName: "acme/open", reason: "public repository", jobs: 2, latestAt: T0 + 9, latestJobId: 9, latestRunId: 60, latestJobName: "job 9" },
		]);
		expect(snapshot.runnerTooOld).toBe(false);
		// Finished some other way: no longer a problem.
		await stub.recordCompleted({ runnerName: null, jobId: 2, jobName: "test", conclusion: "cancelled", startedAt: null, completedAt: T0 + 20, run: RUN });
		expect((await stub.liveSnapshot(T0)).failedLaunches).toEqual([]);
		expect((await stub.liveSnapshot(T0 + MINUTE)).refusals).toEqual([]);
	});

	it("notices that GitHub refuses the runner version, until a job starts again", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0, RUN);
		await stub.markRunning("cf-2cpu-1", 77, T0 + 1);
		await stub.markStopped("cf-2cpu-1", { stoppedAt: T0 + 5, exitCode: 7, reason: "runner version too old: redeploy" });
		expect((await stub.liveSnapshot(T0)).runnerTooOld).toBe(true);
		await stub.recordQueued(request(2), "test", T0 + 10, RUN);
		await stub.recordAssigned("cf-2cpu-2", 2, "test", T0 + 20, RUN);
		expect((await stub.liveSnapshot(T0)).runnerTooOld).toBe(false);
	});

	it("remembers since when an App's checks have failed", async () => {
		const stub = ledger();
		const check = async () => (await stub.liveSnapshot(T0)).checks[0];
		await stub.recordAppCheck(1, T0, { undelivered: 2 });
		expect(await check()).toEqual({ appId: 1, checkedAt: T0, failingSince: null, error: null, undelivered: 2 });
		await stub.recordAppCheck(1, T0 + 1, { error: "401" });
		await stub.recordAppCheck(1, T0 + 2, { error: "401 again" });
		expect(await check()).toEqual({ appId: 1, checkedAt: T0 + 2, failingSince: T0 + 1, error: "401 again", undelivered: 2 });
		await stub.recordAppCheck(1, T0 + 3, { undelivered: 0 });
		expect(await check()).toMatchObject({ failingSince: null, error: null, undelivered: 0 });
	});

	it("keeps settings from the dashboard, and lets jobs waiting for a runner try again at once", async () => {
		const stub = ledger();
		expect(await stub.getSettings()).toEqual({});
		for (const id of [1, 2]) {
			await stub.recordQueued(request(id), "test", T0);
			await stub.markLaunchAttempt(`cf-2cpu-${id}`, T0 + MINUTE);
		}
		await stub.markLaunchFailed("cf-2cpu-1", "all 1 cf-2cpu runners are busy", false);
		await stub.markLaunchFailed("cf-2cpu-2", "GitHub API 500", false);
		await stub.saveSettings({ MAX_RUNNERS_PER_SIZE: 5, IDLE_TIMEOUT_MINUTES: 3 });
		expect((await stub.listStuckPending(T0 + MINUTE, T0 + MINUTE)).map((row) => row.jobId)).toEqual([1]);
		await stub.saveSettings({ MAX_RUNNERS_PER_SIZE: 6 });
		expect(await stub.getSettings()).toEqual({ MAX_RUNNERS_PER_SIZE: 6 });
	});

	it("puts only a given-up launch back in the queue", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		expect(await stub.requeueFailed("cf-2cpu-1")).toBe(false);
		await stub.markLaunchFailed("cf-2cpu-1", "boom", true);
		expect(await stub.requeueFailed("cf-2cpu-1")).toBe(true);
		expect(await stub.get("cf-2cpu-1")).toMatchObject({ status: "pending", error: null });
	});

	it("waits as long between attempts as the dashboard says it will", async () => {
		const stub = ledger();
		await stub.recordQueued(request(1), "test", T0);
		for (let attempts = 1; attempts <= 7; attempts++) {
			await stub.markLaunchAttempt("cf-2cpu-1", T0);
			const due = T0 + retryDelayMs(attempts);
			expect(await stub.listStuckPending(due + 1, due - 1)).toEqual([]);
			expect(await stub.listStuckPending(due + 1, due)).toHaveLength(1);
		}
	});
});

describe("AppRegistry", () => {
	const creds = {
		appId: 42,
		slug: "cf-actions-x",
		name: "cf-actions-x",
		ownerLogin: "acme",
		ownerType: "Organization",
		htmlUrl: "https://github.com/apps/cf-actions-x",
		privateKey: "-----BEGIN RSA PRIVATE KEY-----\nsecret-key-material\n-----END RSA PRIVATE KEY-----",
		webhookSecret: "whsec-value",
	};

	it("round-trips credentials and lists Apps without secrets", async () => {
		const stub = registry();
		await stub.saveApp(creds);
		expect(await stub.getApp(42)).toEqual(creds);
		expect(await stub.getApp(43)).toBeNull();
		const [summary] = await stub.listApps();
		expect(summary).toMatchObject({ appId: 42, ownerLogin: "acme" });
		expect(JSON.stringify(summary)).not.toContain("whsec-value");
	});

	it("stores the private key and webhook secret encrypted", async () => {
		const stub = registry();
		await stub.saveApp(creds);
		const stored = await runInDurableObject(stub, (instance: AppRegistry, state) =>
			JSON.stringify(state.storage.sql.exec("SELECT * FROM apps").toArray()),
		);
		expect(stored).not.toContain("secret-key-material");
		expect(stored).not.toContain("whsec-value");
		expect(stored).toContain('"secrets":"v1.');
	});

	it("accepts each setup state once", async () => {
		const stub = registry();
		const state = await stub.createSetupState({ kind: "org", org: "acme" });
		expect(await stub.consumeSetupState(state)).toEqual({ kind: "org", org: "acme" });
		expect(await stub.consumeSetupState(state)).toBeNull();
		expect(await stub.consumeSetupState("forged")).toBeNull();
	});

	it("rejects expired setup states", async () => {
		const stub = registry();
		const state = await stub.createSetupState({ kind: "user" });
		await runInDurableObject(stub, (_instance: AppRegistry, ctx) => {
			ctx.storage.sql.exec("UPDATE setup_states SET expires_at = 0");
		});
		expect(await stub.consumeSetupState(state)).toBeNull();
	});
});
