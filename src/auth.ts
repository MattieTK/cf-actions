import { html, page } from "./html";

/**
 * Admin pages are protected by Cloudflare Access. `access` is `ctx.access`, which the runtime sets
 * only when Access signed the visitor in, so a Worker without Access in front stays closed.
 * Returns a response to send when the request is not authorised, or null to carry on.
 */
export function requireAccess(request: Request, access: CloudflareAccessContext | undefined): Response | null {
	if (access) return null;
	const { hostname } = new URL(request.url);
	// Access does not exist under `cf dev`. Cloudflare routes by hostname, so a deployed Worker
	// never sees these names.
	if (hostname === "localhost" || hostname === "127.0.0.1") return null;
	return page(
		"Turn on Cloudflare Access",
		html`<h1>Turn on Cloudflare Access</h1>
<p>This cf-actions Worker is deployed. Its pages stay closed until Cloudflare Access decides who can open them.</p>
<h2>With the setup script</h2>
<p>In a copy of the repository, after <code>pnpm install</code>, run this with your Worker's name:</p>
<p><code>pnpm setup-worker --no-deploy --worker &lt;name&gt;</code></p>
<h2>In the Cloudflare dashboard</h2>
<ol>
<li>Open this Worker, then <b>Access</b>, and protect it for <b>All traffic</b>.</li>
${webhookBypassSteps(hostname)}
</ol>
<p>Then reload this page. A change can take a minute to apply.</p>`,
		403,
	);
}

function webhookBypassSteps(hostname: string) {
	return html`<li>In <b>Zero Trust → Access controls → Applications</b>, add a self-hosted application for
<code>${hostname}/webhook</code> with a <b>Bypass</b> policy that includes <b>Everyone</b>. GitHub cannot sign in, and the
Worker checks GitHub's signature on every webhook.</li>`;
}

/**
 * A warning that shows itself when Access also covers /webhook, which would stop every job from
 * starting. The browser asks for /webhook without its Access cookie, as GitHub would: the Worker
 * answers a GET with 405, and Access answers with a redirect to its login page or a refusal.
 */
export function webhookWarning(request: Request) {
	return html`<div class="card" id="webhook-blocked" hidden>
<p><b class="bad">GitHub cannot reach this Worker, so no jobs will start.</b> Cloudflare Access is blocking <code>/webhook</code>. To fix it, do one of these, then reload this page:</p>
<ul>
<li>In a copy of the repository, run <code>pnpm setup-worker --no-deploy --worker &lt;name&gt;</code> with your Worker's name.</li>
${webhookBypassSteps(new URL(request.url).hostname)}
</ul>
</div>
<script>
fetch("/webhook", { credentials: "omit", redirect: "manual", cache: "no-store" })
	.then((response) => { document.getElementById("webhook-blocked").hidden = response.status === 405; })
	.catch(() => {});
</script>`;
}
