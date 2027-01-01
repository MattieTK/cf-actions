import { describe, expect, it } from "vitest";
import type { RunnerRecord } from "../src/durable/job-ledger";
import { bucketise, buildJobs, currentJobs, groupJobs, percentile, periodStart, runState, statsFor, waitSeconds } from "../src/jobs";

const T0 = Date.parse("2026-12-10T12:00:00Z");

/** A runner whose own job ran on it and passed, unless told otherwise. */
function runner(jobId: number, overrides: Partial<RunnerRecord> = {}): RunnerRecord {
	return {
		runnerName: `cf-2cpu-${jobId}`,
		size: "cf-2cpu",
		jobId,
		jobName: `job ${jobId}`,
		runId: 50,
		runAttempt: 1,
		workflowName: "CI",
		appId: 1,
		installationId: 1,
		owner: "acme",
		ownerType: "Organization",
		repo: "app",
		repoFullName: "acme/app",
		status: "stopped",
		createdAt: T0,
		launchAttempts: 1,
		lastAttemptAt: T0,
		runnerId: 9,
		startedAt: T0 + 2_000,
		stoppedAt: T0 + 70_000,
		exitCode: 0,
		stopReason: "exit",
		assignedJobId: jobId,
		assignedJobName: `job ${jobId}`,
		assignedRepoFullName: "acme/app",
		assignedRunId: 50,
		assignedRunAttempt: 1,
		assignedWorkflowName: "CI",
		jobStartedAt: T0 + 8_000,
		jobCompletedAt: T0 + 68_000,
		conclusion: "success",
		error: null,
		...overrides,
	};
}
/** A runner that has not been given a job. */
const unused = (jobId: number, overrides: Partial<RunnerRecord> = {}) =>
	runner(jobId, {
		status: "pending",
		startedAt: null,
		stoppedAt: null,
		exitCode: null,
		stopReason: null,
		assignedJobId: null,
		assignedJobName: null,
		assignedRepoFullName: null,
		assignedRunId: null,
		assignedRunAttempt: null,
		assignedWorkflowName: null,
		jobStartedAt: null,
		jobCompletedAt: null,
		conclusion: null,
		...overrides,
	});
const stateOf = (record: RunnerRecord) => buildJobs([record])[0]!.state;

describe("buildJobs", () => {
	it("names each state a job can be in", () => {
		expect(stateOf(runner(1))).toBe("passed");
		expect(stateOf(runner(1, { conclusion: "timed_out" }))).toBe("failed");
		expect(stateOf(runner(1, { conclusion: null, jobCompletedAt: null, stoppedAt: null, status: "running" }))).toBe("running");
		expect(stateOf(runner(1, { conclusion: null, jobCompletedAt: null }))).toBe("unknown");
		expect(stateOf(unused(1))).toBe("waiting");
		expect(stateOf(unused(1, { status: "failed", error: "boom" }))).toBe("stuck");
		expect(stateOf(unused(1, { status: "cancelled", conclusion: "cancelled" }))).toBe("cancelled");
		expect(stateOf(unused(1, { status: "stopped", startedAt: T0, stoppedAt: T0 + 9, stopReason: "idle-timeout" }))).toBe("waiting");
	});

	it("follows jobs that swapped runners, including into another repository", () => {
		const jobs = buildJobs([
			runner(1, { assignedJobId: 2, assignedJobName: "job 2", assignedRepoFullName: "acme/site", assignedRunId: 51 }),
			runner(2, { assignedJobId: 1, assignedJobName: "job 1", repoFullName: "acme/site", runId: 51, conclusion: "failure" }),
		]);
		expect(jobs.map((job) => [job.jobId, job.repoFullName, job.runId, job.state])).toEqual([
			[1, "acme/app", 50, "failed"],
			[2, "acme/site", 51, "passed"],
		]);
		expect(jobs[0]!.runner.runnerName).toBe("cf-2cpu-2");
	});

	it("counts a swapped runner only for the job that ran on it, and an unused one for the job it was for", () => {
		const [first, second] = buildJobs([
			unused(1, { runnerName: "cf-2cpu-1-idle", createdAt: T0 - 1, startedAt: T0, stoppedAt: T0 + 9_000 }),
			runner(1, { assignedJobId: 2 }),
			runner(2, { assignedJobId: 1 }),
		]);
		expect(first!.runners.map((row) => row.runnerName)).toEqual(["cf-2cpu-1-idle", "cf-2cpu-2"]);
		expect(second!.runners.map((row) => row.runnerName)).toEqual(["cf-2cpu-1"]);
	});

	it("measures the wait from the launch that was for the approved job, not the first one", () => {
		const first = unused(1, { status: "stopped", startedAt: T0, stoppedAt: T0 + 600_000, stopReason: "idle-timeout" });
		const second = runner(1, { runnerName: "cf-2cpu-1-2", createdAt: T0 + 3_600_000, jobStartedAt: T0 + 3_609_000 });
		const [job] = buildJobs([first, second]);
		expect(job!.runners).toHaveLength(2);
		expect(waitSeconds(job!)).toBe(9);
	});

	it("shows only the latest attempt of a repeated job, and keeps the ones not repeated", () => {
		const jobs = buildJobs([
			runner(1, { jobName: "lint", assignedJobName: "lint" }),
			runner(2, { jobName: "test", assignedJobName: "test", conclusion: "failure" }),
			runner(3, { jobName: "test", assignedJobName: "test", runAttempt: 2, assignedRunAttempt: 2, createdAt: T0 + 1 }),
		]);
		expect(currentJobs(jobs, 50).map((job) => job.jobId)).toEqual([1, 3]);
		expect(currentJobs(jobs, 99)).toEqual([]);
	});
});

