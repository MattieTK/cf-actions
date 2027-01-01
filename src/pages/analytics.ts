import { formatDuration, formatPercent, formatUsd } from "../format";
import { type RawHtml, html } from "../html";
import { type Bucket, type Job, PERIODS, type Period, bucketise, buildJobs, groupJobs, periodStart, statsFor } from "../jobs";
import { type AppEnv, ledgerStub } from "../launch";
import { SIZES } from "../sizes";
import { type Column, columnChart, sparkline } from "./chart";
import { appPage, query, select } from "./layout";

const MAX_ROWS = 20_000;
const MAX_GROUPS = 50;
const DURATION_STEPS = [10, 20, 30, 60, 120, 240, 300, 600, 1200, 1800, 3600, 7200, 14_400, 21_600, 43_200];

const orDash = (seconds: number | null) => (seconds === null ? "–" : formatDuration(seconds));

function bucketLabel(start: number, period: Period): { label: string; at: string } {
	const iso = new Date(start).toISOString();
	const day = new Date(start).toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
	if (period === "24h") return { label: iso.slice(11, 16), at: `${day}, ${iso.slice(11, 16)} UTC` };
	return { label: day, at: `${day} (UTC)` };
}

function tile(label: string, value: string, detail: string): RawHtml {
	return html`<div class="card stat"><span class="muted">${label}</span><b>${value}</b><span class="muted">${detail}</span></div>`;
}

function charts(buckets: readonly Bucket[], period: Period): RawHtml {
	const columns = (
		values: (bucket: Bucket) => (number | null)[],
		extra?: (bucket: Bucket) => (readonly [string, string])[],
	): Column[] =>
		buckets.map((bucket) => ({
			...bucketLabel(bucket.start, period),
			values: values(bucket),
			...(extra ? { extra: extra(bucket) } : {}),
		}));
	return html`<div class="charts">
${columnChart({
	title: "Jobs by result",
	stacked: true,
	integers: true,
	format: (value) => String(value),
	series: [
		{ name: "Passed", color: "passed" },
		{ name: "Cancelled", color: "cancelled" },
		{ name: "Failed", color: "failed" },
	],
	columns: columns(({ stats }) => [stats.passed, stats.cancelled, stats.failed]),
})}
${columnChart({
	title: "Median job time",
	steps: DURATION_STEPS,
	format: formatDuration,
	formatTick: (value) => (value === 0 ? "0" : formatDuration(value).replace(/ 0[sm]$/, "")),
	series: [{ name: "Median", color: "time" }],
	columns: columns(
		({ stats }) => [stats.medianSeconds],
		({ stats }) => [
			["95th percentile", orDash(stats.p95Seconds)],
			["Median wait", orDash(stats.medianWaitSeconds)],
		],
	),
})}
${columnChart({
	title: "Cost",
	format: (value) => formatUsd(value),
	series: [
		{ name: "Cloudflare, at most", color: "cf" },
		{ name: "Same jobs on GitHub", color: "gh" },
	],
	columns: columns(({ stats }) => [stats.cloudflareMaxUsd, stats.githubUsd]),
})}
</div>`;
}

function dataTable(buckets: readonly Bucket[], period: Period): RawHtml {
	return html`<details class="data"><summary>Show chart data as a table</summary><div class="table-wrap"><table>
<thead><tr><th>${period === "24h" ? "Hour" : "Day"}</th><th class="num">Passed</th><th class="num">Failed</th><th class="num">Cancelled</th><th class="num">Median time</th><th class="num">95th percentile</th><th class="num">Median wait</th><th class="num">Cloudflare, at most</th><th class="num">GitHub</th></tr></thead>
<tbody>${buckets.map(
		({ start, stats }) => html`<tr><td>${bucketLabel(start, period).at}</td><td class="num">${stats.passed}</td><td class="num">${stats.failed}</td><td class="num">${stats.cancelled}</td><td class="num">${orDash(stats.medianSeconds)}</td><td class="num">${orDash(stats.p95Seconds)}</td><td class="num">${orDash(stats.medianWaitSeconds)}</td><td class="num">${formatUsd(stats.cloudflareMaxUsd)}</td><td class="num">${formatUsd(stats.githubUsd)}</td></tr>`,
	)}</tbody></table></div></details>`;
}

