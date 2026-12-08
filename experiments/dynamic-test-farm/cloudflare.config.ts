import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/farm" with { type: "cf-worker" };

// An experiment, deployed under its own name so it never touches the cf-actions Worker.
const NAME = "cf-actions-test-farm-experiment";

export default defineConfig({
	worker: {
		name: NAME,
		compatibilityDate: "2026-10-01",
		compatibilityFlags: ["nodejs_compat"],
		entrypoint,
		// Dynamic Workers inherit the plan's CPU limit. Raise it from the 30 second default so a
		// shard is not cut off; a shard's own limit can only be lower than this.
		limits: { cpuMs: 300_000 },

		exports: {
			ShardRunner: exports.durableObject({ storage: "sqlite" }),
		},

		env: {
			LOADER: bindings.workerLoader(),
			// Bearer token every request must carry: the farm runs whatever code it is sent.
			FARM_TOKEN: bindings.secret(),
			SHARD_RUNNER: bindings.durableObject({ worker: NAME, exportName: "ShardRunner" }),
		},
	},
});
