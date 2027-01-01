import { webhookWarning } from "../auth";
import type { RunFilter, RunRecord } from "../durable/job-ledger";
import { formatDuration } from "../format";
import { type RawHtml, html } from "../html";
import { type Job, buildJobs, currentJobs, runState } from "../jobs";
import { type AppEnv, ledgerStub, registryStub } from "../launch";
import { appPage, live, query, runMeta, runTitle, select, stateIcon, time } from "./layout";
import { PROBLEM_WINDOW_MS, problems } from "./problems";
import { waitingReason } from "./waiting";

const PAGE_SIZE = 25;
const RESULTS = ["passed", "failed", "cancelled"] as const;

function progress(jobs: readonly Job[], finished: boolean): string {
	const count = (...states: string[]) => jobs.filter((job) => states.includes(job.state)).length;
	const total = `${jobs.length} ${jobs.length === 1 ? "job" : "jobs"}`;
	if (jobs.length === 0) return "";
	if (!finished) return `${count("passed", "failed", "cancelled", "unknown")} of ${total} done`;
	const failed = count("failed", "stuck");
	if (failed === 0) return total;
	return jobs.length === 1 ? "1 job failed" : `${failed} of ${total} failed`;
}

function runRow(run: RunRecord, allJobs: readonly Job[], showRepo: boolean): RawHtml {
	const jobs = currentJobs(allJobs, run.runId);
	const finished = run.status === "completed";
	const counts = progress(jobs, finished);
	const length = finished
		? formatDuration(((run.completedAt ?? run.startedAt) - run.startedAt) / 1000)
		: time(run.startedAt, "elapsed");
	// Jobs usually wait for the same thing, so one reason is enough here.
	const waiting = finished ? [] : jobs.filter((job) => job.state === "stuck" || (job.state === "waiting" && job.runner.error !== null));
	return html`<div class="row">${stateIcon(runState(run, jobs))}
<div class="grow"><a class="title" href="/runs/${run.runId}">${runTitle(run)}</a>
${runMeta(run, { repo: showRepo })}
${waiting[0] ? html`<div class="note warn">${waiting.length === 1 ? "1 job is" : `${waiting.length} jobs are`} waiting. ${waitingReason(waiting[0])}</div>` : ""}
</div>
<div class="end">${counts ? html`${counts} · ` : ""}${length}<br><span class="muted">${time(run.startedAt, "ago")}</span></div></div>`;
}

function repoCard(run: RunRecord, jobs: readonly Job[], selected: boolean): RawHtml {
	return html`<a class="repo" href="/${selected ? "" : query({ repo: run.repoFullName })}"${selected ? html` aria-current="true"` : ""}>
<div title="${run.repoFullName}">${stateIcon(runState(run, currentJobs(jobs, run.runId)))} <span class="muted">${run.owner}/</span>${run.repo}</div>
<div class="muted">${run.branch ? `${run.branch} · ` : ""}${time(run.startedAt, "ago")}</div></a>`;
}

const connectGitHub = html`<div class="card"><h2 style="margin-top:0">Connect GitHub</h2>
<p>Create a GitHub App for this Worker and install it on the repositories whose jobs should run here. It takes about a minute.</p>
<p><a class="btn" href="/setup">Set up the GitHub App</a></p></div>`;

const firstJob = html`<div class="card"><h2 style="margin-top:0">Run your first job</h2>
<p>In a repository the App is installed on, change <code>runs-on</code> for one job and push. It shows up here within a few seconds.</p>
<pre>jobs:
  test:
    runs-on: cf-2cpu   # or cf-1cpu, cf-4cpu</pre>
<p class="muted">Nothing happening? Check that the App is installed on that repository, from <a href="/setup">Setup</a>.</p></div>`;

export async function runsPage(request: Request, env: AppEnv, now = Date.now()): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const repo = params.get("repo") || undefined;
	const result = RESULTS.find((id) => id === params.get("result"));
	const pageNumber = Math.min(Math.max(1, Math.trunc(Number(params.get("page"))) || 1), 1000);
	const filter: RunFilter = { ...(repo ? { repo } : {}), ...(result ? { result } : {}) };

	const ledger = ledgerStub(env);
	const [snapshot, apps, repositories, active, finished] = await Promise.all([
		ledger.liveSnapshot(now - PROBLEM_WINDOW_MS),
		registryStub(env).listApps(),
		ledger.listRepositories(),
		ledger.listActiveRuns(repo),
		// One extra shows whether there is another page.
		ledger.listFinishedRuns(filter, PAGE_SIZE + 1, (pageNumber - 1) * PAGE_SIZE),
	]);
	const shown = finished.slice(0, PAGE_SIZE);
	const ids = new Set([...repositories, ...active, ...shown].map((run) => run.runId));
	const jobs = buildJobs(await ledger.listForRuns([...ids]));
	const showRepo = repo === undefined;
	const link = (page: number) => `/${query({ repo, result, page: page > 1 ? page : null })}`;
	const hasHistory = repositories.length > 0;

	return appPage(
		"Runs",
		"runs",
		html`<h1>Runs</h1>
${webhookWarning(request)}
${live("problems", html`${problems(snapshot, apps, now)}`)}
${apps.length === 0 ? connectGitHub : hasHistory ? "" : firstJob}
${
	hasHistory
		? html`${live(
				"repos",
				html`<h2>Repositories</h2><div class="repos">${repositories.map((run) => repoCard(run, jobs, run.repoFullName === repo))}</div>`,
			)}
${live(
	"active",
	html`<h2>In progress</h2><div class="list">${
		active.length > 0 ? active.map((run) => runRow(run, jobs, showRepo)) : html`<div class="empty">Nothing is running${repo ? ` in ${repo}` : ""}.</div>`
	}</div>`,
)}
<h2>Finished</h2>
<form class="filters" method="get" action="/">
${select("repo", "Repository", repo ?? "", [["", "All repositories"], ...repositories.map((run) => [run.repoFullName, run.repoFullName] as const)])}
${select("result", "Result", result ?? "", [["", "Any result"], ["passed", "Passed"], ["failed", "Failed"], ["cancelled", "Cancelled"]])}
<button>Filter</button></form>
${live(
	"finished",
	html`<div class="list">${
		shown.length > 0 ? shown.map((run) => runRow(run, jobs, showRepo)) : html`<div class="empty">No finished runs match.</div>`
	}</div>
<div class="pager"><span>${pageNumber > 1 ? html`<a href="${link(pageNumber - 1)}">Newer</a>` : ""}</span><span>${
		finished.length > PAGE_SIZE ? html`<a href="${link(pageNumber + 1)}">Older</a>` : ""
	}</span></div>`,
)}
<p class="muted">Runs with at least one job for these runners, kept for 30 days. Job counts leave out jobs that run elsewhere.</p>`
		: ""
}`,
		{ refresh: true },
	);
}
