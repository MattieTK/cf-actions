import { DurableObject } from "cloudflare:workers";
import type { LaunchRequest } from "../launch";
import { NUMERIC_SETTINGS, type NumericSetting, type SettingOverrides } from "../settings";

/**
 * - `pending`: accepted from a webhook, container not (yet) started. The backstop re-drives these.
 * - `running`: container started.
 * - `stopped`: container exited (normally after its one job).
 * - `failed`: launching gave up after repeated errors.
 * - `cancelled`: the job was cancelled before any container started.
 */
export type RunnerStatus = "pending" | "running" | "stopped" | "failed" | "cancelled";

/** The workflow run a job belongs to. */
export interface JobRun {
	readonly runId: number;
	readonly runAttempt: number;
	readonly workflowName: string | null;
}

/** A workflow run with at least one job for our runners, as the dashboard lists it. */
export interface RunRecord {
	readonly runId: number;
	readonly appId: number;
	readonly installationId: number;
	readonly owner: string;
	readonly repo: string;
	readonly repoFullName: string;
	readonly attempt: number;
	/** The pull request or commit title. Null until it has been fetched from GitHub. */
	readonly title: string | null;
	readonly workflowName: string | null;
	readonly event: string | null;
	readonly branch: string | null;
	readonly sha: string | null;
	readonly pullRequest: number | null;
	/** GitHub's status: `completed`, or anything else while the run is going. */
	readonly status: string;
	readonly conclusion: string | null;
	readonly createdAt: number;
	readonly startedAt: number;
	readonly completedAt: number | null;
	/** When the details last came from GitHub. */
	readonly checkedAt: number | null;
}

/** What a webhook says about a run before its details are fetched. */
export type NewRun = Pick<
	RunRecord,
	"runId" | "appId" | "installationId" | "owner" | "repo" | "repoFullName" | "attempt" | "workflowName" | "branch" | "sha"
>;

/** Details fetched from GitHub. */
export type RunDetails = Pick<
	RunRecord,
	| "attempt"
	| "title"
	| "workflowName"
	| "event"
	| "branch"
	| "sha"
	| "pullRequest"
	| "status"
	| "conclusion"
	| "createdAt"
	| "startedAt"
	| "completedAt"
>;

export interface RunFilter {
	readonly repo?: string;
	readonly result?: "passed" | "failed" | "cancelled";
}

export interface RunnerRecord extends LaunchRequest {
	readonly jobName: string;
	/** Null for rows written before these were recorded. */
	readonly runId: number | null;
	readonly runAttempt: number | null;
	readonly workflowName: string | null;
	readonly status: RunnerStatus;
	readonly createdAt: number;
	readonly launchAttempts: number;
	readonly lastAttemptAt: number | null;
	readonly runnerId: number | null;
	readonly startedAt: number | null;
	readonly stoppedAt: number | null;
	readonly exitCode: number | null;
	readonly stopReason: string | null;
	readonly assignedJobId: number | null;
	readonly assignedJobName: string | null;
	/** An organisation runner can be handed a job from another repository. */
	readonly assignedRepoFullName: string | null;
	readonly assignedRunId: number | null;
	readonly assignedRunAttempt: number | null;
	readonly assignedWorkflowName: string | null;
	readonly jobStartedAt: number | null;
	readonly jobCompletedAt: number | null;
	readonly conclusion: string | null;
	readonly error: string | null;
}

/** A job that asked for one of our sizes and was turned away. */
export interface Refusal {
	readonly jobId: number;
	readonly repoFullName: string;
	readonly jobName: string;
	readonly runId: number;
	readonly reason: string;
}

export interface RefusalGroup {
	readonly repoFullName: string;
	readonly reason: string;
	readonly jobs: number;
	readonly latestAt: number;
	readonly latestJobId: number;
	readonly latestRunId: number;
	readonly latestJobName: string;
}

/** What the backstop last found when it looked at an App's webhooks. */
export interface AppCheck {
	readonly appId: number;
	readonly checkedAt: number;
	/** When the checks started failing, or null if the last one worked. */
	readonly failingSince: number | null;
	readonly error: string | null;
	/** Recent job webhooks that failed every delivery attempt. */
	readonly undelivered: number;
}

/** Everything the "Now" part of the dashboard shows. */
export interface LiveSnapshot {
	readonly active: RunnerRecord[];
	readonly slots: Record<string, number>;
	/** Launches given up on, whose job has not finished some other way. */
	readonly failedLaunches: RunnerRecord[];
	readonly refusals: RefusalGroup[];
	readonly checks: AppCheck[];
	/** GitHub turned a runner away for being too old, and no job has started since. */
	readonly runnerTooOld: boolean;
}

