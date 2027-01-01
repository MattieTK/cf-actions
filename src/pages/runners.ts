import type { LiveSnapshot, RunnerRecord } from "../durable/job-ledger";
import { formatDuration, formatUsd } from "../format";
import { type RawHtml, html } from "../html";
import { runnerCost } from "../jobs";
import { type AppEnv, ledgerStub, loadSettings } from "../launch";
import { SIZES } from "../sizes";
import { appPage, live, time } from "./layout";
import { PROBLEM_WINDOW_MS } from "./problems";

function capacity(snapshot: LiveSnapshot, limit: number): RawHtml {
	return html`<div class="stats">${SIZES.map((size) => {
		const used = snapshot.slots[size.label] ?? 0;
		const waiting = snapshot.active.filter((record) => record.size === size.label && record.status === "pending").length;
		const share = Math.min(100, (used / limit) * 100);
		return html`<div class="card stat"><span class="muted">${size.label} · ${size.vcpu} vCPU, ${size.memoryGiB} GiB</span>
<b>${used} of ${limit}</b><span class="muted">in use${waiting > 0 ? `, ${waiting} ${waiting === 1 ? "job" : "jobs"} waiting` : ""}</span>
<div class="meter${used >= limit ? " full" : ""}"><i style="width:${share}%"></i></div></div>`;
	})}</div>`;
}

const STATUS: Record<RunnerRecord["status"], string> = {
	pending: "Waiting to start",
	running: "Running",
	stopped: "Stopped",
	failed: "Could not start",
	cancelled: "Not needed",
};

function row(record: RunnerRecord, now: number): RawHtml {
	const cost = runnerCost(record, now);
	const active = record.startedAt !== null && record.stoppedAt === null;
	const runId = record.assignedRunId ?? record.runId;
	const job = record.assignedJobName ?? record.jobName;
	return html`<tr><td>${time(record.createdAt, "ago")}</td><td>${record.size}</td>
<td class="wrap">${runId === null ? job : html`<a href="/runs/${runId}?job=${record.assignedJobId ?? record.jobId}">${job}</a>`}<div class="muted">${record.assignedRepoFullName ?? record.repoFullName}</div></td>
<td class="${record.status === "failed" ? "bad" : ""}">${STATUS[record.status]}</td>
<td class="num">${active ? time(record.startedAt!, "elapsed") : formatDuration(cost.containerSeconds)}</td>
<td class="num">${formatDuration(cost.jobSeconds)}</td>
<td class="num">${active ? "" : formatUsd(cost.cloudflareMaxUsd)}</td><td class="num">${formatUsd(cost.githubUsd)}</td>
<td class="wrap muted">${record.error ?? record.stopReason ?? ""}</td></tr>`;
}

export async function runnersPage(_request: Request, env: AppEnv, now = Date.now()): Promise<Response> {
	const ledger = ledgerStub(env);
	const [snapshot, recent, { maxRunnersPerSize, idleTimeoutMs, maxJobMs }] = await Promise.all([
		ledger.liveSnapshot(now - PROBLEM_WINDOW_MS),
		ledger.listRecent(100),
		loadSettings(env),
	]);
	return appPage(
		"Runners",
		"runners",
		html`<h1>Runners</h1>
<p class="muted">Each job gets a container of its own. Jobs wait when all runners of their size are busy. Unused runners stop after ${formatDuration(idleTimeoutMs / 1000)}, and any runner after ${formatDuration(maxJobMs / 1000)}. <a href="/settings">Change these limits</a>.</p>
${live("capacity", capacity(snapshot, maxRunnersPerSize))}
<h2>Last 100 runners</h2>
${live(
	"recent",
	html`<div class="table-wrap"><table><thead><tr><th>Requested</th><th>Size</th><th>Job</th><th>Status</th><th class="num">Container</th><th class="num">Job time</th><th class="num">Cloudflare, at most</th><th class="num">GitHub</th><th>Note</th></tr></thead>
<tbody>${recent.map((record) => row(record, now))}</tbody></table></div>${recent.length === 0 ? html`<p class="muted">None yet.</p>` : ""}`,
)}`,
		{ refresh: true },
	);
}
