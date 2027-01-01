import type { AppSummary } from "../durable/app-registry";
import type { LiveSnapshot } from "../durable/job-ledger";
import { type RawHtml, html } from "../html";
import { jobUrl, time } from "./layout";

/** How far back the dashboard reports jobs that were refused or could not start. */
export const PROBLEM_WINDOW_MS = 24 * 60 * 60_000;
// One failed check is usually a blip on GitHub's side, so wait for a few in a row.
const FAILING_MS = 5 * 60_000;
const CHECKS_STOPPED_MS = 10 * 60_000;

function fixFor(reason: string): RawHtml | string {
	if (reason.startsWith("public repository")) {
		return html`Anyone who can open a pull request on a public repository could run code here, so these are off by default. Set <code>ALLOW_PUBLIC_REPOS</code> to <code>"true"</code> in <code>cloudflare.config.ts</code> to allow them.`;
	}
	if (reason.startsWith("owner ")) return html`Add the owner to <code>ALLOWED_OWNERS</code> in <code>cloudflare.config.ts</code>.`;
	return html`Change <code>runs-on</code> in the workflow. These runners only have their size label and <code>self-hosted</code>, <code>linux</code> and <code>x64</code>.`;
}

function problem(title: RawHtml | string, body: RawHtml): RawHtml {
	return html`<div class="card problem"><b>${title}</b>${body}</div>`;
}

/** Everything that stops jobs from running, each with what to do about it. Empty when all is well. */
export function problems(snapshot: LiveSnapshot, apps: readonly AppSummary[], now: number): RawHtml[] {
	const found: RawHtml[] = [];
	if (snapshot.runnerTooOld) {
		found.push(
			problem(
				"GitHub no longer accepts this runner version, so jobs cannot start",
				html`<p>Update it with <code>pnpm update-runner</code> in your copy of the repository, then deploy.</p>`,
			),
		);
	}
	for (const app of apps) {
		const check = snapshot.checks.find((candidate) => candidate.appId === app.appId);
		if (!check) continue;
		if (now - check.checkedAt > CHECKS_STOPPED_MS) {
			found.push(
				problem(
					html`Background checks for ${app.name} have not run since ${time(check.checkedAt, "ago")}`,
					html`<p>They retry launches and missed webhooks. Check that the Worker's cron trigger is on, and its logs for errors.</p>`,
				),
			);
		} else if (check.failingSince !== null && check.checkedAt - check.failingSince >= FAILING_MS) {
			found.push(
				problem(
					html`GitHub refuses the App ${app.name}`,
					html`<p>${check.error}</p><p>Check that <a href="${app.htmlUrl}">the App</a> still exists. If it was deleted or its key was removed, <a href="/setup">create a new one</a>.</p>`,
				),
			);
		}
		if (check.undelivered > 0) {
			found.push(
				problem(
					`GitHub could not deliver ${check.undelivered} job ${check.undelivered === 1 ? "event" : "events"} in the last 30 minutes`,
					html`<p>Jobs they were about may be stuck. Re-run any that stay queued.</p>`,
				),
			);
		}
	}
	if (snapshot.failedLaunches.length > 0) {
		found.push(
			problem(
				"No runner could be started for these jobs, which are still queued on GitHub",
				html`<ul>${snapshot.failedLaunches.map(
					(record) => html`<li>${
						record.runId === null
							? html`${record.repoFullName} · ${record.jobName}`
							: html`<a href="/runs/${record.runId}?job=${record.jobId}">${record.repoFullName} · ${record.jobName}</a>`
					}: ${record.error ?? "unknown error"}</li>`,
				)}</ul>`,
			),
		);
	}
	for (const group of snapshot.refusals) {
		found.push(
			problem(
				html`${group.jobs === 1 ? "A job" : `${group.jobs} jobs`} in ${group.repoFullName} cannot run here: ${group.reason}`,
				html`<p>${fixFor(group.reason)}</p><p class="muted">Latest: <a href="${jobUrl(group.repoFullName, group.latestRunId, group.latestJobId)}">${group.latestJobName}</a>, ${time(group.latestAt, "ago")}</p>`,
			),
		);
	}
	return found;
}
