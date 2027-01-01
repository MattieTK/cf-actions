import type { RunDetails, RunRecord } from "./durable/job-ledger";
import { GitHubApp } from "./github/client";
import type { WorkflowRun } from "./github/types";
import { type AppEnv, ledgerStub, registryStub } from "./launch";

/**
 * Keeps the dashboard's workflow runs in step with GitHub. The App only receives events about jobs,
 * so a run's title, trigger and result are fetched when its first job is queued, when its last job
 * here ends, and by the backstop until GitHub says the run is complete.
 */

export async function githubFor(env: AppEnv, appId: number): Promise<GitHubApp> {
	const creds = await registryStub(env).getApp(appId);
	if (!creds) throw new Error(`GitHub App ${appId} is not registered`);
	return new GitHubApp(creds);
}

export function runDetails(run: WorkflowRun): RunDetails {
	const createdAt = Date.parse(run.created_at);
	const completed = run.status === "completed";
	return {
		attempt: run.run_attempt ?? 1,
		title: run.display_title,
		workflowName: run.name,
		event: run.event,
		branch: run.head_branch,
		sha: run.head_sha,
		pullRequest: run.pull_requests?.[0]?.number ?? null,
		status: run.status ?? "queued",
		conclusion: run.conclusion,
		createdAt,
		startedAt: run.run_started_at ? Date.parse(run.run_started_at) : createdAt,
		// GitHub has no completion time for a run; nothing updates it after it ends.
		completedAt: completed ? Date.parse(run.updated_at) : null,
	};
}

type RunRef = Pick<RunRecord, "runId" | "appId" | "installationId" | "owner" | "repo">;

/** Fetches a run from GitHub and saves it. Never throws: the backstop tries again. */
export async function refreshRun(env: AppEnv, ref: RunRef, delayMs = 0): Promise<void> {
	if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
	const ledger = ledgerStub(env);
	try {
		const run = await (await githubFor(env, ref.appId)).getRun(ref, ref.runId);
		await ledger.saveRunDetails(ref.runId, run && runDetails(run), Date.now());
	} catch (error) {
		console.error(`looking up run ${ref.runId} failed`, error instanceof Error ? error.message : error);
		await ledger.touchRun(ref.runId, Date.now()).catch(() => undefined);
	}
}

const RECHECK_MS = 45_000;
// Each costs one GitHub request a minute, out of at least 5,000 an hour for the installation.
const MAX_CHECKS = 10;

/** Backstop: re-checks runs that had not finished, such as ones whose last job ran on GitHub. */
export async function refreshOpenRuns(env: AppEnv, now: number): Promise<void> {
	const runs = await ledgerStub(env).listRunsToCheck(now - RECHECK_MS, MAX_CHECKS);
	await Promise.all(runs.map((run) => refreshRun(env, run)));
}

/** Backstop: finds the run of jobs recorded before runs were, a few at a time, after an upgrade. */
export async function backfillRuns(env: AppEnv, now: number): Promise<void> {
	const ledger = ledgerStub(env);
	const byJob = new Map((await ledger.listWithoutRun(MAX_CHECKS)).map((record) => [record.jobId, record]));
	await Promise.all(
		[...byJob.values()].map(async (record) => {
			try {
				const job = await (await githubFor(env, record.appId)).getJob(record, record.jobId);
				if (!job) return await ledger.setRun(record.jobId, null);
				const attempt = job.run_attempt ?? 1;
				const workflowName = job.workflow_name ?? null;
				const { appId, installationId, owner, repo, repoFullName } = record;
				const ref = { runId: job.run_id, appId, installationId, owner, repo };
				const isNew = await ledger.recordRun(
					{ ...ref, repoFullName, attempt, workflowName, branch: job.head_branch ?? null, sha: job.head_sha ?? null },
					record.createdAt,
				);
				await ledger.setRun(record.jobId, { runId: job.run_id, runAttempt: attempt, workflowName });
				if (isNew) await refreshRun(env, ref);
			} catch (error) {
				// Without access to the job there is nothing to show, and retrying would block newer rows.
				console.error(`finding the run of job ${record.jobId} failed`, error instanceof Error ? error.message : error);
				await ledger.setRun(record.jobId, null).catch(() => undefined);
			}
		}),
	);
}
