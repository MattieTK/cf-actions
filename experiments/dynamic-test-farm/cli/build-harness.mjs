// Bundles the in-isolate harness (Vitest's runner, expect and spies) into one ES module, stored
// as a text file so the farm Worker can import it as a string.
import { mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const outfile = join(root, "src", "generated", "harness.txt");
mkdirSync(dirname(outfile), { recursive: true });

const result = await build({
	entryPoints: [join(root, "src", "isolate", "index.ts")],
	bundle: true,
	format: "esm",
	platform: "neutral",
	mainFields: ["module", "main"],
	conditions: ["workerd", "worker", "import"],
	external: ["node:*", "cloudflare:*"],
	target: "es2023",
	minify: true,
	outfile,
	metafile: true,
	logLevel: "warning",
});
const bytes = Object.values(result.metafile.outputs)[0].bytes;
console.log(`harness: ${(bytes / 1024).toFixed(0)} KiB -> ${outfile}`);
