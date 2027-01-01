/**
 * The pages' only script, sent inline. It keeps open pages current, shows times in the reader's own
 * terms, loads logs and adds chart tooltips. Pages work without it.
 *
 * Kept as plain JavaScript in a string: no backticks or dollar-brace inside.
 */
export const BROWSER_SCRIPT = String.raw`
(() => {
const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
const span = (seconds) => {
	const s = Math.max(0, Math.round(seconds)), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
	return h ? h + "h " + m + "m" : m ? m + "m " + (s % 60) + "s" : s + "s";
};
const ago = (seconds) => seconds < 60 ? "just now" : seconds < 3600 ? Math.floor(seconds / 60) + " min ago"
	: seconds < 86400 ? Math.floor(seconds / 3600) + "h ago" : Math.floor(seconds / 86400) + "d ago";

function times() {
	const now = Date.now();
	for (const el of $$("time[data-as]")) {
		const at = Date.parse(el.dateTime), away = (now - at) / 1000;
		const text = el.dataset.as === "ago" ? ago(away) : el.dataset.as === "elapsed" ? span(away)
			: away >= 0 ? "any moment" : "in " + (away > -60 ? "under a minute" : Math.ceil(-away / 60) + " min");
		if (el.textContent !== text) el.textContent = text;
		if (!el.title) el.title = new Date(at).toLocaleString();
	}
}
times();
setInterval(times, 1000);

// Filters apply as soon as they change.
for (const form of $$("form.filters")) {
	form.addEventListener("change", () => form.requestSubmit());
	for (const button of $$("button", form)) button.hidden = true;
}

async function loadLog() {
	const box = document.querySelector("[data-log]:not([data-loaded])");
	if (!box) return;
	box.dataset.loaded = "1";
	try {
		const response = await fetch(box.dataset.log, { redirect: "manual" });
		if (!response.ok) throw new Error();
		box.innerHTML = await response.text();
		// Failures are at the end of the log.
		for (const log of $$("details[open] .log", box)) log.scrollTop = log.scrollHeight;
	} catch { box.querySelector(".log-status").textContent = "The log could not be loaded. Reload to try again."; }
}
loadLog();

// Parts marked data-live are replaced when the server's version of them changes.
const served = new Map($$("[data-live]").map((el) => [el.id, el.dataset.live]));
let failures = 0;
async function refresh() {
	if (document.hidden || !document.body.hasAttribute("data-refresh")) return;
	try {
		const response = await fetch(location.href, { redirect: "manual", cache: "no-store" });
		if (!response.ok) throw new Error();
		const next = new DOMParser().parseFromString(await response.text(), "text/html");
		for (const fresh of $$("[data-live]", next)) {
			const old = document.getElementById(fresh.id);
			if (!old || served.get(fresh.id) === fresh.dataset.live) continue;
			served.set(fresh.id, fresh.dataset.live);
			const focused = old.contains(document.activeElement) && document.activeElement.getAttribute("href");
			old.replaceWith(fresh);
			if (focused) $$("a", fresh).find((a) => a.getAttribute("href") === focused)?.focus();
		}
		if (!next.body.hasAttribute("data-refresh")) document.body.removeAttribute("data-refresh");
		failures = 0;
		times();
		loadLog();
	} catch { failures++; }
	const stale = document.getElementById("stale");
	if (stale) stale.hidden = failures < 2;
}
setInterval(refresh, 10000);
document.addEventListener("visibilitychange", refresh);

// Chart tooltips, by pointer or with the arrow keys.
let tip;
const hide = () => { tip?.remove(); tip = undefined; for (const col of $$(".col.on")) col.classList.remove("on"); };
function show(col) {
	hide();
	col.classList.add("on");
	tip = document.createElement("div");
	tip.id = "tip";
	tip.setAttribute("role", "status");
	const data = JSON.parse(col.dataset.tip);
	const head = tip.appendChild(document.createElement("div"));
	head.className = "muted";
	head.textContent = data.at;
	for (const [name, value, color] of data.rows) {
		const row = tip.appendChild(document.createElement("div"));
		if (color) row.appendChild(document.createElement("i")).style.background = "var(--s-" + color + ")";
		row.appendChild(document.createElement("b")).textContent = value;
		row.appendChild(document.createElement("span")).textContent = name;
	}
	document.body.append(tip);
	const at = col.getBoundingClientRect(), box = tip.getBoundingClientRect();
	tip.style.left = Math.max(8, Math.min(innerWidth - box.width - 8, at.left + at.width / 2 - box.width / 2)) + "px";
	tip.style.top = Math.max(8, at.top - box.height - 8) + "px";
}
for (const chart of $$(".chart")) {
	const cols = $$(".col", chart);
	for (const col of cols) col.addEventListener("pointerenter", () => show(col));
	chart.addEventListener("pointerleave", hide);
	chart.addEventListener("blur", hide);
	chart.addEventListener("keydown", (event) => {
		if (event.key === "Escape") return hide();
		const step = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
		if (!step) return;
		event.preventDefault();
		const current = cols.findIndex((col) => col.classList.contains("on"));
		show(cols[current < 0 ? cols.length - 1 : Math.max(0, Math.min(cols.length - 1, current + step))]);
	});
}
})();
`;