describe("runState", () => {
	const jobs = buildJobs([runner(1), runner(2, { conclusion: "failure" })]);
	it("takes GitHub's answer over what is known here", () => {
		expect(runState({ status: "completed", conclusion: "success", checkedAt: T0 }, jobs)).toBe("passed");
		expect(runState({ status: "in_progress", conclusion: null, checkedAt: T0 }, jobs)).toBe("running");
		expect(runState({ status: "queued", conclusion: null, checkedAt: T0 }, buildJobs([unused(1)]))).toBe("waiting");
	});
	it("works it out from the jobs when GitHub has not answered", () => {
		expect(runState({ status: "queued", conclusion: null, checkedAt: null }, jobs)).toBe("failed");
		expect(runState({ status: "completed", conclusion: null, checkedAt: T0 }, [jobs[0]!])).toBe("passed");
	});
});

describe("statistics", () => {
	it("takes percentiles from the values themselves", () => {
		expect(percentile([], 0.5)).toBeNull();
		expect(percentile([3, 1, 2], 0.5)).toBe(2);
		expect(percentile([...Array(100).keys()].map((n) => n + 1), 0.95)).toBe(95);
	});

	it("leaves cancelled jobs out of the pass rate and counts jobs that never started as failed", () => {
		const jobs = buildJobs([
			runner(1),
			runner(2, { conclusion: "failure" }),
			unused(3, { status: "failed" }),
			unused(4, { status: "cancelled", conclusion: "cancelled" }),
		]);
		const stats = statsFor(jobs, T0);
		expect(stats).toMatchObject({ jobs: 4, passed: 1, failed: 2, cancelled: 1, medianSeconds: 60, medianWaitSeconds: 8 });
		expect(stats.passRate).toBeCloseTo(1 / 3);
	});

	it("counts each container once, even when jobs swapped runners", () => {
		const jobs = buildJobs([runner(1, { assignedJobId: 2 }), runner(2, { assignedJobId: 1 })]);
		expect(statsFor(jobs, T0).containerSeconds).toBe(2 * 68);
	});

	it("puts every job in one bucket, ending with the current one", () => {
		const jobs = buildJobs([runner(1), runner(2, { createdAt: T0 - 3 * 24 * 3_600_000, jobStartedAt: null })]);
		const buckets = bucketise(jobs, "7d", T0);
		expect(buckets).toHaveLength(7);
		expect(buckets[0]!.start).toBe(periodStart("7d", T0));
		expect(buckets.map((bucket) => bucket.stats.jobs)).toEqual([0, 0, 0, 1, 0, 0, 1]);
	});

	it("groups jobs by what they are, most container time first", () => {
		const named = (id: number, name: string, overrides = {}) => runner(id, { jobName: name, assignedJobName: name, ...overrides });
		const groups = groupJobs(buildJobs([named(1, "lint"), named(2, "test"), named(3, "test")]), T0);
		expect(groups.map((group) => [group.name, group.stats.jobs])).toEqual([["test", 2], ["lint", 1]]);
	});
});
