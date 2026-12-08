// Turns test files into shard bundles: one ES module per shard holding the tests and the code
// they import. `vitest` and the shard entrypoint stay external and resolve to the harness module
// the farm adds to every Dynamic Worker, so a bundle is only as big as the code under test.
import { createHash } from "node:crypto";
import { builtinModules } from "node:module";
import { relative, resolve } from "node:path";
import { build } from "esbuild";

const NODE_BUILTINS = new Set(builtinModules);

const farmPlugin = {
	name: "test-farm",
	setup(buildApi) {
		buildApi.onResolve({ filter: /^(vitest|farm:harness)$/ }, () => ({ path: "./harness.js", external: true }));
		// workerd only knows Node built-ins by their `node:` names.
		buildApi.onResolve({ filter: /^[a-z_/]+$/ }, (args) =>
			NODE_BUILTINS.has(args.path) ? { path: `node:${args.path}`, external: true } : undefined,
		);
	},
};

/** Bundles the given test files (absolute paths) into one shard. */
export async function bundleShard(files, root, options = {}) {
	const names = files.map((file) => relative(root, file));
	const entry = [
		'import * as harness from "farm:harness";',
		// The equivalent of Vitest's `globals: true`. Test files are imported lazily, after this.
		options.globals ? "for (const name of harness.GLOBAL_NAMES) globalThis[name] = harness[name];" : "",
		"export default harness.shardHandler({",
		...names.map((name) => `  ${JSON.stringify(name)}: () => import(${JSON.stringify(`./${name}`)}),`),
		"});",
	].join("\n");
	const result = await build({
		stdin: { contents: entry, resolveDir: root, sourcefile: "shard-entry.js", loader: "js" },
		bundle: true,
		write: false,
		format: "esm",
		platform: "neutral",
		mainFields: ["module", "main"],
		conditions: ["workerd", "worker", "import"],
		external: ["node:*", "cloudflare:*"],
		target: "es2023",
		// CommonJS dependencies call require() for Node built-ins, which an ES module does not have.
		banner: { js: 'import { createRequire as __farmCreateRequire } from "node:module";\nconst require = __farmCreateRequire("/");' },
		...(options.jsxImportSource ? { jsx: "automatic", jsxImportSource: options.jsxImportSource } : {}),
		plugins: [farmPlugin],
		logLevel: "silent",
	});
	const code = result.outputFiles[0].text;
	return { id: createHash("sha256").update(code).digest("hex").slice(0, 32), code, files: names, bytes: code.length };
}

/** Splits files into `count` shards round-robin, or one shard per file when `count` is 0. */
export function partition(files, count) {
	if (!count || count >= files.length) return files.map((file) => [file]);
	const shards = Array.from({ length: count }, () => []);
	files.forEach((file, index) => shards[index % count].push(file));
	return shards;
}

export async function bundleAll(files, root, shardCount, options = {}) {
	const absolute = files.map((file) => resolve(root, file));
	const outcomes = await Promise.all(
		partition(absolute, shardCount).map(async (group) => {
			try {
				return { shard: await bundleShard(group, root, options) };
			} catch (error) {
				return { failed: { files: group.map((file) => relative(root, file)), error: String(error.message ?? error) } };
			}
		}),
	);
	return {
		shards: outcomes.filter((outcome) => outcome.shard).map((outcome) => outcome.shard),
		failed: outcomes.filter((outcome) => outcome.failed).map((outcome) => outcome.failed),
	};
}
