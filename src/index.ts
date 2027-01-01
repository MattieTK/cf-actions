import { requireAccess } from "./auth";
import { runBackstop } from "./backstop";
import { type AppEnv, withObjects } from "./launch";
import { retryAction, runAction } from "./pages/actions";
import { analyticsPage } from "./pages/analytics";
import { jobLog, runPage } from "./pages/run";
import { runnersPage } from "./pages/runners";
import { runsPage } from "./pages/runs";
import { saveSettingsPage, settingsPage } from "./pages/settings";
import { completeSetup, setupPage, startSetup } from "./setup";
import { handleWebhook } from "./webhook";

export { AppRegistry } from "./durable/app-registry";
export { JobLedger } from "./durable/job-ledger";
export { JobRunner } from "./durable/runner";

function isSameOrigin(request: Request): boolean {
	const fetchSite = request.headers.get("Sec-Fetch-Site");
	if (fetchSite) return fetchSite === "same-origin" || fetchSite === "none";
	const origin = request.headers.get("Origin");
	return origin === null || origin === new URL(request.url).origin;
}

const ADMIN_PATH = /^\/(?:$|analytics$|settings$|runners(?:\/|$)|runs\/|setup(?:\/callback)?$)/;

async function adminPage(request: Request, env: AppEnv): Promise<Response | null> {
	const { pathname } = new URL(request.url);
	const run = /^\/runs\/(\d{1,15})(?:\/(rerun|cancel)|\/jobs\/(\d{1,15})\/(rerun|log))?$/.exec(pathname);
	const runId = Number(run?.[1]);
	const jobId = Number(run?.[3]);

	if (request.method === "POST") {
		// Browsers can send the Access cookie with cross-site form posts.
		if (!isSameOrigin(request)) return new Response("cross-site request refused", { status: 403 });
		if (pathname === "/setup") return startSetup(request, env);
		if (pathname === "/settings") return saveSettingsPage(request, env);
		if (run?.[2] === "cancel") return runAction(env, runId, { kind: "cancel" });
		if (run?.[2] === "rerun") {
			const which = (await request.formData()).get("which") === "failed" ? "failed" : "all";
			return runAction(env, runId, { kind: "rerun", which });
		}
		if (run?.[4] === "rerun") return runAction(env, runId, { kind: "rerun-job", jobId });
		const runner = /^\/runners\/([\w-]{1,80})\/retry$/.exec(pathname);
		if (runner) return retryAction(env, runner[1]!);
		return null;
	}

	if (pathname === "/") return runsPage(request, env);
	if (pathname === "/analytics") return analyticsPage(request, env);
	if (pathname === "/runners") return runnersPage(request, env);
	if (pathname === "/settings") return settingsPage(request, env);
	if (pathname === "/setup") return setupPage(request, env);
	if (pathname === "/setup/callback") return completeSetup(request, env);
	if (run && !run[2] && !run[3]) return runPage(request, env, runId);
	if (run?.[4] === "log") return jobLog(request, env, runId, jobId);
	return null;
}

async function route(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
	const { pathname } = new URL(request.url);

	if (pathname === "/webhook") return handleWebhook(request, env, ctx);
	if (pathname === "/healthz") return new Response("ok");

	if (ADMIN_PATH.test(pathname)) {
		const denied = requireAccess(request, ctx.access);
		if (denied) return denied;
		const response = await adminPage(request, env);
		if (response) return response;
	}

	return new Response("not found", { status: 404 });
}

export default {
	async fetch(request, env, ctx): Promise<Response> {
		try {
			return await route(request, withObjects(env, ctx.exports), ctx);
		} catch (error) {
			console.error("request failed", error);
			return new Response("internal error", { status: 500 });
		}
	},

	async scheduled(_controller, env, ctx): Promise<void> {
		ctx.waitUntil(runBackstop(withObjects(env, ctx.exports)));
	},
} satisfies ExportedHandler<Env>;
