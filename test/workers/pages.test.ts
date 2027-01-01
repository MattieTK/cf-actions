import { beforeEach, describe, expect, it } from "vitest";
import type { LaunchRequest } from "../../src/launch";
import { dashboard } from "./fixture";

const MINUTE = 60_000;
const API = "/repos/acme/app/actions";
const iso = (at: number) => new Date(at).toISOString().replace(/\.\d+Z$/, "Z");

describe("dashboard", () => {
	let site: Awaited<ReturnType<typeof dashboard>>;
	let now: number;

	const launch = (jobId: number): LaunchRequest => ({
		runnerName: `cf-2cpu-${jobId}`,
		size: "cf-2cpu",
		jobId,
		appId: site.appId,
		installationId: 2,
		owner: "acme",
		ownerType: "Organization",
		repo: "app",
		repoFullName: "acme/app",
	});
	const RUN = { runId: 50, runAttempt: 1, workflowName: "CI", repoFullName: "acme/app" };
	const addRun = async (overrides = {}) => {
		await site.ledger.recordRun(
			{ runId: 50, appId: site.appId, installationId: 2, owner: "acme", repo: "app", repoFullName: "acme/app", attempt: 1, workflowName: "CI", branch: "main", sha: "abcdef123" },
			now,
		);
		await site.ledger.saveRunDetails(
			50,
			{ attempt: 1, title: "Fix <b>parser</b>", workflowName: "CI", event: "pull_request", branch: "fix", sha: "abcdef123", pullRequest: 12, status: "completed", conclusion: "failure", createdAt: now, startedAt: now, completedAt: now + 90_000, ...overrides },
			now,
		);
	};
	const finishJob = async (jobId: number, name: string, conclusion: string) => {
		await site.ledger.recordQueued(launch(jobId), name, now, RUN);
		await site.ledger.markRunning(`cf-2cpu-${jobId}`, jobId, now + 1000);
		await site.ledger.recordAssigned(`cf-2cpu-${jobId}`, jobId, name, now + 8000, RUN);
		await site.ledger.recordCompleted({ runnerName: `cf-2cpu-${jobId}`, jobId, jobName: name, conclusion, startedAt: now + 8000, completedAt: now + 68_000, run: RUN });
		await site.ledger.markStopped(`cf-2cpu-${jobId}`, { stoppedAt: now + 70_000, exitCode: 0, reason: "exit" });
	};
	const apiJob = (id: number, overrides = {}) => ({
		id,
		run_id: 50,
		name: `job ${id}`,
		labels: ["cf-2cpu"],
		status: "completed",
		conclusion: "failure",
		started_at: iso(now + 8000),
		completed_at: iso(now + 68_000),
		runner_name: `cf-2cpu-${id}`,
		steps: [
			{ number: 1, name: "Set up job", status: "completed", conclusion: "success", started_at: iso(now + 8000), completed_at: iso(now + 8000) },
			{ number: 2, name: "pnpm test", status: "completed", conclusion: "failure", started_at: iso(now + 9000), completed_at: iso(now + 68_000) },
		],
		...overrides,
	});
	const text = async (path: string, init?: Parameters<typeof site.request>[1]) => (await site.request(path, init)).text();

	beforeEach(async () => {
		site = await dashboard();
		now = Date.now() - 10 * MINUTE;
	});

	it("keeps every page behind Access, and refuses cross-site posts", async () => {
		await site.addApp();
		await addRun();
		for (const path of ["/", "/analytics", "/runners", "/settings", "/setup", "/runs/50", "/runs/50/jobs/1/log"]) {
			expect((await site.request(path, { access: false })).status, path).toBe(403);
		}
		for (const path of ["/runs/50/rerun", "/runs/50/cancel", "/runs/50/jobs/1/rerun", "/runners/cf-2cpu-1/retry", "/settings"]) {
			expect((await site.request(path, { method: "POST", access: false })).status, path).toBe(403);
			const crossSite = { method: "POST", headers: { "Sec-Fetch-Site": "cross-site" } };
			expect((await site.request(path, crossSite)).status, path).toBe(403);
		}
		expect(site.calls).toEqual([]);
		for (const path of ["/runs/", "/runs/abc", "/runs/50/rerun", "/nope"]) expect((await site.request(path)).status, path).toBe(404);
	});

	it("leads a new install to its first job", async () => {
		expect(await text("/")).toContain("Connect GitHub");
		await site.addApp();
		const page = await text("/");
		expect(page).not.toContain("Connect GitHub");
		expect(page).toContain("Run your first job");
	});

	it("lists runs the way GitHub names them, escaped", async () => {
		await site.addApp();
		await addRun();
		await finishJob(1, "lint", "success");
		await finishJob(2, "test", "failure");
		const page = await text("/");
		expect(page).toContain("Fix &lt;b&gt;parser&lt;/b&gt;");
		expect(page).toContain("1 of 2 jobs failed");
		expect(page).toContain("https://github.com/acme/app/pull/12");
		expect(page).toContain("Pull request");
		expect(await text("/?result=passed")).toContain("No finished runs match");
		expect(await text("/?repo=acme%2Fother")).not.toContain("1 of 2 jobs failed");
	});

	it("says why a job is waiting and when it is tried next", async () => {
		await site.addApp();
		await addRun({ status: "queued", conclusion: null, completedAt: null });
		await site.ledger.recordQueued(launch(1), "test", now, RUN);
		await site.ledger.markLaunchAttempt("cf-2cpu-1", Date.now());
		await site.ledger.markLaunchFailed("cf-2cpu-1", "all 10 cf-2cpu runners are busy", false);
		const page = await text("/");
		expect(page).toContain("1 job is waiting. All 10 cf-2cpu runners are busy. Next try ");
		expect(page).toContain("0 of 1 job done");
	});

	it("explains jobs that were refused or could not start", async () => {
		await site.addApp();
		await addRun({ status: "queued", conclusion: null });
		await site.ledger.recordRefusal({ jobId: 9, repoFullName: "acme/open", jobName: "docs", runId: 60, reason: "public repository (set ALLOW_PUBLIC_REPOS to allow)" }, now);
		await site.ledger.recordQueued(launch(1), "test", now, RUN);
		await site.ledger.markLaunchFailed("cf-2cpu-1", "no capacity", true);
		const page = await text("/");
		expect(page).toContain("A job in acme/open cannot run here: public repository");
		expect(page).toContain("still queued on GitHub");
		expect(page).toContain("no capacity");
	});

	it("shows a run's jobs, including ones on other runners, and opens the failed one", async () => {
		await site.addApp();
		await addRun();
		await finishJob(1, "job 1", "success");
		await finishJob(2, "job 2", "failure");
		site.github.set(`GET ${API}/runs/50/jobs`, () =>
			Response.json({ jobs: [apiJob(1, { conclusion: "success" }), apiJob(2), apiJob(3, { conclusion: "success", labels: ["ubuntu-latest"] })] }),
		);
		const page = await text("/runs/50");
		expect(page).toContain('href="/runs/50?job=2" aria-current="true"');
		expect(page).toContain('data-log="/runs/50/jobs/2/log"');
		expect(page).toContain("Waited 8s for a runner");
		expect(page).toContain("pnpm test");
		expect(page).toContain("Re-run on GitHub");
		expect(page).not.toContain("Re-run all jobs");
		expect(await text("/runs/50?job=3")).toContain("does not use these runners");
		expect((await site.request("/runs/51")).status).toBe(404);
	});

	it("still shows what it knows when GitHub cannot be read", async () => {
		await site.addApp();
		await addRun();
		await finishJob(2, "test", "failure");
		site.github.set(`GET ${API}/runs/50/jobs`, () => Response.json({ message: "Resource not accessible by integration" }, { status: 403 }));
		const page = await text("/runs/50");
		expect(page).toContain("It needs the Actions: read permission");
		expect(page).toContain("?job=2");
	});

	it("serves a job's log by step, and only for jobs of that run", async () => {
		await site.addApp();
		await addRun();
		const log = `${iso(now + 8000)} setup\n${iso(now + 9000)} ##[group]Run pnpm test\n${iso(now + 67_000)} <i>boom</i>\n`;
		site.github.set(`GET ${API}/jobs/2`, () => Response.json(apiJob(2)));
		site.github.set(`GET ${API}/jobs/2/logs`, () => new Response(log));
		const fragment = await text("/runs/50/jobs/2/log");
		expect(fragment).toMatch(/<details class="step" open>.*pnpm test/s);
		expect(fragment).toContain("&lt;i&gt;boom&lt;/i&gt;");
		const plain = await site.request("/runs/50/jobs/2/log?raw=1");
		expect(plain.headers.get("Content-Type")).toBe("text/plain; charset=utf-8");
		expect(await plain.text()).toBe(log);

		site.github.set(`GET ${API}/jobs/4`, () => Response.json(apiJob(4, { run_id: 999 })));
		site.github.set(`GET ${API}/jobs/4/logs`, () => new Response("other run"));
		expect((await site.request("/runs/50/jobs/4/log")).status).toBe(404);
		expect((await site.request("/runs/51/jobs/2/log")).status).toBe(404);
	});

	it("re-runs and cancels when the App may", async () => {
		site = await dashboard({ actions: "write" });
		await site.addApp();
		await addRun();
		site.github.set(`GET ${API}/runs/50/jobs`, () => Response.json({ jobs: [apiJob(2)] }));
		site.github.set(`GET ${API}/jobs/2`, () => Response.json(apiJob(2)));
		for (const path of ["/runs/50/rerun", "/runs/50/rerun-failed-jobs", "/jobs/2/rerun"]) {
			site.github.set(`POST ${API}${path}`, () => new Response(null, { status: 201 }));
		}
		const page = await text("/runs/50");
		for (const label of ["Re-run failed jobs", "Re-run all jobs", "Re-run job"]) expect(page).toContain(label);

		const post = (path: string, body?: FormData) => site.request(path, { method: "POST", redirect: "manual", ...(body ? { body } : {}) });
		const form = (which: string) => {
			const data = new FormData();
			data.set("which", which);
			return data;
		};
		const response = await post("/runs/50/rerun", form("failed"));
		expect([response.status, response.headers.get("Location")]).toEqual([303, "/runs/50?notice=rerun"]);
		await post("/runs/50/rerun", form("all"));
		await post("/runs/50/jobs/2/rerun");
		expect(site.calls.filter((call) => call.startsWith("POST"))).toEqual([
			`POST ${API}/runs/50/rerun-failed-jobs`,
			`POST ${API}/runs/50/rerun`,
			`POST ${API}/jobs/2/rerun`,
		]);

		site.github.set(`POST ${API}/runs/50/cancel`, () => Response.json({ message: "Cannot cancel a completed run" }, { status: 409 }));
		const refused = await post("/runs/50/cancel");
		expect(refused.status).toBe(502);
		expect(await refused.text()).toContain("Cannot cancel a completed run");
	});

	it("tries a given-up launch again only while GitHub has the job queued", async () => {
		await site.addApp();
		await addRun({ status: "queued", conclusion: null });
		for (const id of [1, 2]) {
			await site.ledger.recordQueued(launch(id), "test", now, RUN);
			await site.ledger.markLaunchFailed(`cf-2cpu-${id}`, "no capacity", true);
		}
		site.github.set(`GET ${API}/jobs/1`, () => Response.json(apiJob(1, { status: "queued", conclusion: null })));
		site.github.set(`GET ${API}/jobs/2`, () => Response.json(apiJob(2)));
		const retry = async (id: number) =>
			(await site.request(`/runners/cf-2cpu-${id}/retry`, { method: "POST", redirect: "manual" })).headers.get("Location");
		expect(await retry(1)).toBe("/runs/50?job=1&notice=started");
		expect(await retry(2)).toBe("/runs/50?job=2&notice=not-queued");
		expect(site.launches).toEqual(["job-1"]);
		expect((await site.ledger.get("cf-2cpu-2"))!.status).toBe("cancelled");
		expect(await retry(2)).toBe("/runs/50?job=2&notice=not-needed");
	});

	it("changes limits from the dashboard, and only to sensible values", async () => {
		await site.addApp();
		const save = (values: Record<string, string>) => {
			const body = new FormData();
			for (const [name, value] of Object.entries(values)) body.set(name, value);
			return site.request("/settings", { method: "POST", redirect: "manual", body });
		};
		const good = { MAX_RUNNERS_PER_SIZE: "25", IDLE_TIMEOUT_MINUTES: "10", MAX_JOB_MINUTES: "", RUNNER_GROUP_ID: "1" };
		expect((await save(good)).headers.get("Location")).toBe("/settings?saved=1");
		// Defaults and empty fields are left to the configuration.
		expect(await site.ledger.getSettings()).toEqual({ MAX_RUNNERS_PER_SIZE: 25 });
		expect(await text("/settings")).toContain('name="MAX_RUNNERS_PER_SIZE" value="25"');
		expect(await text("/runners")).toContain("0 of 25");

		for (const bad of ["0", "-1", "2.5", "1e2", "1001", "many"]) {
			const response = await save({ ...good, MAX_RUNNERS_PER_SIZE: bad });
			expect(response.status, bad).toBe(400);
			expect(await response.text()).toContain("Enter a whole number from 1 to 1000.");
		}
		expect(await site.ledger.getSettings()).toEqual({ MAX_RUNNERS_PER_SIZE: 25 });
		await save({});
		expect(await site.ledger.getSettings()).toEqual({});
	});

	it("says what is left to do before runs can be re-run from here", async () => {
		await site.addApp();
		const permissions = (app: string, installed: string) => {
			site.github.set("GET /app", () => Response.json({ permissions: { actions: app } }));
			site.github.set("GET /app/installations", () =>
				Response.json([{ account: { login: "acme" }, html_url: "https://github.com/organizations/acme/settings/installations/2", permissions: { actions: installed } }]),
			);
		};
		permissions("read", "read");
		expect(await text("/setup")).toContain("https://github.com/organizations/acme/settings/apps/cf-actions-x/permissions");
		permissions("write", "read");
		expect(await text("/setup")).toContain("Accept the new permission on GitHub for");
		permissions("write", "write");
		expect(await text("/setup")).toContain('<span class="ok">On</span>');
	});

	it("adds up time and cost, and narrows to one job", async () => {
		await site.addApp();
		await addRun();
		await finishJob(1, "lint", "success");
		await finishJob(2, "test", "failure");
		const page = await text("/analytics?period=7d");
		expect(page).toContain("Median job time");
		expect(page).toContain("50%");
		expect(page).toContain("workflow=CI&amp;job=lint");
		const one = await text("/analytics?period=7d&repo=acme%2Fapp&workflow=CI&job=lint");
		expect(one).toContain("100%");
		expect(one).not.toContain("job=test");
		expect(await text("/analytics?size=cf-4cpu")).toContain("No jobs in this period match these filters");
		expect(await text("/runners")).toContain("0 of 10");
	});
});