const MINUTE_MS = 60_000;

/**
 * Exit code the runner uses (with ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1) when GitHub
 * refuses its version. The image needs rebuilding with a newer runner.
 */
export const RUNNER_VERSION_DEPRECATED_EXIT_CODE = 7;

/** How long the backstop waits after a launch attempt: 1 minute, doubling each time, up to 15. */
export function retryDelayMs(attempts: number): number {
	return Math.min(MINUTE_MS * 2 ** Math.min(Math.max(attempts - 1, 0), 4), 15 * MINUTE_MS);
}

/** Runners that can still have a container. */
const MAY_HAVE_CONTAINER = `stopped_at IS NULL
	AND (status IN ('pending', 'running') OR (status = 'cancelled' AND started_at IS NOT NULL))`;

/** Columns added since the first release, for installs whose table already exists. */
const ADDED_COLUMNS = {
	run_id: "INTEGER",
	run_attempt: "INTEGER",
	workflow_name: "TEXT",
	assigned_repo_full_name: "TEXT",
	assigned_run_id: "INTEGER",
	assigned_run_attempt: "INTEGER",
	assigned_workflow_name: "TEXT",
} as const;

interface Row extends Record<string, SqlStorageValue> {
	runner_name: string;
	size: string;
	job_id: number;
	job_name: string;
	app_id: number;
	installation_id: number;
	owner: string;
	owner_type: string;
	repo: string;
	repo_full_name: string;
	status: string;
	created_at: number;
	launch_attempts: number;
	last_attempt_at: number | null;
	run_id: number | null;
	run_attempt: number | null;
	workflow_name: string | null;
	assigned_repo_full_name: string | null;
	assigned_run_id: number | null;
	assigned_run_attempt: number | null;
	assigned_workflow_name: string | null;
	runner_id: number | null;
	started_at: number | null;
	stopped_at: number | null;
	exit_code: number | null;
	stop_reason: string | null;
	assigned_job_id: number | null;
	assigned_job_name: string | null;
	job_started_at: number | null;
	job_completed_at: number | null;
	conclusion: string | null;
	error: string | null;
}

function toRecord(row: Row): RunnerRecord {
	return {
		runnerName: row.runner_name,
		size: row.size as RunnerRecord["size"],
		jobId: row.job_id,
		jobName: row.job_name,
		// 0 marks a row from before runs were recorded whose run could not be found.
		runId: row.run_id || null,
		runAttempt: row.run_attempt,
		workflowName: row.workflow_name,
		appId: row.app_id,
		installationId: row.installation_id,
		owner: row.owner,
		ownerType: row.owner_type,
		repo: row.repo,
		repoFullName: row.repo_full_name,
		status: row.status as RunnerStatus,
		createdAt: row.created_at,
		launchAttempts: row.launch_attempts,
		lastAttemptAt: row.last_attempt_at,
		runnerId: row.runner_id,
		startedAt: row.started_at,
		stoppedAt: row.stopped_at,
		exitCode: row.exit_code,
		stopReason: row.stop_reason,
		assignedJobId: row.assigned_job_id,
		assignedJobName: row.assigned_job_name,
		assignedRepoFullName: row.assigned_repo_full_name,
		assignedRunId: row.assigned_run_id,
		assignedRunAttempt: row.assigned_run_attempt,
		assignedWorkflowName: row.assigned_workflow_name,
		jobStartedAt: row.job_started_at,
		jobCompletedAt: row.job_completed_at,
		conclusion: row.conclusion,
		error: row.error,
	};
}

interface RunRow extends Record<string, SqlStorageValue> {
	run_id: number;
	app_id: number;
	installation_id: number;
	owner: string;
	repo: string;
	repo_full_name: string;
	attempt: number;
	title: string | null;
	workflow_name: string | null;
	event: string | null;
	branch: string | null;
	sha: string | null;
	pull_request: number | null;
	status: string;
	conclusion: string | null;
	created_at: number;
	started_at: number;
	completed_at: number | null;
	checked_at: number | null;
}

function toRun(row: RunRow): RunRecord {
	return {
		runId: row.run_id,
		appId: row.app_id,
		installationId: row.installation_id,
		owner: row.owner,
		repo: row.repo,
		repoFullName: row.repo_full_name,
		attempt: row.attempt,
		title: row.title,
		workflowName: row.workflow_name,
		event: row.event,
		branch: row.branch,
		sha: row.sha,
		pullRequest: row.pull_request,
		status: row.status,
		conclusion: row.conclusion,
		createdAt: row.created_at,
		startedAt: row.started_at,
		completedAt: row.completed_at,
		checkedAt: row.checked_at,
	};
}

