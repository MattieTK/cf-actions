import { cloudflareCostUsd, githubCostUsd } from "./cost";
import type { RunRecord, RunnerRecord } from "./durable/job-ledger";
import { type SizeLabel, sizeByLabel } from "./sizes";

/**
 * The ledger has one row per runner. People think in jobs, which are not the same: a job can have
 * several runners (each launch attempt), and a runner can be handed a different job with the same
 * labels. This turns rows into jobs and works out the numbers the dashboard shows.
 */

export interface RunnerCost {
	readonly containerSeconds: number;
	readonly jobSeconds: number;
	readonly cloudflareMaxUsd: number;
	readonly githubUsd: number;
}

/** Cost of one runner so far; `now` stands in for the end of containers still running. */
export function runnerCost(record: RunnerRecord, now: number): RunnerCost {
	const size = sizeByLabel(record.size);
	if (!size || record.startedAt === null) {
		return { containerSeconds: 0, jobSeconds: 0, cloudflareMaxUsd: 0, githubUsd: 0 };
	}
	const containerSeconds = Math.max(0, ((record.stoppedAt ?? now) - record.startedAt) / 1000);
	const jobSeconds =
		record.jobStartedAt !== null && record.jobCompletedAt !== null
			? Math.max(0, (record.jobCompletedAt - record.jobStartedAt) / 1000)
			: 0;
	return {
		containerSeconds,
		jobSeconds,
		cloudflareMaxUsd: cloudflareCostUsd(size, containerSeconds),
		githubUsd: githubCostUsd(size, jobSeconds),
	};
}

/** `stuck` means we gave up starting a runner, so GitHub still has the job queued. */
export type JobState = "waiting" | "running" | "passed" | "failed" | "cancelled" | "stuck" | "unknown";

export interface Job {
	readonly jobId: number;
	readonly name: string;
	readonly repoFullName: string;
	readonly runId: number | null;
	readonly runAttempt: number;
	readonly workflowName: string | null;
	readonly size: SizeLabel;
	readonly state: JobState;
	readonly queuedAt: number;
	readonly startedAt: number | null;
	readonly completedAt: number | null;
	/** The runner that ran it, or the latest one launched for it. */
	readonly runner: RunnerRecord;
	/** The runner that ran it, and any launched for it that never ran a job. */
	readonly runners: readonly RunnerRecord[];
}

/** The result of a GitHub conclusion. */
export function resultOf(conclusion: string | null): "passed" | "failed" | "cancelled" | "unknown" {
	if (conclusion === null) return "unknown";
	if (["success", "neutral", "skipped"].includes(conclusion)) return "passed";
	if (["failure", "timed_out", "startup_failure"].includes(conclusion)) return "failed";
	return "cancelled";
}

function stateOf(latest: RunnerRecord, ran: RunnerRecord | undefined): JobState {
	if (ran) {
		if (ran.conclusion !== null) return resultOf(ran.conclusion);
		// GitHub reports the result a moment after the container exits, or never if the runner was lost.
		return ran.stoppedAt === null ? "running" : "unknown";
	}
	if (latest.conclusion !== null) return resultOf(latest.conclusion);
	if (latest.status === "failed") return "stuck";
	if (latest.status === "cancelled" || latest.stopReason === "job-cancelled") return "cancelled";
	// A runner that stopped unused leaves its job queued, usually waiting for an approval.
	return "waiting";
}

export function buildJobs(records: readonly RunnerRecord[]): Job[] {
	const launched = new Map<number, RunnerRecord[]>();
	const ranOn = new Map<number, RunnerRecord>();
	for (const record of records) {
		launched.set(record.jobId, [...(launched.get(record.jobId) ?? []), record]);
		if (record.assignedJobId !== null) ranOn.set(record.assignedJobId, record);
	}
	const jobs: Job[] = [];
	for (const jobId of new Set([...launched.keys(), ...ranOn.keys()])) {
		const ran = ranOn.get(jobId);
		const own = (launched.get(jobId) ?? []).toSorted((a, b) => a.createdAt - b.createdAt);
		const latest = own.at(-1) ?? ran!;
		// A runner that took another job counts there, or swapped jobs would each pay for both.
		const unused = own.filter((row) => row.assignedJobId === null);
		// A job that waited for approval was ready when its last launch was requested.
		const queuedAt = own.findLast((row) => ran?.jobStartedAt == null || row.createdAt <= ran.jobStartedAt)?.createdAt;
		jobs.push({
			jobId,
			name: ran?.assignedJobName ?? latest.jobName,
			repoFullName: ran?.assignedRepoFullName ?? latest.repoFullName,
			runId: ran?.assignedRunId ?? latest.runId,
			runAttempt: ran?.assignedRunAttempt ?? latest.runAttempt ?? 1,
			workflowName: ran?.assignedWorkflowName ?? latest.workflowName,
			size: (ran ?? latest).size,
			state: stateOf(latest, ran),
			queuedAt: queuedAt ?? latest.createdAt,
			startedAt: ran?.jobStartedAt ?? null,
			completedAt: ran?.jobCompletedAt ?? null,
			runner: ran ?? latest,
			runners: ran ? [...unused, ran] : unused,
		});
	}
	return jobs.toSorted((a, b) => a.queuedAt - b.queuedAt || a.jobId - b.jobId);
}

/** A run's jobs as they stand now: a re-run replaces the earlier attempt of the jobs it repeats. */
export function currentJobs(jobs: readonly Job[], runId: number): Job[] {
	const own = jobs.filter((job) => job.runId === runId);
	const attempts = new Map<string, number>();
	for (const job of own) attempts.set(job.name, Math.max(attempts.get(job.name) ?? 0, job.runAttempt));
	return own.filter((job) => job.runAttempt === attempts.get(job.name));
}

