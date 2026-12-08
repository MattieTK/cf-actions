// Runs the synthetic suites on a deployed farm in each fan-out mode and records the summaries.
//   node bench/bench.mjs --url https://<farm> --token-file .farm-token [--only cpu|io] [--sizes 8,32,96]
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const { values } = parseArgs({
	options: {
		url: { type: "string" },
		"token-file": { type: "string", default: join(root, ".farm-token") },
		only: { type: "string" },
		sizes: { type: "string", default: "8,32,96" },
		modes: { type: "string", default: "worker/run,do/batch,do/run" },
		out: { type: "string" },
	},
});
if (!values.url) {
	console.error("Give the farm's URL with --url.");
	process.exit(2);
}

const scratch = mkdtempSync(join(tmpdir(), "farm-bench-"));
const rows = [];
for (const suite of ["cpu", "io"].filter((name) => !values.only || values.only === name)) {
	const directory = join(root, "bench", "suites", suite);
	const all = readdirSync(directory).filter((name) => name.endsWith(".test.ts")).sort();
	for (const size of values.sizes.split(",").map(Number)) {
		for (const mode of values.modes.split(",")) {
			const [via, transport] = mode.split("/");
			const json = join(scratch, `${suite}-${size}-${via}-${transport}.json`);
			const run = spawnSync(
				process.execPath,
				[join(root, "cli", "run.mjs"), "--url", values.url, "--token-file", values["token-file"], "--root", directory,
					"--via", via, "--transport", transport, "--quiet", "--json", json, ...all.slice(0, size)],
				{ encoding: "utf8" },
			);
			let summary;
			try {
				summary = JSON.parse(readFileSync(json, "utf8")).summary;
			} catch {
				console.error(`${suite} x${size} ${mode} produced no result:\n${run.stdout}${run.stderr}`);
				continue;
			}
			const row = { suite, ...summary, speedup: Number((summary.sumShardMs / summary.farmMs).toFixed(1)) };
			rows.push(row);
			console.log(
				`${suite.padEnd(3)} x${String(size).padEnd(3)} ${mode.padEnd(10)} total ${String(row.totalMs).padStart(6)} ms  ` +
					`shards sum ${String(row.sumShardMs).padStart(7)} ms  longest ${String(row.maxShardMs).padStart(5)} ms  ` +
					`isolates ${String(row.isolates).padStart(3)}  failed files ${row.brokenFiles}  tests ${row.tests.passed}/${row.tests.passed + row.tests.failed}`,
			);
		}
	}
}
const out = values.out ?? join(root, "results", `cloudflare-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, "-")}.json`);
writeFileSync(out, `${JSON.stringify({ farm: new URL(values.url).host.split(".")[0], recordedAt: new Date().toISOString(), rows }, null, 1)}\n`);
console.log(`\nwrote ${out}`);
