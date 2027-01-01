import type { RunRecord } from "../durable/job-ledger";
import { formatDuration, formatUsd } from "../format";
import { GitHubApiError } from "../github/client";
import type { WorkflowJob, WorkflowStep } from "../github/types";
import { PAGE_HEADERS, type RawHtml, html, raw } from "../html";
import { type Job, type JobState, buildJobs, currentJobs, resultOf, runState, runnerCost, waitSeconds } from "../jobs";
import { type AppEnv, ledgerStub } from "../launch";
import { readTail, renderLog, splitLog } from "../log";
import { githubFor } from "../runs";
import { STATE_LABELS, appPage, jobUrl, live, runMeta, runTitle, runUrl, stateIcon, time } from "./layout";
import { waitingReason } from "./waiting";

/** One job as shown: GitHub's view, ours, or both. */
interface ShownJob {
	readonly id: number;
	readonly name: string;
	readonly state: JobState;
	readonly startedAt: number | null;
	readonly completedAt: number | null;
	readonly steps: readonly WorkflowStep[];
	/** Missing when the job ran on a GitHub-hosted or other runner. */
	readonly ours: Job | undefined;
}

const parse = (value: string | null | undefined) => (value ? Date.parse(value) : null);

function apiState(job: Pick<WorkflowJob, "status" | "conclusion">): JobState {
	if (job.status === "completed") return resultOf(job.conclusion);
	return job.status === "in_progress" ? "running" : "waiting";
}

export function mergeJobs(fromGitHub: readonly WorkflowJob[] | null, ours: readonly Job[]): ShownJob[] {
	const known = new Map(ours.map((job) => [job.jobId, job]));
	if (!fromGitHub) {
		return ours.map((job) => ({
			id: job.jobId,
			name: job.name,
			state: job.state,
			startedAt: job.startedAt,
			completedAt: job.completedAt,
			steps: [],
			ours: job,
		}));
	}
	return fromGitHub.map((job) => {
		const mine = known.get(job.id);
		const state = apiState(job);
		return {
			id: job.id,
			name: job.name,
			state: state === "waiting" && mine?.state === "stuck" ? "stuck" : state,
			// GitHub fills in a start time for jobs that are still queued.
			startedAt: state === "waiting" ? null : parse(job.started_at),
			completedAt: parse(job.completed_at),
			steps: job.steps ?? [],
			ours: mine,
		};
	});
}

function length(from: number | null, to: number | null): RawHtml | string {
	if (from === null) return "";
	return to === null ? time(from, "elapsed") : formatDuration((to - from) / 1000);
}

const stepState = (step: WorkflowStep): JobState =>
	step.conclusion === "skipped" ? "cancelled" : apiState(step);

function stepLine(step: WorkflowStep): RawHtml {
	const from = parse(step.started_at);
	const to = parse(step.completed_at);
	// GitHub gives whole seconds.
	const took =
		step.conclusion === "skipped" ? "Skipped" : from !== null && to !== null && to - from < 1000 ? "<1s" : length(from, to);
	return html`${stateIcon(stepState(step))}<span class="name">${step.name}</span><span class="muted">${step.status === "queued" ? "" : took}</span>`;
}

/** The steps alone, or with each one's log when there is one. The first failed step starts open. */
function stepList(steps: readonly WorkflowStep[], logs?: Map<number, string[]>): RawHtml {
	const failed = steps.find((step) => resultOf(step.conclusion) === "failed");
	return html`${steps.map((step) => {
		const lines = logs?.get(step.number);
		if (!lines || lines.length === 0) return html`<div class="step"><div class="line">${stepLine(step)}</div></div>`;
		const { html: body, hidden } = renderLog(lines);
		return html`<details class="step"${step === failed ? raw(" open") : ""}><summary>${stepLine(step)}</summary>
${hidden > 0 ? html`<div class="line muted">${hidden} earlier lines are only in the raw log.</div>` : ""}<pre class="log" tabindex="0">${body}</pre></details>`;
	})}`;
}

