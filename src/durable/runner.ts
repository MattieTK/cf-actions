import { DurableObject } from "cloudflare:workers";
import { GitHubApiError, GitHubApp, type JobStatus, isBusyRunnerError } from "../github/client";
import type { RunnerTarget } from "../github/types";
import { type AppEnv, type LaunchRequest, ledgerStub, registryStub, runnerTargetFor, withObjects } from "../launch";
import { relaunchRequest, shouldRelaunch, shouldRelaunchAfterIdleStop } from "../relaunch";
import { parseSettings } from "../settings";
import { DEFAULT_RUNNER_LABELS, sizeByLabel } from "../sizes";
import { decideWatchdog } from "../watchdog";

/**
 * Phases of one job's runner, stored in the Durable Object:
 *
 *   (none) ──mint JIT──▶ launching ──container started──▶ running ──container exited──▶ stopped
 *                          │  ▲                              ▲                              │
 *                          │  └─ start failed: stays launching, retried by the backstop     │
 *                          │  └─ Cloudflare could not start the container ──┤              │
 *                          └─ container found running without a record: adopted ─┘          │
 *                          ▲                                                                │
 *                          └── job queued again, never ran one: relaunch as next attempt ───┘
 *
 * The ledger row is always written before the phase changes, so if a ledger write fails the
 * phase still describes the old state and the next alarm/launch/reconcile writes it again.
 */
interface LaunchState {
	readonly request: LaunchRequest;
	readonly phase: "launching" | "running" | "stopped";
	readonly runnerId?: number;
	readonly startedAt?: number;
	readonly assigned: boolean;
	/** The registration was deleted as idle and the container is being stopped. */
	readonly released?: boolean;
	/** The container was asked to stop and is destroyed if it is still running at this time. */
	readonly stopBy?: number;
	readonly stoppedAt?: number;
	readonly exitCode?: number | null;
	readonly stopReason?: string;
}

export type LaunchOutcome = "started" | "already-started" | "retry-later" | "gave-up";

const STATE_KEY = "cf-actions:launch";
// Exit code the runner uses (with ACTIONS_RUNNER_RETURN_VERSION_DEPRECATED_EXIT_CODE=1) when GitHub
// refuses its version. The image needs rebuilding with a newer runner.
const RUNNER_VERSION_DEPRECATED_EXIT_CODE = 7;
// Keep retrying while GitHub keeps the job queued (it gives up after 24 hours); a job usually
// waits this long only because every instance of its size is busy.
const LAUNCH_RETRY_WINDOW_MS = 3 * 60 * 60_000;

// How often the alarm checks on a running container.
const WATCHDOG_INTERVAL_MS = 2 * 60_000;
// How long a container has to report its job and exit after SIGTERM.
const STOP_GRACE_MS = 5 * 60_000;
// Cloudflare stops a container once its Durable Object has been inactive this long. The watchdog
// alarm keeps the object active, so this only ends containers whose alarm was lost.
const INACTIVITY_TIMEOUT_MS = 60 * 60_000;
// A pending monitor() keeps the object in memory for up to 15 minutes, so exits are seen as they
// happen. Starting a new one before that runs out keeps it there for the whole job.
const MONITOR_RENEW_MS = 10 * 60_000;
const SIGTERM = 15;

/** How a container ended: its exit code, or the platform error that stopped it from running. */
type ContainerExit = { readonly exitCode: number } | { readonly error: string };

