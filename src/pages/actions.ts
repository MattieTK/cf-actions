import { GitHubApiError } from "../github/client";
import { html } from "../html";
import { type AppEnv, ledgerStub } from "../launch";
import { retryLaunch } from "../retry";
import { githubFor, refreshRun } from "../runs";
import { appPage } from "./layout";
import { notFound } from "./run";

const seeOther = (location: string) => new Response(null, { status: 303, headers: { Location: location } });

// GitHub accepts a re-run or cancel before the run shows it.
const SETTLE_MS = 1_500;

/** Shows GitHub's own explanation when it turns an action down. */
async function explain(back: string, action: () => Promise<Response>): Promise<Response> {
	try {
		return await action();
	} catch (error) {
		if (!(error instanceof GitHubApiError)) throw error;
		let message = error.body;
		try {
			message = (JSON.parse(error.body) as { message?: string }).message ?? error.body;
		} catch {}
		return appPage(
			"GitHub said no",
			"runs",
			html`<h1>GitHub did not accept that</h1><p>${message.slice(0, 500)}</p><p><a href="${back}">Back</a></p>`,
			{ status: 502 },
		);
	}
}

export type RunAction =
	| { readonly kind: "rerun"; readonly which: "all" | "failed" }
	| { readonly kind: "rerun-job"; readonly jobId: number }
	| { readonly kind: "cancel" };

export async function runAction(env: AppEnv, runId: number, action: RunAction): Promise<Response> {
	const run = await ledgerStub(env).getRun(runId);
	if (!run) return notFound();
	return explain(`/runs/${runId}`, async () => {
		const github = await githubFor(env, run.appId);
		if (action.kind === "rerun") await github.rerunRun(run, runId, action.which);
		else if (action.kind === "cancel") await github.cancelRun(run, runId);
		else {
			const job = await github.getJob(run, action.jobId);
			if (job?.run_id !== runId) return notFound();
			await github.rerunJob(run, action.jobId);
		}
		await refreshRun(env, run, SETTLE_MS);
		return seeOther(`/runs/${runId}?notice=${action.kind === "cancel" ? "cancel" : "rerun"}`);
	});
}

export async function retryAction(env: AppEnv, runnerName: string): Promise<Response> {
	const record = await ledgerStub(env).get(runnerName);
	if (!record) return notFound();
	const back = record.runId === null ? "/runners" : `/runs/${record.runId}?job=${record.jobId}`;
	return explain(back, async () => {
		const outcome = await retryLaunch(env, runnerName);
		return seeOther(record.runId === null ? back : `${back}&notice=${outcome}`);
	});
}
