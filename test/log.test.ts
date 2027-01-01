import { describe, expect, it } from "vitest";
import type { WorkflowStep } from "../src/github/types";
import { readTail, renderLog, splitLog } from "../src/log";

const step = (number: number, started: string, conclusion = "success"): WorkflowStep => ({
	number,
	name: `step ${number}`,
	status: "completed",
	conclusion,
	started_at: `2027-01-01T10:00:${started}Z`,
	completed_at: null,
});
const line = (time: string, text: string) => `2027-01-01T10:00:${time}Z ${text}`;

describe("splitLog", () => {
	it("starts a step at its own first line, even when several start in the same second", () => {
		const log = [
			`\uFEFF${line("01.1", "Current runner version")}`,
			line("02.1", "Prepare all required actions"),
			line("02.2", "##[group]Run actions/checkout@v5"),
			line("02.3", "Syncing repository"),
			line("02.6", "##[group]Run pnpm test"),
			"  a line that continues the one before",
			line("09.0", "42 passed"),
			line("09.1", "Post job cleanup."),
			line("09.2", "Cleaning up orphan processes"),
			"",
		].join("\r\n");
		const steps = [step(1, "01"), step(2, "02"), step(3, "02"), step(4, "05", "skipped"), step(7, "09"), step(8, "09")];
		expect([...splitLog(log, steps)]).toEqual([
			[1, ["Current runner version", "Prepare all required actions"]],
			[2, ["##[group]Run actions/checkout@v5", "Syncing repository"]],
			[3, ["##[group]Run pnpm test", "  a line that continues the one before", "42 passed"]],
			[7, ["Post job cleanup."]],
			[8, ["Cleaning up orphan processes"]],
		]);
	});

	it("falls back to times for steps that do not announce themselves", () => {
		const log = [line("01.0", "setup"), line("04.0", "##[group]Checking docker version"), line("05.2", "20.1")].join("\n");
		expect(splitLog(log, [step(1, "01"), step(2, "03")]).get(2)).toEqual(["##[group]Checking docker version", "20.1"]);
	});

	it("gives the closing line to the last step when a silent one ended in the same second", () => {
		const log = [line("01.0", "setup"), line("02.5", "Cleaning up orphan processes")].join("\n");
		const sections = splitLog(log, [step(1, "01"), step(2, "02"), step(3, "02")]);
		expect([...sections.values()]).toEqual([["setup"], [], ["Cleaning up orphan processes"]]);
	});

	it("copes with a job that has no steps", () => {
		expect(splitLog("x", []).size).toBe(0);
	});
});

describe("renderLog", () => {
	const render = (...lines: string[]) => renderLog(lines).html.value;

	it("escapes everything a job prints", () => {
		expect(render("<script>alert(1)</script>", '\x1b[31m<img src=x onerror="y">\x1b[0m')).toBe(
			'&lt;script&gt;alert(1)&lt;/script&gt;\n<span class="t-red">&lt;img src=x onerror=&quot;y&quot;&gt;</span>',
		);
	});

	it("keeps colours across lines and drops other terminal codes", () => {
		expect(render("\x1b[1;32mok", "still\x1b[0m plain", "\x1b[2K\x1b[1Gdone\r", "\x1b[38;5;196mred?\x1b[m")).toBe(
			'<span class="t-green t-bold">ok</span>\n<span class="t-green t-bold">still</span> plain\ndone\nred?',
		);
	});

	it("marks up GitHub's commands", () => {
		expect(render("##[group]Run x", "[command]/usr/bin/git", "##[endgroup]", "##[error]Exit 1")).toBe(
			'<span class="l-group">Run x</span>\n<span class="l-command">/usr/bin/git</span>\n<span class="l-error">Exit 1</span>',
		);
	});

	it("keeps the end of a very long step and says how much is missing", () => {
		const { html, hidden } = renderLog(Array.from({ length: 2500 }, (_, i) => `line ${i}`));
		expect(hidden).toBe(500);
		expect(html.value.startsWith("line 500\n")).toBe(true);
	});
});

describe("readTail", () => {
	const stream = (...parts: string[]) => new ReadableStream<Uint8Array>({
		start(controller) {
			for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
			controller.close();
		},
	});

	it("returns a short log whole and the end of a long one, from a line start", async () => {
		expect(await readTail(stream("a\n", "b\n"), 100)).toEqual({ text: "a\nb\n", truncated: false });
		expect(await readTail(stream("first\nsec", "ond\nthird\n", "fourth\n"), 10)).toEqual({ text: "third\nfourth\n", truncated: true });
	});
});