function jobFacts(job: ShownJob, now: number): RawHtml {
	if (!job.ours) return html`<div class="muted">This job does not use these runners.</div>`;
	const wait = waitSeconds(job.ours);
	const costs = job.ours.runners.map((record) => runnerCost(record, now));
	const most = costs.reduce((total, cost) => total + cost.cloudflareMaxUsd, 0);
	const github = costs.reduce((total, cost) => total + cost.githubUsd, 0);
	const { runner, runners } = job.ours;
	const ended = runner.stopReason && !["exit", "job-cancelled"].includes(runner.stopReason) ? runner.stopReason : null;
	return html`<div class="meta"><span>${job.ours.size}</span>
${wait !== null ? html`<span>Waited ${formatDuration(wait)} for a runner</span>` : ""}
${job.completedAt !== null && most > 0 ? html`<span>Cost ${formatUsd(most)} at most${github > 0 ? `, GitHub ${formatUsd(github)}` : ""}</span>` : ""}
${runners.length > 1 ? html`<span>${runners.length} runners started</span>` : ""}</div>
${ended ? html`<div class="note warn">Runner ended: ${ended}</div>` : ""}`;
}

interface Access {
	/** The App may re-run and cancel. */
	readonly canWrite: boolean;
	/** Why GitHub's details are missing. */
	readonly error: string | null;
}

const post = (action: string, label: string, fields: RawHtml | "" = "") =>
	html`<form method="post" action="${action}">${fields}<button>${label}</button></form>`;

function jobPanel(run: RunRecord, job: ShownJob, access: Access, now: number): RawHtml {
	const reason = job.ours && waitingReason(job.ours);
	const onGitHub = jobUrl(run.repoFullName, run.runId, job.id);
	const done = !["running", "waiting", "stuck"].includes(job.state);
	const log = `/runs/${run.runId}/jobs/${job.id}/log`;
	const canRetryLaunch = job.ours && (job.state === "waiting" || job.state === "stuck") && job.ours.runner.error !== null;
	return html`<div class="list">
<div class="panel-head">${stateIcon(job.state)}<div class="grow"><h2>${job.name}</h2>
<div class="muted">${STATE_LABELS[job.state]}${job.startedAt !== null ? html` · ${length(job.startedAt, job.completedAt)}` : ""}</div>
${jobFacts(job, now)}
${reason && !done ? html`<div class="note warn">${reason}</div>` : ""}</div>
<div class="actions">
${canRetryLaunch ? post(`/runners/${encodeURIComponent(job.ours!.runner.runnerName)}/retry`, "Try again now") : ""}
${done && access.canWrite && run.status === "completed" ? post(`/runs/${run.runId}/jobs/${job.id}/rerun`, "Re-run job") : ""}
<a class="btn" href="${onGitHub}">${done ? "GitHub" : "Live output on GitHub"}</a></div></div>
${
	done && job.steps.length > 0 && job.startedAt !== null
		? html`<div data-log="${log}">${stepList(job.steps)}<div class="step"><div class="line muted log-status">Loading the log…</div></div></div>`
		: stepList(job.steps)
}</div>`;
}

/** The job to open first: one that needs attention, or else the first. */
function pickJob(jobs: readonly ShownJob[], wanted: number): ShownJob | undefined {
	const first = (...states: JobState[]) => jobs.find((job) => states.includes(job.state));
	return jobs.find((job) => job.id === wanted) ?? first("failed", "stuck") ?? first("running") ?? jobs[0];
}

const NOTICES: Record<string, string> = {
	rerun: "Re-run requested. New jobs appear here as GitHub queues them.",
	cancel: "Cancel requested. Jobs stop within a few seconds.",
	started: "Runner started. GitHub gives it the job in a few seconds.",
	"still-waiting": "Still no runner free. It will be tried again automatically.",
	"not-queued": "GitHub no longer has this job queued, so no runner was started.",
	"not-needed": "This job already has a runner.",
};

