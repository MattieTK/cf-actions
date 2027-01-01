import { type RawHtml, html } from "../html";
import { type AppEnv, ledgerStub } from "../launch";
import { NUMERIC_SETTINGS, NUMERIC_SETTING_NAMES, type NumericSetting, type SettingOverrides, configuredValue } from "../settings";
import { appPage } from "./layout";

type Values = Record<NumericSetting, string>;
type Errors = Partial<Record<NumericSetting, string>>;

function render(env: AppEnv, values: Values, options: { errors?: Errors; saved?: boolean } = {}): Response {
	const { errors = {}, saved } = options;
	const failed = Object.keys(errors).length > 0;
	const fields: RawHtml[] = NUMERIC_SETTING_NAMES.map((name) => {
		const { label, help, unit, min, max } = NUMERIC_SETTINGS[name];
		const initial = configuredValue(env, name);
		const error = errors[name];
		return html`<div class="setting"><label for="${name}">${label}</label>
<input type="number" id="${name}" name="${name}" value="${values[name]}" min="${min}" max="${max}" step="1" placeholder="${initial}" aria-describedby="${name}-help"${error ? html` aria-invalid="true"` : ""}> ${unit}
<p class="muted" id="${name}-help">${error ? html`<span class="bad">${error}</span> ` : ""}${help} Default: ${initial}.</p></div>`;
	});
	return appPage(
		"Settings",
		"settings",
		html`<h1>Settings</h1>
<p class="muted">Changes apply within about two minutes, without a deploy, and stay in place when you deploy. Empty a field to go back to its default, which comes from <code>cloudflare.config.ts</code>.</p>
${saved ? html`<div class="card notice" role="status">Saved.</div>` : ""}
${failed ? html`<div class="card problem" role="alert">Nothing was saved. Check the values marked below.</div>` : ""}
<form class="card" method="post" action="/settings">${fields}<button type="submit">Save</button></form>
<p class="muted">Which accounts and repositories may use these runners is set in <code>cloudflare.config.ts</code> with <code>ALLOWED_OWNERS</code> and <code>ALLOW_PUBLIC_REPOS</code>.</p>`,
		{ status: failed ? 400 : 200 },
	);
}

export async function settingsPage(request: Request, env: AppEnv): Promise<Response> {
	const overrides = await ledgerStub(env).getSettings();
	const values = Object.fromEntries(
		NUMERIC_SETTING_NAMES.map((name) => [name, String(overrides[name] ?? configuredValue(env, name))]),
	) as Values;
	return render(env, values, { saved: new URL(request.url).searchParams.has("saved") });
}

export async function saveSettingsPage(request: Request, env: AppEnv): Promise<Response> {
	const form = await request.formData();
	const values = {} as Values;
	const errors: Errors = {};
	const overrides: SettingOverrides = {};
	for (const name of NUMERIC_SETTING_NAMES) {
		const { min, max } = NUMERIC_SETTINGS[name];
		const text = String(form.get(name) ?? "").trim();
		values[name] = text;
		if (text === "") continue;
		const value = Number(text);
		if (!/^\d+$/.test(text) || value < min || value > max) {
			errors[name] = `Enter a whole number from ${min} to ${max}.`;
		} else if (value !== configuredValue(env, name)) {
			// The default itself is not saved, so a later change to the configuration still counts.
			overrides[name] = value;
		}
	}
	if (Object.keys(errors).length > 0) return render(env, values, { errors });
	await ledgerStub(env).saveSettings(overrides);
	return new Response(null, { status: 303, headers: { Location: "/settings?saved=1" } });
}