/** A run's state. GitHub's answer wins; until it has been fetched, its jobs here have to do. */
export function runState(run: Pick<RunRecord, "status" | "conclusion" | "checkedAt">, jobs: readonly Job[]): JobState {
	if (run.status === "completed" && run.conclusion !== null) return resultOf(run.conclusion);
	const states = new Set(jobs.map((job) => job.state));
	if (run.status !== "completed" && (run.checkedAt !== null || jobs.length === 0)) {
		return states.has("running") || run.status === "in_progress" ? "running" : "waiting";
	}
	if (states.has("running")) return "running";
	if (states.has("waiting") || states.has("stuck")) return run.status === "completed" ? "cancelled" : "waiting";
	for (const state of ["failed", "cancelled", "passed"] as const) if (states.has(state)) return state;
	return "unknown";
}

const seconds = (from: number, to: number) => Math.max(0, (to - from) / 1000);

export const jobSeconds = (job: Job): number | null =>
	job.startedAt !== null && job.completedAt !== null ? seconds(job.startedAt, job.completedAt) : null;

/** How long the job waited for a runner. Null when it never started or its launch was not seen. */
export const waitSeconds = (job: Job): number | null =>
	job.startedAt !== null && job.startedAt >= job.queuedAt - 1000 ? seconds(job.queuedAt, job.startedAt) : null;

export function percentile(values: readonly number[], share: number): number | null {
	if (values.length === 0) return null;
	const sorted = values.toSorted((a, b) => a - b);
	return sorted[Math.max(0, Math.ceil(share * sorted.length) - 1)]!;
}

const present = (values: readonly (number | null)[]) => values.filter((value): value is number => value !== null);

export interface Stats {
	readonly jobs: number;
	readonly passed: number;
	/** Includes jobs we never managed to start. */
	readonly failed: number;
	readonly cancelled: number;
	/** Share of jobs that passed, leaving out cancelled ones. Null when there is nothing to judge. */
	readonly passRate: number | null;
	readonly medianSeconds: number | null;
	readonly p95Seconds: number | null;
	readonly medianWaitSeconds: number | null;
	readonly p95WaitSeconds: number | null;
	readonly containerSeconds: number;
	readonly cloudflareMaxUsd: number;
	readonly githubUsd: number;
}

/** Costs include runners that were started for a job and never used. */
export function statsFor(jobs: readonly Job[], now: number): Stats {
	const count = (...states: JobState[]) => jobs.filter((job) => states.includes(job.state)).length;
	const passed = count("passed");
	const failed = count("failed", "stuck");
	const durations = present(jobs.map(jobSeconds));
	const waits = present(jobs.map(waitSeconds));
	const costs = jobs.flatMap((job) => job.runners).map((record) => runnerCost(record, now));
	const sum = (pick: (cost: RunnerCost) => number) => costs.reduce((total, cost) => total + pick(cost), 0);
	return {
		jobs: jobs.length,
		passed,
		failed,
		cancelled: count("cancelled"),
		passRate: passed + failed > 0 ? passed / (passed + failed) : null,
		medianSeconds: percentile(durations, 0.5),
		p95Seconds: percentile(durations, 0.95),
		medianWaitSeconds: percentile(waits, 0.5),
		p95WaitSeconds: percentile(waits, 0.95),
		containerSeconds: sum((cost) => cost.containerSeconds),
		cloudflareMaxUsd: sum((cost) => cost.cloudflareMaxUsd),
		githubUsd: sum((cost) => cost.githubUsd),
	};
}

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

export const PERIODS = {
	"24h": { label: "Last 24 hours", buckets: 24, bucketMs: HOUR_MS },
	"7d": { label: "Last 7 days", buckets: 7, bucketMs: DAY_MS },
	"30d": { label: "Last 30 days", buckets: 30, bucketMs: DAY_MS },
} as const;
export type Period = keyof typeof PERIODS;

export interface Bucket {
	readonly start: number;
	readonly stats: Stats;
}

/** The start of the period: a whole number of UTC hours or days, ending with the current one. */
export function periodStart(period: Period, now: number): number {
	const { buckets, bucketMs } = PERIODS[period];
	return (Math.floor(now / bucketMs) - buckets + 1) * bucketMs;
}

export function bucketise(jobs: readonly Job[], period: Period, now: number): Bucket[] {
	const { buckets, bucketMs } = PERIODS[period];
	const first = periodStart(period, now);
	const grouped = Array.from({ length: buckets }, (): Job[] => []);
	for (const job of jobs) grouped[Math.floor((job.queuedAt - first) / bucketMs)]?.push(job);
	return grouped.map((group, i) => ({ start: first + i * bucketMs, stats: statsFor(group, now) }));
}

export interface JobGroup {
	readonly repoFullName: string;
	readonly workflowName: string | null;
	readonly name: string;
	readonly size: SizeLabel;
	readonly jobs: readonly Job[];
	readonly stats: Stats;
}

/** Jobs grouped by repository, workflow and name, those using the most container time first. */
export function groupJobs(jobs: readonly Job[], now: number): JobGroup[] {
	const groups = new Map<string, Job[]>();
	for (const job of jobs) {
		const key = JSON.stringify([job.repoFullName, job.workflowName, job.name]);
		const group = groups.get(key);
		if (group) group.push(job);
		else groups.set(key, [job]);
	}
	return [...groups.values()]
		.map((group): JobGroup => {
			const { repoFullName, workflowName, name, size } = group.at(-1)!;
			return { repoFullName, workflowName, name, size, jobs: group, stats: statsFor(group, now) };
		})
		.toSorted((a, b) => b.stats.containerSeconds - a.stats.containerSeconds);
}