function containerExit(error: unknown): ContainerExit {
	const exitCode = (error as { exitCode?: unknown } | null)?.exitCode;
	return typeof exitCode === "number" ? { exitCode } : { error: errorMessage(error) };
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function isNameConflict(error: unknown): boolean {
	return (
		error instanceof GitHubApiError &&
		(error.status === 409 || (error.status === 422 && /already exists/i.test(error.body)))
	);
}

/**
 * One instance per GitHub job (named `job-<jobId>`), so duplicate or redelivered webhooks can
 * never start a second container. Mints a just-in-time runner registration, starts the
 * container with it, and watches over the container until it exits.
 */
export class JobRunner extends DurableObject<Env> {
	private readonly app: AppEnv;
	private readonly container: Container;
	private launching: Promise<LaunchOutcome> | undefined;
	private monitoredAt = 0;
	private exits: Promise<void> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.app = withObjects(env, ctx.exports);
		if (!ctx.container) throw new Error("JobRunner has no container attached");
		this.container = ctx.container;
		// The inactivity timeout and monitor() are lost when the object restarts, but the container is not.
		if (this.container.running) {
			void ctx.blockConcurrencyWhile(async () => {
				await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
				this.watchForExit((await this.loadState())?.runnerId);
			});
		}
	}

	/** Records the container's exit when it happens. `runnerId` identifies the launch being watched. */
	private watchForExit(runnerId: number | undefined): void {
		this.monitoredAt = Date.now();
		const exit = this.container.monitor().then((): ContainerExit => ({ exitCode: 0 }), containerExit);
		// Deliberately not awaited: it settles when the container stops, possibly hours from now. If
		// recording fails, the next alarm finds the container gone and records it.
		void exit.then((ended) => {
			// A renewed watch reports the same exit again, so handle them one at a time.
			this.exits = this.exits
				.then(() => this.onExit(ended, runnerId))
				.catch((error: unknown) => console.error(`recording the exit of runner ${runnerId} failed`, errorMessage(error)));
		});
	}

	private async startContainer(request: LaunchRequest, runnerId: number, jitConfig: string): Promise<void> {
		const size = sizeByLabel(request.size);
		if (!size) throw new Error(`Unknown size ${request.size}`);
		const image = this.container.images.runner;
		if (!image) throw new Error("the runner image is not configured");
		// Set first, so a container can never run without something checking on it.
		await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_INTERVAL_MS);
		this.container.start({
			image,
			instance: size.instanceType,
			enableInternet: true,
			env: { JIT_CONFIG: jitConfig },
		});
		// start() returns before the container is up; a failure to start arrives through monitor().
		this.watchForExit(runnerId);
		await this.container.setInactivityTimeout(INACTIVITY_TIMEOUT_MS);
	}

	/** Asks the container to stop. The alarm destroys it if it has not exited within the grace period. */
	private async stopContainer(state: LaunchState): Promise<void> {
		const stopBy = Date.now() + STOP_GRACE_MS;
		await this.saveState({ ...state, stopBy });
		await this.ctx.storage.setAlarm(stopBy);
		if (this.container.running) this.container.signal(SIGTERM);
	}

	private async loadState(): Promise<LaunchState | undefined> {
		return this.ctx.storage.get<LaunchState>(STATE_KEY);
	}

	private async saveState(state: LaunchState): Promise<void> {
		await this.ctx.storage.put(STATE_KEY, state);
	}

	private async github(appId: number): Promise<GitHubApp> {
		const creds = await registryStub(this.app).getApp(appId);
		if (!creds) throw new Error(`GitHub App ${appId} is not registered`);
		return new GitHubApp(creds);
	}

	/** Best-effort ledger annotation; never blocks the action it describes. */
	private async noteStopReason(state: LaunchState, reason: string): Promise<void> {
		await ledgerStub(this.app)
			.noteStopReason(state.request.runnerName, reason)
			.catch((error: unknown) => console.error(`noting stop reason for ${state.request.runnerName}`, error));
	}

	/** Idempotent: safe to call for every webhook delivery and every backstop pass. */
	async launch(request: LaunchRequest): Promise<LaunchOutcome> {
		const existing = await this.loadState();
		// Calls to GitHub yield the Durable Object's input gate, so coalesce concurrent launches.
		const coalesce = (work: () => Promise<LaunchOutcome>) => {
			this.launching ??= work().finally(() => {
				this.launching = undefined;
			});
			return this.launching;
		};

		// GitHub sends `queued` before an environment approval and again after it. A runner that
		// stopped without running a job (the idle watchdog stopped it while the job awaited
		// approval) may need a successor.
		if (existing?.phase === "stopped" && !existing.assigned) return coalesce(() => this.relaunch(existing, request));
		if (existing?.phase === "running" && existing.released && !existing.assigned) {
			// Its container is being stopped as idle, and a new one cannot start alongside it. Record
			// the next attempt; the backstop launches it once the container has exited.
			await this.recordRelaunch(existing, relaunchRequest(existing.request, request));
			return "retry-later";
		}
		if (existing?.phase === "running" || existing?.phase === "stopped") {
			// The ledger may have missed the last transition; repeat it (the writes are idempotent).
			await this.syncLedger(existing).catch((error: unknown) =>
				console.error(`ledger sync for ${request.runnerName} failed`, errorMessage(error)),
			);
			return "already-started";
		}
		// A relaunch stores its request before starting; keep using it rather than the first attempt's.
		return coalesce(() => this.doLaunch(existing?.request ?? request));
	}

	/**
	 * Starts the next attempt for a job whose runner stopped without running it, if GitHub says
	 * the job is queued. Otherwise drops any relaunch the backstop recorded for it.
	 */
	private async relaunch(existing: LaunchState, incoming: LaunchRequest): Promise<LaunchOutcome> {
		const next = relaunchRequest(existing.request, incoming);
		const job = await this.lookUpJob(existing.request);
		const status = job === undefined ? undefined : (job?.status ?? null);
		if (!shouldRelaunch(existing, status)) {
			await ledgerStub(this.app).cancelPending(next.runnerName, `job is no longer queued (${status ?? "gone"})`);
			await this.syncLedger(existing).catch((error: unknown) =>
				console.error(`ledger sync for ${existing.request.runnerName} failed`, errorMessage(error)),
			);
			return "already-started";
		}
		await this.recordRelaunch(existing, next, job?.name);
		// Defensive: the stopped phase is recorded when the container exits, so this should not happen.
		if (this.container.running) return "retry-later";
		console.log(`relaunching ${existing.request.runnerName} as ${next.runnerName} (job ${status ?? "status unknown"})`);
		await this.saveState({ request: next, phase: "launching", assigned: false });
		return this.doLaunch(next);
	}

	/** Writes the ledger row for a relaunch first, so the backstop finishes it if this one stops short. */
	private async recordRelaunch(existing: LaunchState, next: LaunchRequest, jobName?: string): Promise<void> {
		const ledger = ledgerStub(this.app);
		const name = jobName ?? (await ledger.get(existing.request.runnerName))?.jobName ?? `job ${next.jobId}`;
		await ledger.recordQueued(next, name, Date.now());
	}

	/** The job's status from GitHub: null if it no longer exists, undefined if the lookup failed. */
	private async lookUpJob(request: LaunchRequest): Promise<JobStatus | null | undefined> {
		try {
			const github = await this.github(request.appId);
			return await github.getJob(request, request.jobId);
		} catch (error) {
			console.error(`job lookup for ${request.runnerName} failed`, errorMessage(error));
			return undefined;
		}
	}

	private async syncLedger(state: LaunchState): Promise<void> {
		const ledger = ledgerStub(this.app);
		if (state.runnerId !== undefined && state.startedAt !== undefined) {
			await ledger.markRunning(state.request.runnerName, state.runnerId, state.startedAt);
		}
		if (state.phase === "stopped") {
			await ledger.markStopped(state.request.runnerName, {
				stoppedAt: state.stoppedAt ?? Date.now(),
				exitCode: state.exitCode ?? null,
				reason: state.stopReason ?? "exit",
			});
		}
	}

	private async doLaunch(request: LaunchRequest): Promise<LaunchOutcome> {
		const ledger = ledgerStub(this.app);
		const now = Date.now();
		const attempt = await ledger.markLaunchAttempt(request.runnerName, now);
		const prior = await this.loadState();

		// An earlier attempt started the container but was interrupted before recording it. Adopt it
		// rather than replacing it: its runner may already be running a job.
		if (prior?.runnerId !== undefined && this.container.running) {
			await this.adopt(prior);
			return "started";
		}

		const target = runnerTargetFor(request);
		let github: GitHubApp | undefined;
		let runnerId: number | undefined;
		try {
			github = await this.github(request.appId);
			// A previous attempt registered a runner but its container never started. Runner names
			// must be unique, so remove that registration first.
			if (prior?.runnerId !== undefined) await github.deleteRunner(target, prior.runnerId);

			// Checked before registering, so a job waiting for a slot leaves nothing behind on GitHub.
			const { maxRunnersPerSize } = parseSettings(this.app);
			if (!(await ledger.claimSlot(request.runnerName, request.size, maxRunnersPerSize))) {
				throw new Error(`all ${maxRunnersPerSize} ${request.size} runners are busy`);
			}

			const jit = await this.registerRunner(github, target, request);
			runnerId = jit.runnerId;
			await this.saveState({ request, phase: "launching", runnerId, assigned: false });

			await this.startContainer(request, runnerId, jit.encodedJitConfig);

			// markAssigned may have landed in the meantime.
			const current = await this.loadState();
			const running: LaunchState = {
				request,
				phase: "running",
				runnerId,
				startedAt: Date.now(),
				assigned: current?.assigned ?? false,
			};
			await this.recordRunning(running);
			return "started";
		} catch (error) {
			const giveUp = !attempt || now - attempt.createdAt > LAUNCH_RETRY_WINDOW_MS;
			console.error(`launch ${request.runnerName} failed (attempt ${attempt?.attempts ?? "?"})`, errorMessage(error));
			await ledger.markLaunchFailed(request.runnerName, errorMessage(error), giveUp);
			if (giveUp && github && runnerId !== undefined) {
				await github.deleteRunner(target, runnerId).catch(() => undefined);
			}
			return giveUp ? "gave-up" : "retry-later";
		}
	}

	private async registerRunner(github: GitHubApp, target: RunnerTarget, request: LaunchRequest) {
		const settings = parseSettings(this.app);
		const labels = [...DEFAULT_RUNNER_LABELS, request.size];
		// Repository runners always belong to the default group; groups are an organisation feature.
		const group = target.kind === "org" ? settings.runnerGroupId : 1;
		try {
			return await github.generateJitConfig(target, request.runnerName, labels, group);
		} catch (error) {
			// A registration with this name exists but its ID was never stored (the Durable Object was
			// evicted between minting and saving). Remove it and try once more.
			if (!isNameConflict(error)) throw error;
			const orphan = await github.findRunnerByName(target, request.runnerName);
			if (orphan === undefined) throw error;
			await github.deleteRunner(target, orphan);
			return github.generateJitConfig(target, request.runnerName, labels, group);
		}
	}

	private async recordRunning(state: LaunchState): Promise<void> {
		const { cancelled } = await ledgerStub(this.app).markRunning(
			state.request.runnerName,
			state.runnerId!,
			state.startedAt!,
		);
		await this.saveState(state);
		// The job was cancelled while we were starting. Free the runner unless it already took
		// another job with the same labels.
		if (cancelled && !state.assigned) await this.stopIfIdle(state, "job-cancelled");
	}

	private async adopt(state: LaunchState): Promise<void> {
		console.log(`adopting running container for ${state.request.runnerName}`);
		await this.recordRunning({ ...state, phase: "running", startedAt: state.startedAt ?? Date.now() });
	}

	/** Called when an `in_progress` webhook names this runner. */
	async markAssigned(): Promise<void> {
		const state = await this.loadState();
		if (state && !state.assigned) await this.saveState({ ...state, assigned: true });
	}

	/**
	 * Called when the job this runner was launched for is cancelled before starting. The runner may
	 * still have picked up another job with the same labels, so it is only stopped if idle.
	 */
	async cancelIfIdle(): Promise<boolean> {
		const state = await this.loadState();
		if (state?.phase !== "running" || state.assigned) return false;
		return this.stopIfIdle(state, "job-cancelled");
	}

	/** Checks on the container every `WATCHDOG_INTERVAL_MS` while it is running. */
	override async alarm(): Promise<void> {
		const state = await this.loadState();
		if (!this.container.running) {
			// It exited while this object was not in memory, or recording the exit failed.
			if (state?.phase === "running" && !this.launching) await this.recordStopped(null, "lost", Date.now());
			return;
		}
		// Re-arm first: an error below must not leave the container unwatched.
		await this.ctx.storage.setAlarm(Date.now() + WATCHDOG_INTERVAL_MS);
		if (Date.now() - this.monitoredAt > MONITOR_RENEW_MS) this.watchForExit(state?.runnerId);
		await this.checkContainer(state).catch((error: unknown) =>
			console.error(`watchdog for ${state?.request.runnerName ?? "unknown runner"} failed`, errorMessage(error)),
		);
	}

	private async checkContainer(state: LaunchState | undefined): Promise<void> {
		if (!state || state.phase === "stopped") {
			// A container with no live launch record should not exist; nothing will ever use it.
			await this.container.destroy();
			return;
		}
		if (state.stopBy !== undefined) {
			if (Date.now() >= state.stopBy) await this.container.destroy();
			else await this.ctx.storage.setAlarm(state.stopBy);
			return;
		}
		if (state.phase === "launching") {
			// Started, but the launch that started it never recorded it (and is no longer running).
			if (!this.launching && state.runnerId !== undefined) await this.adopt(state);
			return;
		}
		if (state.startedAt === undefined) return;

		const settings = parseSettings(this.app);
		const decision = decideWatchdog({
			now: Date.now(),
			startedAt: state.startedAt,
			assigned: state.assigned,
			idleTimeoutMs: settings.idleTimeoutMs,
			maxJobMs: settings.maxJobMs,
		});
		if (decision === "stop-overdue") {
			await this.noteStopReason(state, "max-runtime");
			await this.stopContainer(state);
		} else if (decision === "check-idle") {
			await this.stopIfIdle(state, "idle-timeout");
		}
	}

	/**
	 * Stops the container only if GitHub confirms the runner is not running a job. The
	 * registration is deleted before stopping: once it is gone GitHub cannot assign new work, and
	 * GitHub refuses to delete a runner that is mid-job, which closes the race with assignment.
	 */
	private async stopIfIdle(state: LaunchState, reason: string): Promise<boolean> {
		if (state.runnerId === undefined) return false;
		const target = runnerTargetFor(state.request);
		try {
			const github = await this.github(state.request.appId);
			const runner = await github.getRunner(target, state.runnerId);
			if (runner?.busy) {
				await this.saveState({ ...state, assigned: true });
				return false;
			}
			await github.deleteRunner(target, state.runnerId);
		} catch (error) {
			if (isBusyRunnerError(error)) {
				// Busy after all: it picked up a job between the two calls.
				await this.saveState({ ...state, assigned: true });
				return false;
			}
			// Cannot tell whether it is safe to stop (including other 422s, such as rate limiting);
			// try again on the next tick.
			console.error(`idle check for ${state.request.runnerName} failed`, errorMessage(error));
			return false;
		}
		await this.noteStopReason(state, reason);
		// Until the exit is recorded, a `queued` webhook for this job must not count it as running.
		await this.stopContainer({ ...state, released: true });
		if (reason === "idle-timeout") await this.relaunchIfStillQueued(state);
		return true;
	}

	/**
	 * After removing an idle runner: if its job was approved just before the idle check, the second
	 * `queued` webhook found this runner still alive, so record the next attempt for the backstop.
	 */
	private async relaunchIfStillQueued(state: LaunchState): Promise<void> {
		const job = await this.lookUpJob(state.request);
		if (!shouldRelaunchAfterIdleStop(job === undefined ? undefined : (job?.status ?? null))) return;
		await this.recordRelaunch(state, relaunchRequest(state.request, state.request), job?.name).catch((error: unknown) =>
			console.error(`recording relaunch for ${state.request.runnerName} failed`, errorMessage(error)),
		);
	}

	private async onExit(exit: ContainerExit, runnerId: number | undefined): Promise<void> {
		// A container can fail before the launch that started it has finished recording it.
		await this.launching?.catch(() => undefined);
		const state = await this.loadState();
		// More than one monitor() can report the same exit, and a retry may have replaced this launch.
		if (!state || state.runnerId !== runnerId || state.phase !== "running") return;

		if ("exitCode" in exit) {
			const reason =
				exit.exitCode === RUNNER_VERSION_DEPRECATED_EXIT_CODE ? "runner version too old: redeploy" : "exit";
			await this.recordStopped(exit.exitCode, reason, Date.now());
		} else if (state.assigned || state.stopBy !== undefined) {
			await this.recordStopped(null, exit.error, Date.now());
		} else {
			await this.recordStartFailed(state, exit.error);
		}
	}

	/** Cloudflare could not run the container and no job was lost, so let the backstop try again. */
	private async recordStartFailed(state: LaunchState, error: string): Promise<void> {
		const { runnerName } = state.request;
		console.error(`container for ${runnerName} did not start`, error);
		const ledger = ledgerStub(this.app);
		const row = await ledger.get(runnerName);
		const giveUp = !row || Date.now() - row.createdAt > LAUNCH_RETRY_WINDOW_MS;
		await ledger.markStartFailed(runnerName, `container did not start: ${error}`, giveUp);
		// Keeps the runner ID, so the next attempt removes the unused registration first.
		await this.saveState({ request: state.request, phase: "launching", runnerId: state.runnerId, assigned: false });
	}

	private async recordStopped(exitCode: number | null, reason: string, stoppedAt: number): Promise<void> {
		const state = await this.loadState();
		// A container that exits while still `launching` failed to start; the launch path records
		// that attempt and the backstop retries it.
		if (!state || state.phase === "launching") return;

		const stopped: LaunchState =
			state.phase === "stopped" ? state : { ...state, phase: "stopped", stoppedAt, exitCode, stopReason: reason };
		await this.syncLedger(stopped);
		if (state.phase === "stopped") return;
		await this.saveState(stopped);

		// Ephemeral runners deregister themselves after a job. One that never ran a job, or crashed,
		// leaves an offline registration behind.
		if (!state.assigned && state.runnerId !== undefined) {
			try {
				const github = await this.github(state.request.appId);
				await github.deleteRunner(runnerTargetFor(state.request), state.runnerId);
			} catch (error) {
				console.error(`cleanup of ${state.request.runnerName} failed`, errorMessage(error));
			}
		}
	}

	/**
	 * Backstop for the ledger row of `runnerName`: records a stop that was never observed (or whose
	 * ledger write failed), and destroys a container that somehow outlived its watchdog.
	 */
	async reconcile(runnerName: string): Promise<"running" | "stopped"> {
		const state = await this.loadState();
		if (state?.request.runnerName !== runnerName) {
			// An earlier attempt, or a runner from before JobRunner existed: nothing here describes it.
			await ledgerStub(this.app).markLost(runnerName);
			return "stopped";
		}
		if (this.container.running) {
			const maxJobMs = parseSettings(this.app).maxJobMs;
			if (state.startedAt === undefined || Date.now() - state.startedAt <= maxJobMs) return "running";
			await this.container.destroy();
			await this.recordStopped(null, "max-runtime", Date.now());
			return "stopped";
		}
		await this.recordStopped(null, "lost", Date.now());
		return "stopped";
	}
}
