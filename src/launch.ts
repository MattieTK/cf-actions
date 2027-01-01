import type { RunnerTarget, WorkflowJobEvent } from "./github/types";
import type { AppRegistry } from "./durable/app-registry";
import type { JobLedger } from "./durable/job-ledger";
import type { JobRunner } from "./durable/runner";
import { type Settings, parseSettings } from "./settings";
import { type RunnerSize, type SizeLabel, runnerNameFor, runnerObjectName } from "./sizes";

/** The Worker's own Durable Objects, taken from `ctx.exports`. */
export interface OwnObjects {
	readonly JobRunner: DurableObjectNamespace<JobRunner>;
	readonly AppRegistry: DurableObjectNamespace<AppRegistry>;
	readonly JobLedger: DurableObjectNamespace<JobLedger>;
}

/** The configured environment plus the Worker's own Durable Objects. */
export type AppEnv = Env & { readonly objects: OwnObjects };

export function withObjects(env: Env, objects: OwnObjects): AppEnv {
	return { ...env, objects };
}

/** Everything a Runner Durable Object needs to start a runner. Persisted in the ledger so the
 * backstop can re-drive a launch without the original webhook. */
export interface LaunchRequest {
	readonly runnerName: string;
	readonly size: SizeLabel;
	readonly jobId: number;
	readonly appId: number;
	readonly installationId: number;
	readonly owner: string;
	readonly ownerType: string;
	readonly repo: string;
	readonly repoFullName: string;
}

export function launchRequestFromEvent(
	event: WorkflowJobEvent,
	size: RunnerSize,
	appId: number,
): LaunchRequest | undefined {
	const installationId = event.installation?.id;
	if (!installationId) return undefined;
	return {
		runnerName: runnerNameFor(size, event.workflow_job.id),
		size: size.label,
		jobId: event.workflow_job.id,
		appId,
		installationId,
		owner: event.repository.owner.login,
		ownerType: event.repository.owner.type,
		repo: event.repository.name,
		repoFullName: event.repository.full_name,
	};
}

/**
 * Organisation-owned repos get organisation runners (needs only the narrow "Self-hosted runners"
 * org permission). Personal repos can only have repository runners.
 */
export function runnerTargetFor(request: LaunchRequest): RunnerTarget {
	return request.ownerType === "Organization"
		? { kind: "org", org: request.owner, installationId: request.installationId }
		: { kind: "repo", owner: request.owner, repo: request.repo, installationId: request.installationId };
}

export function runnerStub(env: AppEnv, jobId: number) {
	return env.objects.JobRunner.getByName(runnerObjectName(jobId));
}

export function ledgerStub(env: AppEnv) {
	return env.objects.JobLedger.getByName("default");
}

export function registryStub(env: AppEnv) {
	return env.objects.AppRegistry.getByName("default");
}

/**
 * The settings in force, including changes made from the dashboard. Rejects when those cannot be
 * read: acting on the configured job time instead could end a job that was allowed to run longer.
 */
export async function loadSettings(env: AppEnv): Promise<Settings> {
	return parseSettings(env, await ledgerStub(env).getSettings());
}

/** Copies only the launch fields out of a larger object (such as a ledger record). */
export function pickLaunchRequest(source: LaunchRequest): LaunchRequest {
	const { runnerName, size, jobId, appId, installationId, owner, ownerType, repo, repoFullName } = source;
	return { runnerName, size, jobId, appId, installationId, owner, ownerType, repo, repoFullName };
}
