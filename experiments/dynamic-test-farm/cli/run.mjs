#!/usr/bin/env node
// Runs test files on the Dynamic Worker test farm:
//   node cli/run.mjs --url https://<farm> --token-file .farm-token --root ../.. "test/*.test.ts"
import { randomUUID } from "node:crypto";
import { globSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { bundleAll } from "./bundle.mjs";
import { dispatch } from "./dispatch.mjs";

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		url: { type: "string", default: process.env.FARM_URL ?? "http://127.0.0.1:8787" },
		token: { type: "string", default: process.env.FARM_TOKEN },
		"token-file": { type: "string" },
		root: { type: "string", default: process.cwd() },
		via: { type: "string", default: "do" },
		transport: { type: "string", default: "batch" },
		shards: { type: "string", default: "0" },
		concurrency: { type: "string", default: "0" },
		// Make describe, it, expect and vi global, like Vitest's `globals: true`.
		globals: { type: "boolean", default: false },
		// Module the automatic JSX runtime is imported from. A relative path is taken from --root.
		"jsx-import-source": { type: "string" },
		exclude: { type: "string", multiple: true, default: [] },
		hint: { type: "string" },
		limit: { type: "string" },
		// Reuse results when the farm still has an isolate that ran an identical bundle.
		reuse: { type: "boolean", default: false },
		json: { type: "string" },
		quiet: { type: "boolean", default: false },
	},
});

const root = resolve(values.root);
const token = values["token-file"] ? readFileSync(values["token-file"], "utf8").trim().replace(/^FARM_TOKEN=/, "") : values.token;
if (!token) {
	console.error("Give the farm's token with --token, --token-file or FARM_TOKEN.");
	process.exit(2);
}
const files = [...new Set(positionals.flatMap((pattern) => globSync(pattern, { cwd: root, exclude: values.exclude })))].sort();
if (files.length === 0) {
	console.error("No test files matched.");
	process.exit(2);
}

const runId = randomUUID();
const startedAt = performance.now();
const jsxImportSource = values["jsx-import-source"];
const { shards, failed: bundleFailures } = await bundleAll(files, root, Number(values.shards), {
	globals: values.globals,
	jsxImportSource: jsxImportSource?.startsWith(".") ? resolve(root, jsxImportSource) : jsxImportSource,
});
// A shard runs once per Dynamic Worker, and a Dynamic Worker is identified by its ID. Unless
// results may be reused, make the ID unique to this run so every shard really runs.
if (!values.reuse) for (const shard of shards) shard.id = `${shard.id}-${runId.slice(0, 8)}`;
const bundledAt = performance.now();
const outcomes = await dispatch(shards, {
	url: values.url.replace(/\/$/, ""),
	token,
	via: values.via,
	transport: values.transport,
	hint: values.hint,
	limit: values.limit,
	concurrency: Number(values.concurrency),
	runId,
});
const finishedAt = performance.now();

let passed = 0;
let failedTests = 0;
let skipped = 0;
let brokenFiles = bundleFailures.reduce((count, failure) => count + failure.files.length, 0);
const log = values.quiet ? () => {} : console.log;

for (const failure of bundleFailures) log(` ✗ ${failure.files.join(", ")}\n     could not be bundled: ${failure.error.split("\n")[0]}`);
outcomes.forEach((outcome, index) => {
	const shard = shards[index];
	if (!outcome.ok) {
		brokenFiles += shard.files.length;
		log(` ✗ ${shard.files.join(", ")}\n     shard failed: ${String(outcome.error).split("\n")[0]}`);
		return;
	}
	for (const file of outcome.files) {
		const counts = { pass: 0, fail: 0, skip: 0, todo: 0 };
		for (const test of file.tests) counts[test.state]++;
		passed += counts.pass;
		failedTests += counts.fail;
		skipped += counts.skip + counts.todo;
		const broken = Boolean(file.error) || counts.fail > 0;
		if (file.error) brokenFiles++;
		log(` ${broken ? "✗" : "✓"} ${file.file} (${file.tests.length} tests${counts.fail ? `, ${counts.fail} failed` : ""}${outcome.reused ? ", reused" : ""})`);
		if (file.error) log(`     ${file.error.split("\n")[0]}`);
		for (const test of file.tests.filter((candidate) => candidate.state === "fail")) {
			log(`     × ${test.name}\n       ${test.errors[0]?.message.split("\n")[0] ?? "failed"}`);
		}
	}
});

const good = outcomes.filter((outcome) => outcome.ok);
const summary = {
	files: files.length,
	shards: shards.length,
	via: values.via,
	transport: values.transport,
	tests: { passed, failed: failedTests, skipped },
	brokenFiles,
	bundleMs: Math.round(bundledAt - startedAt),
	farmMs: Math.round(finishedAt - bundledAt),
	totalMs: Math.round(finishedAt - startedAt),
	uploadKiB: Math.round(shards.reduce((sum, shard) => sum + shard.bytes, 0) / 1024),
	// What the shards would take one after another, from the farm's own per-shard timings.
	sumShardMs: good.reduce((sum, outcome) => sum + outcome.wallMs, 0),
	maxShardMs: good.reduce((max, outcome) => Math.max(max, outcome.wallMs), 0),
	reusedShards: good.filter((outcome) => outcome.reused).length,
	isolates: new Set(good.map((outcome) => outcome.isolate)).size,
	colos: [...new Set(good.map((outcome) => outcome.colo))],
};

console.log(
	`\n Test files  ${files.length} in ${shards.length} shards` +
		`\n      Tests  ${passed} passed, ${failedTests} failed, ${skipped} skipped` +
		(brokenFiles ? `\n     Broken  ${brokenFiles} files did not run` : "") +
		`\n   Duration  ${summary.totalMs} ms (bundle ${summary.bundleMs} ms, farm ${summary.farmMs} ms, upload ${summary.uploadKiB} KiB)` +
		`\n   Parallel  shards took ${summary.sumShardMs} ms in total, longest ${summary.maxShardMs} ms, on ${summary.isolates} isolates (${summary.colos.join(", ")})\n`,
);
if (values.json) writeFileSync(values.json, `${JSON.stringify({ summary, outcomes: outcomes.map(({ files: _files, ...rest }) => rest) }, null, 1)}\n`);
process.exit(failedTests > 0 || brokenFiles > 0 ? 1 : 0);
