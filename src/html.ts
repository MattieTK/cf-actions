import { STYLES } from "./styles";

/** Minimal server-rendered pages. No client-side framework needed. */

export function escapeHtml(value: unknown): string {
	return String(value ?? "")
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Tagged template that escapes interpolated values unless they are wrapped with `raw()`. */
export class RawHtml {
	constructor(readonly value: string) {}
	toString(): string {
		return this.value;
	}
}

export const raw = (value: string) => new RawHtml(value);

export function html(strings: TemplateStringsArray, ...values: unknown[]): RawHtml {
	let out = strings[0] ?? "";
	values.forEach((value, i) => {
		const rendered = Array.isArray(value)
			? value.map((item) => (item instanceof RawHtml ? item.value : escapeHtml(item))).join("")
			: value instanceof RawHtml
				? value.value
				: escapeHtml(value);
		out += rendered + (strings[i + 1] ?? "");
	});
	return new RawHtml(out);
}

export interface PageOptions {
	readonly status?: number;
	/** Goes above the content, outside its width limit. */
	readonly header?: RawHtml;
	/** Runs after the page has loaded. */
	readonly script?: string;
	/** Ask the page's script to keep the content up to date. */
	readonly refresh?: boolean;
}

export function page(title: string, body: RawHtml, options: PageOptions | number = {}): Response {
	const { status = 200, header, script, refresh } = typeof options === "number" ? { status: options } : options;
	const document = html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style>${raw(STYLES)}</style>
</head>
<body${refresh ? raw(" data-refresh") : ""}>${header ?? ""}<main>${body}</main>${script ? html`<script>${raw(script)}</script>` : ""}</body>
</html>`;
	return new Response(document.value, { status, headers: PAGE_HEADERS });
}

export const PAGE_HEADERS = {
	"Content-Type": "text/html; charset=utf-8",
	"Cache-Control": "no-store",
	"Content-Security-Policy":
		"default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'; form-action https://github.com 'self'; frame-ancestors 'none'; base-uri 'none'",
	"Referrer-Policy": "no-referrer",
	"X-Content-Type-Options": "nosniff",
};