/** How GitHub's run conclusions map to the results the dashboard filters by. */
const RESULT_SQL: Record<NonNullable<RunFilter["result"]>, string> = {
	passed: "conclusion IN ('success', 'neutral', 'skipped')",
	failed: "conclusion IN ('failure', 'timed_out', 'startup_failure')",
	cancelled: "conclusion NOT IN ('success', 'neutral', 'skipped', 'failure', 'timed_out', 'startup_failure')",
};

/**
 * Singleton (named "default") record of every runner we launched. It feeds the dashboard and
 * the backstop. Keyed by runner, not job: GitHub may hand a job to any idle runner with
 * matching labels, so the runner launched for job A can end up running job B.
 */
export class JobLedger extends DurableObject<Env> {
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.blockConcurrencyWhile(async () => {
			this.ctx.storage.sql.exec(`
				CREATE TABLE IF NOT EXISTS runners (
					runner_name TEXT PRIMARY KEY,
					size TEXT NOT NULL,
					job_id INTEGER NOT NULL,
					job_name TEXT NOT NULL,
					app_id INTEGER NOT NULL,
					installation_id INTEGER NOT NULL,
					owner TEXT NOT NULL,
					owner_type TEXT NOT NULL,
					repo TEXT NOT NULL,
					repo_full_name TEXT NOT NULL,
					status TEXT NOT NULL,
					created_at INTEGER NOT NULL,
					launch_attempts INTEGER NOT NULL DEFAULT 0,
					last_attempt_at INTEGER,
					runner_id INTEGER,
					started_at INTEGER,
					stopped_at INTEGER,
					exit_code INTEGER,
					stop_reason TEXT,
					assigned_job_id INTEGER,
					assigned_job_name TEXT,
					job_started_at INTEGER,
					job_completed_at INTEGER,
					conclusion TEXT,
					error TEXT
				);
				CREATE INDEX IF NOT EXISTS runners_status_created ON runners (status, created_at);
				CREATE INDEX IF NOT EXISTS runners_created ON runners (created_at);
				CREATE INDEX IF NOT EXISTS runners_job ON runners (job_id);
				CREATE INDEX IF NOT EXISTS runners_assigned_job ON runners (assigned_job_id);
				CREATE TABLE IF NOT EXISTS slots (
					runner_name TEXT PRIMARY KEY,
					size TEXT NOT NULL
				);
				CREATE TABLE IF NOT EXISTS runs (
					run_id INTEGER PRIMARY KEY,
					app_id INTEGER NOT NULL,
					installation_id INTEGER NOT NULL,
					owner TEXT NOT NULL,
					repo TEXT NOT NULL,
					repo_full_name TEXT NOT NULL,
					attempt INTEGER NOT NULL,
					title TEXT,
					workflow_name TEXT,
					event TEXT,
					branch TEXT,
					sha TEXT,
					pull_request INTEGER,
					status TEXT NOT NULL,
					conclusion TEXT,
					created_at INTEGER NOT NULL,
					started_at INTEGER NOT NULL,
					completed_at INTEGER,
					checked_at INTEGER
				);
				CREATE INDEX IF NOT EXISTS runs_started ON runs (started_at);
				CREATE INDEX IF NOT EXISTS runs_repo_started ON runs (repo_full_name, started_at);
				CREATE TABLE IF NOT EXISTS refusals (
					job_id INTEGER PRIMARY KEY,
					repo_full_name TEXT NOT NULL,
					job_name TEXT NOT NULL,
					run_id INTEGER NOT NULL,
					reason TEXT NOT NULL,
					created_at INTEGER NOT NULL
				);
				CREATE INDEX IF NOT EXISTS refusals_created ON refusals (created_at);
				CREATE TABLE IF NOT EXISTS settings (
					name TEXT PRIMARY KEY,
					value INTEGER NOT NULL
				);
				CREATE TABLE IF NOT EXISTS app_checks (
					app_id INTEGER PRIMARY KEY,
					checked_at INTEGER NOT NULL,
					failing_since INTEGER,
					error TEXT,
					undelivered INTEGER NOT NULL
				);
			`);
			const existing = new Set(this.sql<{ name: string }>("SELECT name FROM pragma_table_info('runners')").map((c) => c.name));
			for (const [name, type] of Object.entries(ADDED_COLUMNS)) {
				if (!existing.has(name)) this.ctx.storage.sql.exec(`ALTER TABLE runners ADD COLUMN ${name} ${type}`);
			}
			this.ctx.storage.sql.exec(`
				CREATE INDEX IF NOT EXISTS runners_run ON runners (run_id);
				CREATE INDEX IF NOT EXISTS runners_assigned_run ON runners (assigned_run_id);
			`);
		});
	}

	private sql<T extends Record<string, SqlStorageValue>>(query: string, ...bindings: unknown[]): T[] {
		return this.ctx.storage.sql.exec<T>(query, ...bindings).toArray();
	}

	/**
	 * Returns false when the runner was already recorded (a duplicate or redelivered webhook).
	 * Without `run` (a relaunch), the details come from the job's earlier row.
	 */
	async recordQueued(request: LaunchRequest, jobName: string, now: number, run?: JobRun): Promise<boolean> {
		const known =
			run ??
			this.sql<{ runId: number | null; runAttempt: number | null; workflowName: string | null }>(
				"SELECT run_id AS runId, run_attempt AS runAttempt, workflow_name AS workflowName FROM runners WHERE job_id = ? ORDER BY created_at DESC LIMIT 1",
				request.jobId,
			)[0];
		const cursor = this.ctx.storage.sql.exec(
			`INSERT OR IGNORE INTO runners
			 (runner_name, size, job_id, job_name, app_id, installation_id, owner, owner_type, repo, repo_full_name, status, created_at, run_id, run_attempt, workflow_name)
			 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)`,
			request.runnerName,
			request.size,
			request.jobId,
			jobName,
			request.appId,
			request.installationId,
			request.owner,
			request.ownerType,
			request.repo,
			request.repoFullName,
			now,
			known?.runId ?? null,
			known?.runAttempt ?? null,
			known?.workflowName ?? null,
		);
		return cursor.rowsWritten > 0;
	}

	async get(runnerName: string): Promise<RunnerRecord | null> {
		const row = this.sql<Row>("SELECT * FROM runners WHERE runner_name = ?", runnerName)[0];
		return row ? toRecord(row) : null;
	}

	/** Counts a launch attempt. Returns the new total and when the row was created, or null if
	 * there is no row (for example, it was pruned). */
	async markLaunchAttempt(runnerName: string, now: number): Promise<{ attempts: number; createdAt: number } | null> {
		const row = this.sql<{ launch_attempts: number; created_at: number }>(
			`UPDATE runners SET launch_attempts = launch_attempts + 1, last_attempt_at = ?
			 WHERE runner_name = ? RETURNING launch_attempts, created_at`,
			now,
			runnerName,
		)[0];
		return row ? { attempts: row.launch_attempts, createdAt: row.created_at } : null;
	}

	/**
	 * Claims one of a size's `limit` concurrent slots for a launch. Claiming twice is harmless. The
	 * claim is made before the container starts, so a burst of launches cannot overshoot the limit.
	 */
	async claimSlot(runnerName: string, size: string, limit: number): Promise<boolean> {
		// Slots are not released explicitly when a runner ends: any whose runner can no longer have a
		// container is dropped here, so a missed update cannot leak one.
		this.sql(
			`DELETE FROM slots WHERE runner_name NOT IN (SELECT runner_name FROM runners WHERE ${MAY_HAVE_CONTAINER})`,
		);
		if (this.sql("SELECT 1 FROM slots WHERE runner_name = ?", runnerName).length > 0) return true;
		const used = this.sql<{ n: number }>("SELECT COUNT(*) AS n FROM slots WHERE size = ?", size)[0]!.n;
		if (used >= limit) return false;
		this.sql("INSERT INTO slots (runner_name, size) VALUES (?, ?)", runnerName, size);
		return true;
	}

	/**
	 * Records a started container. A row that was cancelled in the meantime keeps its status, and
	 * the caller is told so it can stop the runner if it is idle.
	 */
	async markRunning(runnerName: string, runnerId: number, startedAt: number): Promise<{ cancelled: boolean }> {
		const row = this.sql<{ status: string }>(
			`UPDATE runners SET runner_id = ?, started_at = COALESCE(started_at, ?), error = NULL,
			 status = CASE WHEN status IN ('pending', 'failed') THEN 'running' ELSE status END
			 WHERE runner_name = ? RETURNING status`,
			runnerId,
			startedAt,
			runnerName,
		)[0];
		return { cancelled: row?.status === "cancelled" };
	}

	async markLaunchFailed(runnerName: string, error: string, giveUp: boolean): Promise<void> {
		this.sql(
			"UPDATE runners SET status = ?, error = ? WHERE runner_name = ? AND status = 'pending'",
			giveUp ? "failed" : "pending",
			error.slice(0, 1000),
			runnerName,
		);
		this.sql("DELETE FROM slots WHERE runner_name = ?", runnerName);
	}

	/**
	 * Undoes `markRunning` for a container that Cloudflare failed to start, which is only known after
	 * the start was requested. The row goes back to `pending` for the backstop to retry, or `failed`.
	 */
	async markStartFailed(runnerName: string, error: string, giveUp: boolean): Promise<void> {
		this.sql(
			`UPDATE runners SET started_at = NULL, runner_id = NULL, error = ?,
			 status = CASE WHEN status = 'running' THEN ? ELSE status END
			 WHERE runner_name = ? AND stopped_at IS NULL`,
			error.slice(0, 1000),
			giveUp ? "failed" : "pending",
			runnerName,
		);
		this.sql("DELETE FROM slots WHERE runner_name = ?", runnerName);
	}

	/** Closes a row whose runner no longer exists, using the best stop time the ledger has. */
	async markLost(runnerName: string): Promise<void> {
		this.sql(
			`UPDATE runners SET stopped_at = COALESCE(job_completed_at, started_at, created_at),
			 stop_reason = COALESCE(stop_reason, 'lost'),
			 status = CASE WHEN status = 'cancelled' THEN status ELSE 'stopped' END
			 WHERE runner_name = ? AND stopped_at IS NULL`,
			runnerName,
		);
	}

	/** Drops a pending launch that turned out not to be needed, so the backstop stops re-driving it. */
	async cancelPending(runnerName: string, reason: string): Promise<void> {
		this.sql(
			"UPDATE runners SET status = 'cancelled', error = ? WHERE runner_name = ? AND status = 'pending'",
			reason.slice(0, 1000),
			runnerName,
		);
	}

	async markStopped(
		runnerName: string,
		stop: { stoppedAt: number; exitCode: number | null; reason: string },
	): Promise<void> {
		// Idempotent: callers retry this until the Runner's own state says it is recorded.
		this.sql(
			`UPDATE runners SET stopped_at = ?, exit_code = ?, stop_reason = COALESCE(stop_reason, ?),
			 status = CASE WHEN status = 'cancelled' THEN status ELSE 'stopped' END
			 WHERE runner_name = ? AND stopped_at IS NULL`,
			stop.stoppedAt,
			stop.exitCode,
			stop.reason,
			runnerName,
		);
	}

	/** Records why we are about to stop a container, before the stop itself is observed. */
	async noteStopReason(runnerName: string, reason: string): Promise<void> {
		this.sql("UPDATE runners SET stop_reason = ? WHERE runner_name = ?", reason, runnerName);
	}

	async recordAssigned(
		runnerName: string,
		jobId: number,
		jobName: string,
		startedAt: number,
		run: JobRun & { readonly repoFullName: string },
	): Promise<void> {
		// `conclusion` may hold the result of the job this runner was launched for, if that one ran elsewhere.
		this.sql(
			`UPDATE runners SET assigned_job_id = ?, assigned_job_name = ?, job_started_at = ?,
			 assigned_repo_full_name = ?, assigned_run_id = ?, assigned_run_attempt = ?, assigned_workflow_name = ?,
			 conclusion = CASE WHEN job_completed_at IS NULL THEN NULL ELSE conclusion END
			 WHERE runner_name = ?`,
			jobId,
			jobName,
			startedAt,
			run.repoFullName,
			run.runId,
			run.runAttempt,
			run.workflowName,
			runnerName,
		);
	}

	async recordCompleted(event: {
		runnerName: string | null;
		jobId: number;
		jobName: string;
		conclusion: string | null;
		startedAt: number | null;
		completedAt: number;
		run: JobRun & { readonly repoFullName: string };
	}): Promise<{ launched: boolean; runActive: boolean }> {
		if (event.runnerName) {
			this.sql(
				`UPDATE runners SET assigned_job_id = COALESCE(assigned_job_id, ?), assigned_job_name = COALESCE(assigned_job_name, ?),
				 job_started_at = COALESCE(job_started_at, ?), job_completed_at = ?, conclusion = ?,
				 assigned_repo_full_name = ?, assigned_run_id = ?, assigned_run_attempt = ?, assigned_workflow_name = ?
				 WHERE runner_name = ?`,
				event.jobId,
				event.jobName,
				event.startedAt,
				event.completedAt,
				event.conclusion,
				event.run.repoFullName,
				event.run.runId,
				event.run.runAttempt,
				event.run.workflowName,
				event.runnerName,
			);
		}
		// Cancelled while still queued: stop the backstop from launching a runner for it.
		this.sql(
			"UPDATE runners SET status = 'cancelled', conclusion = ? WHERE job_id = ? AND status = 'pending'",
			event.conclusion,
			event.jobId,
		);
		// The job's own row, when it never ran there: cancelled while its runner was starting, or run
		// by something else after a launch we gave up on.
		this.sql(
			"UPDATE runners SET conclusion = COALESCE(conclusion, ?) WHERE job_id = ? AND assigned_job_id IS NULL",
			event.conclusion,
			event.jobId,
		);
		const launched = this.sql("SELECT 1 FROM runners WHERE job_id = ? LIMIT 1", event.jobId).length > 0;
		const runActive =
			this.sql(
				`SELECT 1 FROM runners WHERE run_id = ? AND job_id != ? AND status IN ('pending', 'running')
				 AND job_completed_at IS NULL AND conclusion IS NULL LIMIT 1`,
				event.run.runId,
				event.jobId,
			).length > 0;
		return { launched, runActive };
	}

	/**
	 * Notes a run that has a job for us. Returns true when its details should be fetched from GitHub:
	 * it is new, it was re-run, or an earlier fetch did not work.
	 */
	async recordRun(run: NewRun, now: number): Promise<boolean> {
		const before = this.sql<{ attempt: number; checked_at: number | null }>(
			"SELECT attempt, checked_at FROM runs WHERE run_id = ?",
			run.runId,
		)[0];
		if (before && before.attempt >= run.attempt) return before.checked_at === null;
		this.sql(
			`INSERT INTO runs (run_id, app_id, installation_id, owner, repo, repo_full_name, attempt, workflow_name, branch, sha,
			 status, created_at, started_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'queued', ?11, ?11)
			 ON CONFLICT (run_id) DO UPDATE SET attempt = ?7, status = 'queued', conclusion = NULL, started_at = ?11,
			 completed_at = NULL, checked_at = NULL`,
			run.runId,
			run.appId,
			run.installationId,
			run.owner,
			run.repo,
			run.repoFullName,
			run.attempt,
			run.workflowName,
			run.branch,
			run.sha,
			now,
		);
		return true;
	}

	/** Saves a run's details, or with `null` that GitHub no longer has the run. */
	async saveRunDetails(runId: number, details: RunDetails | null, now: number): Promise<void> {
		if (!details) {
			this.sql(
				"UPDATE runs SET status = 'completed', completed_at = COALESCE(completed_at, ?), checked_at = ? WHERE run_id = ?",
				now,
				now,
				runId,
			);
			return;
		}
		// A slow answer about an earlier attempt must not undo a re-run.
		this.sql(
			`UPDATE runs SET attempt = ?1, title = ?2, workflow_name = COALESCE(?3, workflow_name), event = ?4, branch = ?5, sha = ?6,
			 pull_request = ?7, status = ?8, conclusion = ?9, created_at = ?10, started_at = ?11, completed_at = ?12, checked_at = ?13
			 WHERE run_id = ?14 AND attempt <= ?1`,
			details.attempt,
			details.title?.slice(0, 300) ?? null,
			details.workflowName,
			details.event,
			details.branch,
			details.sha,
			details.pullRequest,
			details.status,
			details.conclusion,
			details.createdAt,
			details.startedAt,
			details.completedAt,
			now,
			runId,
		);
	}

	/** Moves a run to the back of the queue for checking after a failed lookup. */
	async touchRun(runId: number, now: number): Promise<void> {
		this.sql("UPDATE runs SET checked_at = ? WHERE run_id = ?", now, runId);
	}

	async getRun(runId: number): Promise<RunRecord | null> {
		const row = this.sql<RunRow>("SELECT * FROM runs WHERE run_id = ?", runId)[0];
		return row ? toRun(row) : null;
	}

	async listActiveRuns(repo?: string, limit = 50): Promise<RunRecord[]> {
		return this.sql<RunRow>(
			"SELECT * FROM runs WHERE status != 'completed' AND (?1 IS NULL OR repo_full_name = ?1) ORDER BY started_at DESC LIMIT ?2",
			repo ?? null,
			limit,
		).map(toRun);
	}

	async listFinishedRuns(filter: RunFilter, limit: number, offset = 0): Promise<RunRecord[]> {
		const result = filter.result ? `AND ${RESULT_SQL[filter.result]}` : "";
		return this.sql<RunRow>(
			`SELECT * FROM runs WHERE status = 'completed' AND (?1 IS NULL OR repo_full_name = ?1) ${result}
			 ORDER BY started_at DESC LIMIT ?2 OFFSET ?3`,
			filter.repo ?? null,
			limit,
			offset,
		).map(toRun);
	}

	/** The newest run of every repository. */
	async listRepositories(): Promise<RunRecord[]> {
		// SQLite takes the other columns from the row that holds the MAX.
		return this.sql<RunRow>("SELECT *, MAX(started_at) FROM runs GROUP BY repo_full_name ORDER BY started_at DESC LIMIT 200").map(toRun);
	}

	/** Runs that had not finished when last checked, least recently checked first. */
	async listRunsToCheck(checkedBefore: number, limit: number): Promise<RunRecord[]> {
		return this.sql<RunRow>(
			`SELECT * FROM runs WHERE status != 'completed' AND COALESCE(checked_at, started_at) < ?
			 ORDER BY COALESCE(checked_at, 0) LIMIT ?`,
			checkedBefore,
			limit,
		).map(toRun);
	}

	/** Runners launched for, or handed, a job in any of these runs. */
	async listForRuns(runIds: readonly number[]): Promise<RunnerRecord[]> {
		const ids = JSON.stringify(runIds);
		return this.sql<Row>(
			`SELECT * FROM runners WHERE run_id IN (SELECT value FROM json_each(?1))
			 OR assigned_run_id IN (SELECT value FROM json_each(?1)) ORDER BY created_at, runner_name`,
			ids,
		).map(toRecord);
	}

	/** Rows from before runs were recorded, newest first. */
	async listWithoutRun(limit: number): Promise<RunnerRecord[]> {
		return this.sql<Row>("SELECT * FROM runners WHERE run_id IS NULL ORDER BY created_at DESC LIMIT ?", limit).map(toRecord);
	}

	/** Fills in the run of a job recorded before runs were. `null` stops it being looked up again. */
	async setRun(jobId: number, run: JobRun | null): Promise<void> {
		this.sql(
			"UPDATE runners SET run_id = ?, run_attempt = ?, workflow_name = ? WHERE job_id = ? AND run_id IS NULL",
			run?.runId ?? 0,
			run?.runAttempt ?? null,
			run?.workflowName ?? null,
			jobId,
		);
	}

	async listRecent(limit: number): Promise<RunnerRecord[]> {
		return this.sql<Row>("SELECT * FROM runners ORDER BY created_at DESC LIMIT ?", limit).map(toRecord);
	}

	async listSince(since: number, limit = 20_000): Promise<RunnerRecord[]> {
		return this.sql<Row>("SELECT * FROM runners WHERE created_at >= ? ORDER BY created_at DESC LIMIT ?", since, limit).map(
			toRecord,
		);
	}

	/**
	 * Pending rows older than `createdBefore` that are due another launch attempt. Retries back off
	 * from one minute, doubling per attempt, up to 15 minutes, so a job waiting for capacity keeps
	 * being retried without hammering GitHub when something is persistently wrong.
	 */
	async listStuckPending(createdBefore: number, now: number, limit = 25): Promise<RunnerRecord[]> {
		return this.sql<Row>(
			`SELECT * FROM runners WHERE status = 'pending' AND created_at < ?
			 AND (last_attempt_at IS NULL OR last_attempt_at + MIN(60000 << MIN(MAX(launch_attempts - 1, 0), 4), 900000) <= ?)
			 ORDER BY created_at LIMIT ?`,
			createdBefore,
			now,
			limit,
		).map(toRecord);
	}

	async listOverdueRunning(startedBefore: number, limit = 25): Promise<RunnerRecord[]> {
		return this.sql<Row>(
			"SELECT * FROM runners WHERE status = 'running' AND started_at < ? ORDER BY started_at LIMIT ?",
			startedBefore,
			limit,
		).map(toRecord);
	}

	async recordRefusal(refusal: Refusal, now: number): Promise<void> {
		this.sql(
			`INSERT OR REPLACE INTO refusals (job_id, repo_full_name, job_name, run_id, reason, created_at)
			 VALUES (?, ?, ?, ?, ?, ?)`,
			refusal.jobId,
			refusal.repoFullName,
			refusal.jobName,
			refusal.runId,
			refusal.reason.slice(0, 500),
			now,
		);
	}

	async recordAppCheck(appId: number, now: number, result: { undelivered: number } | { error: string }): Promise<void> {
		const error = "error" in result ? result.error.slice(0, 500) : null;
		this.sql(
			`INSERT INTO app_checks (app_id, checked_at, failing_since, error, undelivered) VALUES (?1, ?2, ?3, ?4, ?5)
			 ON CONFLICT (app_id) DO UPDATE SET checked_at = ?2, error = ?4,
			 failing_since = CASE WHEN ?3 IS NULL THEN NULL ELSE COALESCE(failing_since, ?3) END,
			 undelivered = CASE WHEN ?3 IS NULL THEN ?5 ELSE undelivered END`,
			appId,
			now,
			error === null ? null : now,
			error,
			"undelivered" in result ? result.undelivered : 0,
		);
	}

	/** Settings changed from the dashboard. */
	async getSettings(): Promise<SettingOverrides> {
		const rows = this.sql<{ name: string; value: number }>("SELECT name, value FROM settings");
		return Object.fromEntries(rows.filter((row) => row.name in NUMERIC_SETTINGS).map((row) => [row.name, row.value]));
	}

	/** Replaces the settings changed from the dashboard. Ones left out go back to the configuration. */
	async saveSettings(overrides: SettingOverrides): Promise<void> {
		this.sql("DELETE FROM settings");
		for (const [name, value] of Object.entries(overrides) as [NumericSetting, number][]) {
			this.sql("INSERT INTO settings (name, value) VALUES (?, ?)", name, value);
		}
		// Jobs waiting for a runner can be up to 15 minutes from their next try, and the limit may have
		// just been raised. Let the backstop try them on its next pass.
		this.sql("UPDATE runners SET last_attempt_at = NULL WHERE status = 'pending' AND error LIKE 'all % runners are busy'");
	}

	/** Puts a launch we gave up on back in the queue. Returns false if it is not in that state. */
	async requeueFailed(runnerName: string): Promise<boolean> {
		return (
			this.sql(
				"UPDATE runners SET status = 'pending', error = NULL WHERE runner_name = ? AND status = 'failed' RETURNING runner_name",
				runnerName,
			).length > 0
		);
	}

	/** `since` limits how far back failed launches and refused jobs are reported. */
	async liveSnapshot(since: number): Promise<LiveSnapshot> {
		const slots = this.sql<{ size: string; n: number }>(
			`SELECT size, COUNT(*) AS n FROM slots
			 WHERE runner_name IN (SELECT runner_name FROM runners WHERE ${MAY_HAVE_CONTAINER}) GROUP BY size`,
		);
		const tooOld = this.sql<{ tooOld: number }>(
			`SELECT COALESCE(MAX(CASE WHEN exit_code = ? THEN created_at END), 0)
			 > COALESCE(MAX(CASE WHEN assigned_job_id IS NOT NULL THEN created_at END), 0) AS tooOld FROM runners WHERE created_at >= ?`,
			RUNNER_VERSION_DEPRECATED_EXIT_CODE,
			since,
		)[0]!.tooOld;
		return {
			active: this.sql<Row>(
				`SELECT * FROM runners WHERE ${MAY_HAVE_CONTAINER} ORDER BY status = 'pending', created_at LIMIT 200`,
			).map(toRecord),
			slots: Object.fromEntries(slots.map((row) => [row.size, row.n])),
			failedLaunches: this.sql<Row>(
				"SELECT * FROM runners WHERE status = 'failed' AND conclusion IS NULL AND created_at >= ? ORDER BY created_at DESC LIMIT 20",
				since,
			).map(toRecord),
			// SQLite takes the other columns from the row that holds the MAX.
			refusals: this.sql<{ [K in keyof RefusalGroup]: RefusalGroup[K] }>(
				`SELECT repo_full_name AS repoFullName, reason, COUNT(*) AS jobs, MAX(created_at) AS latestAt,
				 job_id AS latestJobId, run_id AS latestRunId, job_name AS latestJobName
				 FROM refusals WHERE created_at >= ? GROUP BY repo_full_name, reason ORDER BY latestAt DESC LIMIT 20`,
				since,
			),
			checks: this.sql<{ [K in keyof AppCheck]: AppCheck[K] }>(
				`SELECT app_id AS appId, checked_at AS checkedAt, failing_since AS failingSince, error, undelivered FROM app_checks`,
			),
			runnerTooOld: tooOld === 1,
		};
	}

	async prune(createdBefore: number): Promise<number> {
		this.sql("DELETE FROM refusals WHERE created_at < ?", createdBefore);
		this.sql("DELETE FROM runs WHERE started_at < ?", createdBefore);
		return this.ctx.storage.sql.exec("DELETE FROM runners WHERE created_at < ?", createdBefore).rowsWritten;
	}
}