export async function runPage(request: Request, env: AppEnv, runId: number, now = Date.now()): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const ledger = ledgerStub(env);
	const [run, records] = await Promise.all([ledger.getRun(runId), ledger.listForRuns([runId])]);
	if (!run) return notFound();

	const ours = currentJobs(buildJobs(records), runId);
	let fromGitHub: WorkflowJob[] | null = null;
	let access: Access = { canWrite: false, error: null };
	try {
		const github = await githubFor(env, run.appId);
		const [jobs, canWrite] = await Promise.all([
			github.listRunJobs(run, runId),
			github.canWriteActions(run.installationId),
		]);
		if (jobs.length > 0) fromGitHub = jobs;
		access = { canWrite, error: null };
	} catch (error) {
		console.error(`listing the jobs of run ${runId} failed`, error instanceof Error ? error.message : error);
		const forbidden = error instanceof GitHubApiError && error.status === 403;
		access = {
			canWrite: false,
			error: forbidden
				? "GitHub did not allow this App to read the run. It needs the Actions: read permission."
				: "GitHub could not be reached, so steps and logs are missing.",
		};
	}
	const jobs = mergeJobs(fromGitHub, ours);
	const selected = pickJob(jobs, Number(params.get("job")));
	const complete = run.status === "completed";
	const state = runState(run, ours);
	const notice = NOTICES[params.get("notice") ?? ""];
	const anyFailed = jobs.some((job) => job.state === "failed");

	return appPage(
		runTitle(run),
		"runs",
		html`${live(
			"head",
			html`<div class="head"><div><a class="muted" href="/?repo=${encodeURIComponent(run.repoFullName)}">${run.repoFullName}</a>
<h1>${stateIcon(state)} ${runTitle(run)}</h1>${runMeta(run, { repo: false })}
<div class="muted note">${complete ? formatDuration(((run.completedAt ?? run.startedAt) - run.startedAt) / 1000) : time(run.startedAt, "elapsed")} · started ${time(run.startedAt, "ago")}</div></div>
<div class="actions">
${access.canWrite && complete && anyFailed ? post(`/runs/${runId}/rerun`, "Re-run failed jobs", html`<input type="hidden" name="which" value="failed">`) : ""}
${access.canWrite && complete ? post(`/runs/${runId}/rerun`, "Re-run all jobs", html`<input type="hidden" name="which" value="all">`) : ""}
${access.canWrite && !complete ? post(`/runs/${runId}/cancel`, "Cancel run") : ""}
<a class="btn" href="${runUrl(run.repoFullName, runId)}">${access.canWrite ? "GitHub" : complete ? "Re-run on GitHub" : "Cancel on GitHub"}</a>
</div></div>
${access.canWrite || access.error ? "" : html`<p class="muted note"><a href="/setup">Turn on re-running and cancelling from here</a></p>`}`,
		)}
${notice ? html`<div class="card notice" role="status">${notice}</div>` : ""}
${access.error ? html`<div class="card problem">${access.error}</div>` : ""}
<div class="run">${live(
			"jobs",
			html`<nav class="jobs" aria-label="Jobs">${jobs.map(
				(job) => html`<a href="/runs/${runId}?job=${job.id}"${job === selected ? raw(' aria-current="true"') : ""}>${stateIcon(job.state)}<span class="name">${job.name}</span><span class="muted">${length(job.startedAt, job.completedAt)}</span></a>`,
			)}</nav>`,
		)}
${live("job", selected ? jobPanel(run, selected, access, now) : html`<div class="card muted">No jobs yet.</div>`)}</div>`,
		{ refresh: !complete },
	);
}

export function notFound(): Response {
	return appPage(
		"Not found",
		"runs",
		html`<h1>Not found</h1><p>There is no such run here. History is kept for 30 days.</p><p><a href="/">All runs</a></p>`,
		{ status: 404 },
	);
}

/** The steps of a finished job with their logs, for the run page to drop in, or the log as GitHub has it. */
export async function jobLog(request: Request, env: AppEnv, runId: number, jobId: number): Promise<Response> {
	const run = await ledgerStub(env).getRun(runId);
	if (!run) return new Response("not found", { status: 404 });
	const github = await githubFor(env, run.appId);
	const [job, log] = await Promise.all([github.getJob(run, jobId), github.getJobLog(run, jobId)]);
	// Only jobs of runs listed here, so this cannot read others through the App.
	if (job?.run_id !== runId) return new Response("not found", { status: 404 });

	if (new URL(request.url).searchParams.has("raw")) {
		return new Response(log?.body ?? "GitHub has no log for this job.\n", {
			headers: {
				"Content-Type": "text/plain; charset=utf-8",
				"Cache-Control": "no-store",
				"X-Content-Type-Options": "nosniff",
				"Content-Security-Policy": "default-src 'none'",
			},
		});
	}
	const steps = job.steps ?? [];
	const note = (text: RawHtml | string) => html`<div class="step"><div class="line muted log-status">${text}</div></div>`;
	let body: RawHtml;
	if (log?.body) {
		const { text, truncated } = await readTail(log.body);
		const rawLink = html`<a href="/runs/${runId}/jobs/${jobId}/log?raw=1">Raw log</a>`;
		body = html`${stepList(steps, splitLog(text, steps))}${note(truncated ? html`This log is long, so only the end is shown. ${rawLink}` : rawLink)}`;
	} else {
		body = html`${stepList(steps)}${note("GitHub has no log for this job. It may have been deleted, or the job never started.")}`;
	}
	return new Response(body.value, { headers: PAGE_HEADERS });
}
