import { requireAccess } from "./auth";
import { runBackstop } from "./backstop";
import { type AppEnv, withObjects } from "./launch";
import { completeSetup, setupPage, startSetup } from "./setup";
import { statusPage } from "./status";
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

async function route(request: Request, env: AppEnv, ctx: ExecutionContext): Promise<Response> {
	const { pathname } = new URL(request.url);

	if (pathname === "/webhook") return handleWebhook(request, env, ctx);
	if (pathname === "/healthz") return new Response("ok");

	if (pathname === "/" || pathname === "/setup" || pathname === "/setup/callback") {
		const denied = requireAccess(request, ctx.access);
		if (denied) return denied;
		if (pathname === "/") return statusPage(request, env);
		if (pathname === "/setup/callback") return completeSetup(request, env);
		if (request.method === "POST") {
			// Browsers can send the Access cookie with cross-site form posts.
			if (!isSameOrigin(request)) return new Response("cross-site request refused", { status: 403 });
			return startSetup(request, env);
		}
		return setupPage(request, env);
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
