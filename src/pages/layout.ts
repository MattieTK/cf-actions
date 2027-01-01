import { BROWSER_SCRIPT } from "../browser";
import type { RunRecord } from "../durable/job-ledger";
import { formatEvent } from "../format";
import { type PageOptions, type RawHtml, html, page, raw } from "../html";
import type { JobState } from "../jobs";

export type Section = "runs" | "analytics" | "runners" | "settings" | "setup";

const NAV: readonly [Section, string, string][] = [
	["runs", "/", "Runs"],
	["analytics", "/analytics", "Analytics"],
	["runners", "/runners", "Runners"],
	["settings", "/settings", "Settings"],
	["setup", "/setup", "Setup"],
];

export function appPage(
	title: string,
	section: Section,
	body: RawHtml,
	options: Pick<PageOptions, "status" | "refresh"> = {},
): Response {
	const header = html`<header class="top"><nav aria-label="Main"><a class="brand" href="/">cf-actions</a>
${NAV.map(([id, href, label]) => html`<a href="${href}"${id === section ? raw(' aria-current="page"') : ""}>${label}</a>`)}
<span id="stale" class="warn" role="status" hidden>Not updating. Reload to sign in again.</span></nav></header>`;
	return page(`${title} · cf-actions`, body, { ...options, header, script: BROWSER_SCRIPT });
}

/** FNV-1a, only to notice that a part of the page changed. */
function fingerprint(text: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < text.length; i++) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
	return (hash >>> 0).toString(36);
}

/** A part of the page that an open tab replaces when it changes. */
export function live(id: string, body: RawHtml, attributes: RawHtml | "" = ""): RawHtml {
	return html`<div id="${id}" data-live="${fingerprint(body.value)}"${attributes}>${body}</div>`;
}

export function time(at: number, as: "ago" | "elapsed" | "until"): RawHtml {
	const iso = new Date(at).toISOString();
	// Without the script, and while comparing versions of a page, the time is absolute.
	return html`<time datetime="${iso}" data-as="${as}">${iso.replace("T", " ").slice(0, 16)} UTC</time>`;
}

const svg = (body: string, cls = "") =>
	raw(
		`<svg class="icon ${cls}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${body}</svg>`,
	);
const disc = '<circle cx="8" cy="8" r="6.8"/>';

const STATE_ICONS: Record<JobState, RawHtml> = {
	passed: svg(`${disc}<path d="M5.2 8.2l2 2 3.6-4"/>`, "ok"),
	failed: svg(`${disc}<path d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"/>`, "bad"),
	stuck: svg(`${disc}<path d="M8 4.6v4M8 11.2v.1"/>`, "bad"),
	running: svg('<circle cx="8" cy="8" r="6.4" opacity=".25"/><path d="M8 1.6a6.4 6.4 0 0 1 6.4 6.4"/>', "busy spin"),
	waiting: svg(`${disc}<path d="M8 4.5V8l2.2 1.6"/>`, "warn"),
	cancelled: svg(`${disc}<path d="M4 12L12 4"/>`, "muted"),
	unknown: svg(`${disc}<path d="M5.5 8h5"/>`, "muted"),
};

export const STATE_LABELS: Record<JobState, string> = {
	passed: "Passed",
	failed: "Failed",
	stuck: "Could not start",
	running: "Running",
	waiting: "Waiting",
	cancelled: "Cancelled",
	unknown: "No result",
};

/** An icon that says its meaning to screen readers and on hover. */
export function stateIcon(state: JobState): RawHtml {
	const label = STATE_LABELS[state];
	return html`<span role="img" aria-label="${label}" title="${label}">${STATE_ICONS[state]}</span>`;
}

const branchIcon = svg('<circle cx="4.5" cy="3.5" r="1.7"/><circle cx="4.5" cy="12.5" r="1.7"/><circle cx="11.5" cy="5" r="1.7"/><path d="M4.5 5.2v5.6M11.5 6.7c0 2.4-7 1.6-7 4"/>');
const pullIcon = svg('<circle cx="4" cy="3.5" r="1.7"/><circle cx="4" cy="12.5" r="1.7"/><circle cx="12" cy="12.5" r="1.7"/><path d="M4 5.2v5.6M12 10.8V5.5a2 2 0 0 0-2-2H7.5M9 1.7L7.2 3.5 9 5.3"/>');
const commitIcon = svg('<circle cx="8" cy="8" r="2.6"/><path d="M1 8h4.4M10.6 8H15"/>');

export const repoUrl = (repoFullName: string) =>
	`https://github.com/${repoFullName.split("/").map(encodeURIComponent).join("/")}`;
export const runUrl = (repoFullName: string, runId: number) => `${repoUrl(repoFullName)}/actions/runs/${runId}`;
export const jobUrl = (repoFullName: string, runId: number, jobId: number) =>
	`${runUrl(repoFullName, runId)}/job/${jobId}`;

export const runTitle = (run: RunRecord) => run.title ?? run.workflowName ?? `Run ${run.runId}`;

/** Workflow, branch or pull request, commit and trigger. */
export function runMeta(run: RunRecord, options: { repo: boolean }): RawHtml {
	const url = repoUrl(run.repoFullName);
	return html`<div class="meta">
${options.repo ? html`<span>${run.repoFullName}</span>` : ""}
${run.workflowName && run.workflowName !== run.title ? html`<span>${run.workflowName}</span>` : ""}
${
	run.pullRequest !== null
		? html`<span>${pullIcon} <a href="${url}/pull/${run.pullRequest}">#${run.pullRequest}</a></span>`
		: run.branch
			? html`<span>${branchIcon} ${run.branch}</span>`
			: ""
}
${run.sha ? html`<span>${commitIcon} <a href="${url}/commit/${run.sha}">${run.sha.slice(0, 7)}</a></span>` : ""}
${run.event ? html`<span>${formatEvent(run.event)}</span>` : ""}
${run.attempt > 1 ? html`<span>Attempt ${run.attempt}</span>` : ""}
</div>`;
}

export function select(name: string, label: string, value: string, options: readonly (readonly [string, string])[]): RawHtml {
	return html`<label><select name="${name}" aria-label="${label}">${options.map(
		([id, text]) => html`<option value="${id}"${id === value ? raw(" selected") : ""}>${text}</option>`,
	)}</select></label>`;
}

/** A query string, leaving out empty values. */
export function query(params: Record<string, string | number | null | undefined>): string {
	const search = new URLSearchParams();
	for (const [key, value] of Object.entries(params)) if (value) search.set(key, String(value));
	return search.size > 0 ? `?${search}` : "";
}