export async function analyticsPage(request: Request, env: AppEnv, now = Date.now()): Promise<Response> {
	const params = new URL(request.url).searchParams;
	const period = (Object.keys(PERIODS) as Period[]).find((id) => id === params.get("period")) ?? "30d";
	const repo = params.get("repo") ?? "";
	const size = params.get("size") ?? "";
	const workflow = params.get("workflow") ?? "";
	const name = params.get("job") ?? "";

	const start = periodStart(period, now);
	const records = await ledgerStub(env).listSince(start, MAX_ROWS);
	const all = buildJobs(records).filter((job) => job.queuedAt >= start);
	const jobs = all.filter(
		(job: Job) =>
			(!repo || job.repoFullName === repo) &&
			(!size || job.size === size) &&
			(!name || job.name === name) &&
			(!workflow || job.workflowName === workflow),
	);
	const stats = statsFor(jobs, now);
	const buckets = bucketise(jobs, period, now);
	const groups = groupJobs(jobs, now);
	// A filter stays listed when nothing matches it, so that it can be seen and removed.
	const repos = [...new Set([...all.map((job) => job.repoFullName), ...(repo ? [repo] : [])])].toSorted();
	const saved = stats.githubUsd - stats.cloudflareMaxUsd;

	return appPage(
		"Analytics",
		"analytics",
		html`<h1>Analytics</h1>
<form class="filters" method="get" action="/analytics">
${select("period", "Period", period, Object.entries(PERIODS).map(([id, { label }]) => [id, label] as const))}
${select("repo", "Repository", repo, [["", "All repositories"], ...repos.map((id) => [id, id] as const)])}
${select("size", "Size", size, [["", "All sizes"], ...SIZES.map(({ label }) => [label, label] as const)])}
${workflow ? html`<input type="hidden" name="workflow" value="${workflow}">` : ""}
${name ? html`<input type="hidden" name="job" value="${name}"><span>Job: <b>${name}</b> <a href="/analytics${query({ period, repo, size })}">Show all jobs</a></span>` : ""}
<button>Filter</button></form>
${
	jobs.length === 0
		? html`<div class="list"><div class="empty">No jobs in this period${repo || size || name ? " match these filters" : ""}.</div></div>`
		: html`<div class="stats">
${tile("Jobs", stats.jobs.toLocaleString("en"), `${stats.failed} failed, ${stats.cancelled} cancelled`)}
${tile("Passed", stats.passRate === null ? "–" : formatPercent(stats.passRate), "of jobs that finished")}
${tile("Median job time", orDash(stats.medianSeconds), `95% within ${orDash(stats.p95Seconds)}`)}
${tile("Median wait", orDash(stats.medianWaitSeconds), `95% within ${orDash(stats.p95WaitSeconds)}`)}
${tile("Cloudflare, at most", formatUsd(stats.cloudflareMaxUsd), `${Math.round(stats.containerSeconds / 60).toLocaleString("en")} min of containers`)}
${tile("Same jobs on GitHub", formatUsd(stats.githubUsd), saved >= 0 ? `${formatUsd(saved)} more` : `${formatUsd(-saved)} less`)}
</div>
${charts(buckets, period)}
${dataTable(buckets, period)}
<h2>By job</h2>
<div class="table-wrap"><table><thead><tr><th>Job</th><th>Size</th><th class="num">Jobs</th><th class="num">Passed</th><th class="num">Median time</th><th>Trend</th><th class="num">95th percentile</th><th class="num">Median wait</th><th class="num">Cloudflare, at most</th><th class="num">GitHub</th></tr></thead>
<tbody>${groups.slice(0, MAX_GROUPS).map((group) => {
				const trend = bucketise(group.jobs, period, now).map((bucket) => bucket.stats.medianSeconds);
				const link = `/analytics${query({ period, size, repo: group.repoFullName, workflow: group.workflowName, job: group.name })}`;
				return html`<tr><td class="wrap"><a href="${link}">${group.name}</a><div class="muted">${group.repoFullName}${group.workflowName ? ` · ${group.workflowName}` : ""}</div></td>
<td>${group.size}</td><td class="num">${group.stats.jobs}</td><td class="num">${group.stats.passRate === null ? "–" : formatPercent(group.stats.passRate)}</td>
<td class="num">${orDash(group.stats.medianSeconds)}</td><td>${sparkline(trend, `Median time of ${group.name} over the period`)}</td><td class="num">${orDash(group.stats.p95Seconds)}</td><td class="num">${orDash(group.stats.medianWaitSeconds)}</td>
<td class="num">${formatUsd(group.stats.cloudflareMaxUsd)}</td><td class="num">${formatUsd(group.stats.githubUsd)}</td></tr>`;
			})}</tbody></table></div>
${groups.length > MAX_GROUPS ? html`<p class="muted">The ${MAX_GROUPS} jobs that used the most container time, out of ${groups.length}.</p>` : ""}
${records.length === MAX_ROWS ? html`<p class="warn">There were too many jobs to read, so only the latest are counted. Choose a shorter period.</p>` : ""}
<p class="muted">The Cloudflare figure assumes the CPU was busy for the container's whole lifetime, so the real cost is lower. It leaves out free allowances and the small Worker and Durable Object charges. GitHub's figure rounds each job up to a whole minute, as GitHub does.</p>`
}`,
	);
}
