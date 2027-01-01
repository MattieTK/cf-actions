import type { WorkflowStep } from "./github/types";
import { type RawHtml, escapeHtml, raw } from "./html";

/** Logs can be huge and the end is where failures are, so only this much of the end is kept. */
export const MAX_LOG_BYTES = 4 * 1024 * 1024;
const MAX_LINES_PER_STEP = 2000;

/** Reads a body, keeping about the last `maxBytes`. */
export async function readTail(
	body: ReadableStream<Uint8Array>,
	maxBytes = MAX_LOG_BYTES,
): Promise<{ text: string; truncated: boolean }> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	let truncated = false;
	for await (const chunk of body) {
		chunks.push(chunk);
		size += chunk.byteLength;
		while (chunks.length > 1 && size - chunks[0]!.byteLength >= maxBytes) {
			size -= chunks.shift()!.byteLength;
			truncated = true;
		}
	}
	const decoder = new TextDecoder();
	let text = chunks.map((chunk) => decoder.decode(chunk, { stream: true })).join("") + decoder.decode();
	// The first line is probably cut in half.
	if (truncated) text = text.slice(text.indexOf("\n") + 1);
	return { text, truncated };
}

interface LogLine {
	/** Milliseconds, or null for a line that continues the one before. */
	readonly at: number | null;
	readonly text: string;
}

function parseLine(line: string): LogLine {
	const match = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z ?/.exec(line);
	return match ? { at: Date.parse(`${match[1]}Z`), text: line.slice(match[0].length) } : { at: null, text: line };
}

// What a runner prints first in a new step.
const STEP_MARKER = /^(?:##\[group\]Run |Post job cleanup\.)/;
const LAST_STEP_MARKER = /^Cleaning up orphan processes/;

/**
 * Splits a job's log into its steps. GitHub returns one file without step boundaries, but each line
 * has a time and each step a start (in whole seconds), so a step begins at the first line that looks
 * like one from its starting second on, or failing that at the first line after that second.
 */
export function splitLog(text: string, steps: readonly WorkflowStep[]): Map<number, string[]> {
	const ran = steps
		.filter((step) => step.started_at && step.conclusion !== "skipped")
		.map((step) => ({ number: step.number, start: Date.parse(step.started_at!) }))
		.toSorted((a, b) => a.number - b.number);
	const sections = new Map<number, string[]>(ran.map((step) => [step.number, []]));
	if (ran.length === 0) return sections;
	let current = 0;
	const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
	if (lines.at(-1) === "") lines.pop();
	for (const line of lines) {
		const { at, text: content } = parseLine(line);
		if (at !== null) {
			if (ran[current + 1] && at >= ran[current + 1]!.start && STEP_MARKER.test(content)) current++;
			while (ran[current + 1] && at > ran[current + 1]!.start) current++;
			if (at >= ran.at(-1)!.start && LAST_STEP_MARKER.test(content)) current = ran.length - 1;
		}
		sections.get(ran[current]!.number)!.push(content);
	}
	return sections;
}

interface Style {
	color: string;
	bold: boolean;
	dim: boolean;
}

const COLORS = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];

function applySgr(style: Style, codes: readonly number[]): void {
	for (let i = 0; i < codes.length; i++) {
		const code = codes[i]!;
		if (code === 0) Object.assign(style, { color: "", bold: false, dim: false });
		else if (code === 1) style.bold = true;
		else if (code === 2) style.dim = true;
		else if (code === 22) Object.assign(style, { bold: false, dim: false });
		else if (code >= 30 && code <= 37) style.color = COLORS[code - 30]!;
		else if (code >= 90 && code <= 97) style.color = COLORS[code - 90]!;
		else if (code === 39) style.color = "";
		// 256-colour and true-colour arguments would otherwise be read as codes of their own.
		else if (code === 38 || code === 48) i += codes[i + 1] === 5 ? 2 : codes[i + 1] === 2 ? 4 : 0;
	}
}

/** Converts terminal colours to spans, escapes everything else and drops other control sequences. */
function renderAnsi(line: string, style: Style): string {
	let out = "";
	let last = 0;
	const emit = (text: string) => {
		if (!text) return;
		const classes = [style.color && `t-${style.color}`, style.bold && "t-bold", style.dim && "t-dim"].filter(Boolean);
		const escaped = escapeHtml(text);
		out += classes.length > 0 ? `<span class="${classes.join(" ")}">${escaped}</span>` : escaped;
	};
	for (const match of line.matchAll(/\x1b\[([0-9;:?]*)([A-Za-z])|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|[\x00-\x08\x0b-\x1f\x7f]/g)) {
		emit(line.slice(last, match.index));
		last = match.index + match[0].length;
		if (match[2] === "m") applySgr(style, (match[1] || "0").split(/[;:]/).map(Number));
	}
	emit(line.slice(last));
	return out;
}

const COMMANDS: Record<string, string> = {
	error: "l-error",
	warning: "l-warning",
	notice: "l-notice",
	debug: "t-dim",
	group: "l-group",
	section: "l-group",
	command: "l-command",
};

/** Renders one step's lines, the last `MAX_LINES_PER_STEP` of them. */
export function renderLog(lines: readonly string[]): { html: RawHtml; hidden: number } {
	const shown = lines.slice(-MAX_LINES_PER_STEP);
	const style: Style = { color: "", bold: false, dim: false };
	const out: string[] = [];
	for (const line of shown) {
		if (line.startsWith("##[endgroup]")) continue;
		const command = /^(?:##)?\[(error|warning|notice|debug|group|section|command)\]/.exec(line);
		const body = renderAnsi(command ? line.slice(command[0].length) : line, style);
		out.push(command ? `<span class="${COMMANDS[command[1]!]}">${body}</span>` : body);
	}
	return { html: raw(out.join("\n")), hidden: lines.length - shown.length };
}
