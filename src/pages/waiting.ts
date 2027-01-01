import { PENDING_GRACE_MS } from "../backstop";
import { retryDelayMs, type RunnerRecord } from "../durable/job-ledger";
import { type RawHtml, html } from "../html";
import type { Job } from "../jobs";
import { time } from "./layout";

/** When the backstop will next try to launch a pending runner. */
export function nextAttemptAt(record: RunnerRecord): number {
	const due = record.lastAttemptAt === null ? 0 : record.lastAttemptAt + retryDelayMs(record.launchAttempts);
	return Math.max(due, record.createdAt + PENDING_GRACE_MS);
}

export const isBusy = (error: string | null) => /^all \d+ \S+ runners are busy$/.test(error ?? "");

/** Why a job that has not started is still waiting, in words. Null for other jobs. */
export function waitingReason(job: Job): RawHtml | null {
	const { runner, state } = job;
	if (state === "stuck") return html`No runner could be started, so it is still queued on GitHub: ${runner.error ?? "unknown error"}`;
	if (state !== "waiting") return null;
	if (runner.status === "pending") {
		if (runner.error === null) return html`Starting a runner`;
		const reason = isBusy(runner.error)
			? html`${runner.error.replace(/^a/, "A")}`
			: html`A runner could not be started (${runner.error})`;
		return html`${reason}. Next try ${time(nextAttemptAt(runner), "until")}.`;
	}
	if (runner.stoppedAt !== null) {
		return html`Its runner stopped because GitHub gave it no job. If the job needs approval, a new runner starts once it is approved.`;
	}
	return html`A runner is starting or ready, and GitHub has not given it the job yet`;
}
