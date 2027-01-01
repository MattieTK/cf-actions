import { describe, expect, it } from "vitest";
import { requireAccess } from "../src/auth";
import { escapeHtml, html, raw } from "../src/html";
import { permissionsUrl, buildAppManifest, isValidAppName, isValidLogin, manifestFormAction } from "../src/manifest";

describe("buildAppManifest", () => {
	const origin = "https://cf-actions.example.workers.dev";

	it("asks organisations only for the self-hosted runners permission", () => {
		const manifest = buildAppManifest(origin, { kind: "org", org: "acme" }, "cf-actions-acme");
		expect(manifest.default_permissions).toEqual({
			organization_self_hosted_runners: "write",
			actions: "read",
			metadata: "read",
		});
		expect(manifest).toMatchObject({
			public: false,
			default_events: ["workflow_job"],
			hook_attributes: { url: `${origin}/webhook`, active: true },
			redirect_url: `${origin}/setup/callback`,
		});
	});

	it("asks personal accounts for repository administration", () => {
		const manifest = buildAppManifest(origin, { kind: "user" }, "cf-actions-me");
		expect(manifest.default_permissions).toEqual({ administration: "write", actions: "read", metadata: "read" });
	});

	it("asks to manage runs only when told to", () => {
		const manifest = buildAppManifest(origin, { kind: "org", org: "acme" }, "x", { manageRuns: true });
		expect(manifest.default_permissions).toMatchObject({ actions: "write" });
	});

	it("links to the App's permissions, which live in another place for organisations", () => {
		expect(permissionsUrl({ slug: "x", ownerLogin: "me", ownerType: "User" })).toBe("https://github.com/settings/apps/x/permissions");
		expect(permissionsUrl({ slug: "x", ownerLogin: "acme", ownerType: "Organization" })).toBe(
			"https://github.com/organizations/acme/settings/apps/x/permissions",
		);
	});

	it("targets the right GitHub page", () => {
		expect(manifestFormAction({ kind: "user" }, "s1")).toBe("https://github.com/settings/apps/new?state=s1");
		expect(manifestFormAction({ kind: "org", org: "acme" }, "s/2")).toBe(
			"https://github.com/organizations/acme/settings/apps/new?state=s%2F2",
		);
	});

	it("validates logins and App names", () => {
		expect(isValidLogin("acme-corp")).toBe(true);
		expect(isValidLogin("-acme")).toBe(false);
		expect(isValidLogin("a--b")).toBe(false);
		expect(isValidLogin("acme/../x")).toBe(false);
		expect(isValidAppName("cf-actions 1")).toBe(true);
		expect(isValidAppName("x".repeat(35))).toBe(false);
		expect(isValidAppName("<script>")).toBe(false);
	});
});

describe("requireAccess", () => {
	const access = { aud: "app", getIdentity: async () => undefined } as CloudflareAccessContext;

	it("lets in visitors Access has signed in", () => {
		expect(requireAccess(new Request("https://ci.example.workers.dev/"), access)).toBeNull();
	});

	it("stays closed without Access and says how to turn it on", async () => {
		const response = requireAccess(new Request("https://ci.example.workers.dev/setup"), undefined);
		expect(response?.status).toBe(403);
		expect(await response?.text()).toContain("ci.example.workers.dev/webhook");
	});

	it("does not trust an Access header the visitor sent", () => {
		const request = new Request("https://ci.example.workers.dev/", { headers: { "Cf-Access-Jwt-Assertion": "x" } });
		expect(requireAccess(request, undefined)?.status).toBe(403);
	});

	it("is open under cf dev", () => {
		expect(requireAccess(new Request("http://localhost:8787/"), undefined)).toBeNull();
	});
});

describe("html", () => {
	it("escapes interpolated values but not raw fragments", () => {
		const name = `<img src=x onerror="alert(1)">`;
		expect(html`<p>${name}</p>${raw("<br>")}`.value).toBe(`<p>${escapeHtml(name)}</p><br>`);
		expect(escapeHtml(name)).not.toContain("<");
	});

	it("joins arrays of fragments", () => {
		expect(html`<ul>${["a", "<b>"].map((item) => html`<li>${item}</li>`)}</ul>`.value).toBe(
			"<ul><li>a</li><li>&lt;b&gt;</li></ul>",
		);
	});
});
