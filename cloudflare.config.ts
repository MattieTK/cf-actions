import { bindings, defineConfig, defineContainer, exports, triggers } from "cf/config";
import * as entrypoint from "./src/index" with { type: "cf-worker" };

// Every runner size uses this one Container application. Its Durable Object picks the instance size
// when it starts each container (see src/sizes.ts), and deploys never touch a running container.
const runner = defineContainer({
	name: "cf-actions-runner",
	schedulingPolicy: "durable-object",
	images: { runner: { dockerfile: "./container/Dockerfile" } },
});

export default defineConfig({
	// The account comes from CLOUDFLARE_ACCOUNT_ID (or the only account you are logged in to).
	worker: {
		name: "cf-actions",
		compatibilityDate: "2026-10-01",
		entrypoint,
		observability: { enabled: true },

		// The backstop: redeliver failed webhooks, re-drive stuck launches, reconcile lost stops.
		triggers: [triggers.scheduled({ schedule: "* * * * *" })],

		exports: {
			// The Worker reaches these through `ctx.exports`, so no binding has to name the Worker and
			// it can be deployed under any name.
			JobRunner: exports.durableObject({ storage: "sqlite", container: runner }),
			AppRegistry: exports.durableObject({ storage: "sqlite" }),
			JobLedger: exports.durableObject({ storage: "sqlite" }),

			// Classes from before JobRunner. This removes them when an older install upgrades, and does
			// nothing on a new one.
			Runner1Cpu: exports.durableObject({ state: "deleted" }),
			Runner2Cpu: exports.durableObject({ state: "deleted" }),
			Runner4Cpu: exports.durableObject({ state: "deleted" }),
		},

		env: {
			// Comma-separated GitHub owners (users or orgs) allowed to use these runners. Empty = any
			// owner the GitHub App is installed on (the App is private, so only its owner can install it).
			ALLOWED_OWNERS: bindings.text(""),
			// Self-hosted runners on public repos let anyone who opens a PR run code on them.
			ALLOW_PUBLIC_REPOS: bindings.text("false"),
			// The four numbers below are defaults. The dashboard's Settings page can override them.
			// Stop a runner that has not picked up a job after this long.
			IDLE_TIMEOUT_MINUTES: bindings.text("10"),
			// Hard limit on a single container's lifetime (GitHub-hosted runners also cap jobs at 6h).
			MAX_JOB_MINUTES: bindings.text("360"),
			// Most containers of each size to run at once. Further jobs wait in GitHub's queue.
			MAX_RUNNERS_PER_SIZE: bindings.text("10"),
			// Runner group for organisation runners. 1 is the "Default" group.
			RUNNER_GROUP_ID: bindings.text("1"),

			// Encrypts GitHub App credentials at rest. `pnpm setup-worker` and the Deploy to Cloudflare
			// button ask for it.
			ENCRYPTION_KEY: bindings.secret(),
		},
	},
	containers: [runner],
});
