import { GitHubApp } from "./github/client";
import type { WebhookDelivery } from "./github/types";
import { type AppEnv, ledgerStub, loadSettings, pickLaunchRequest, registryStub, runnerStub } from "./launch";
import { backfillRuns, refreshOpenRuns } from "./runs";

const MINUTE_MS = 60_000;
export const REDELIVERY_WINDOW_MS = 30 * MINUTE_MS;
export const MAX_DELIVERY_ATTEMPTS = 3;
export const PENDING_GRACE_MS = 2 * MINUTE_MS;
const OVERDUE_GRACE_MS = 20 * MINUTE_MS;
const LEDGER_RETENTION_MS = 30 * 24 * 60 * MINUTE_MS;

const succeeded = (delivery: WebhookDelivery) => delivery.status_code >= 200 && delivery.status_code < 300;

/** Recent `workflow_job` deliveries grouped by event, leaving out events that got through. */
function undeliveredEvents(deliveries: readonly WebhookDelivery[], now: number, windowMs: number): WebhookDelivery[][] {
	const byGuid = new Map<string, WebhookDelivery[]>();
	for (const delivery of deliveries) {
		if (delivery.event !== "workflow_job") continue;
		if (now - Date.parse(delivery.delivered_at) > windowMs) continue;
		byGuid.set(delivery.guid, [...(byGuid.get(delivery.guid) ?? []), delivery]);
	}
	return [...byGuid.values()].filter((attempts) => !attempts.some(succeeded));
}

/** Events that failed every attempt we are willing to make, so their jobs may be stuck. */
export function countAbandoned(
	deliveries: readonly WebhookDelivery[],
	now: number,
	windowMs = REDELIVERY_WINDOW_MS,
	maxAttempts = MAX_DELIVERY_ATTEMPTS,
): number {
	return undeliveredEvents(deliveries, now, windowMs).filter((attempts) => attempts.length >= maxAttempts).length;
}

/**
 * Picks `workflow_job` deliveries to redeliver: those in the window whose every attempt failed,
 * and that have not yet been attempted `maxAttempts` times. Returns the newest attempt's ID for
 * each, since that is the one GitHub redelivers from.
 */
export function selectRedeliveries(
	deliveries: readonly WebhookDelivery[],
	now: number,
	windowMs = REDELIVERY_WINDOW_MS,
	maxAttempts = MAX_DELIVERY_ATTEMPTS,
): number[] {
	const selected: number[] = [];
	for (const attempts of undeliveredEvents(deliveries, now, windowMs)) {
		if (attempts.length >= maxAttempts) continue;
		const newest = attempts.reduce((a, b) => (Date.parse(b.delivered_at) > Date.parse(a.delivered_at) ? b : a));
		selected.push(newest.id);
	}
	return selected;
}

async function redeliverFailedWebhooks(env: AppEnv, now: number): Promise<void> {
	const registry = registryStub(env);
	for (const summary of await registry.listApps()) {
		try {
			const creds = await registry.getApp(summary.appId);
			if (!creds) continue;
			const github = new GitHubApp(creds);
			const deliveries = await github.listDeliveriesSince(now - REDELIVERY_WINDOW_MS);
			const ids = selectRedeliveries(deliveries, now);
			for (const id of ids) await github.redeliver(id);
			if (ids.length > 0) console.log(`redelivered ${ids.length} webhook(s) for App ${summary.appId}`);
			await ledgerStub(env).recordAppCheck(summary.appId, now, { undelivered: countAbandoned(deliveries, now) });
		} catch (error) {
			console.error(`webhook redelivery for App ${summary.appId} failed`, error);
			await ledgerStub(env)
				.recordAppCheck(summary.appId, now, { error: error instanceof Error ? error.message : String(error) })
				.catch(() => undefined);
		}
	}
}

async function redriveStuckLaunches(env: AppEnv, now: number): Promise<void> {
	for (const record of await ledgerStub(env).listStuckPending(now - PENDING_GRACE_MS, now)) {
		try {
			const outcome = await runnerStub(env, record.jobId).launch(pickLaunchRequest(record));
			console.log(`re-drove ${record.runnerName}: ${outcome}`);
		} catch (error) {
			console.error(`re-drive of ${record.runnerName} failed`, error);
		}
	}
}

async function reconcileOverdueRunners(env: AppEnv, now: number): Promise<void> {
	const { maxJobMs } = await loadSettings(env);
	for (const record of await ledgerStub(env).listOverdueRunning(now - maxJobMs - OVERDUE_GRACE_MS)) {
		try {
			await runnerStub(env, record.jobId).reconcile(record.runnerName);
		} catch (error) {
			console.error(`reconcile of ${record.runnerName} failed`, error);
		}
	}
}

/** Runs every minute from the cron trigger. Each step is independent and failure-tolerant. */
export async function runBackstop(env: AppEnv, now = Date.now()): Promise<void> {
	await Promise.allSettled([
		redeliverFailedWebhooks(env, now),
		redriveStuckLaunches(env, now),
		reconcileOverdueRunners(env, now),
		refreshOpenRuns(env, now),
		backfillRuns(env, now),
		ledgerStub(env).prune(now - LEDGER_RETENTION_MS),
	]);
}
