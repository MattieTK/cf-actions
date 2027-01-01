/** Operator settings: the `env` text bindings in cloudflare.config.ts, and what the dashboard changed. */
export interface Settings {
	/** Lower-cased owner logins. Empty means any owner the App is installed on. */
	readonly allowedOwners: ReadonlySet<string>;
	readonly allowPublicRepos: boolean;
	readonly idleTimeoutMs: number;
	readonly maxJobMs: number;
	readonly maxRunnersPerSize: number;
	readonly runnerGroupId: number;
}

export interface SettingsEnv {
	readonly ALLOWED_OWNERS?: string;
	readonly ALLOW_PUBLIC_REPOS?: string;
	readonly IDLE_TIMEOUT_MINUTES?: string;
	readonly MAX_JOB_MINUTES?: string;
	readonly MAX_RUNNERS_PER_SIZE?: string;
	readonly RUNNER_GROUP_ID?: string;
}

const MINUTE_MS = 60_000;

interface NumericSettingInfo {
	readonly label: string;
	readonly help: string;
	readonly unit: string;
	/** Used when neither the dashboard nor the configuration has a usable value. */
	readonly fallback: number;
	readonly min: number;
	readonly max: number;
}

/** The settings that can be changed from the dashboard without a deploy. */
export const NUMERIC_SETTINGS = {
	MAX_RUNNERS_PER_SIZE: {
		label: "Runners per size",
		help: "Most containers of each size to run at once. Further jobs wait. Lowering it does not stop running jobs.",
		unit: "runners",
		fallback: 10,
		min: 1,
		max: 1000,
	},
	IDLE_TIMEOUT_MINUTES: {
		label: "Idle timeout",
		help: "Stop a runner that has not been given a job after this long.",
		unit: "minutes",
		fallback: 10,
		min: 1,
		max: 1440,
	},
	MAX_JOB_MINUTES: {
		label: "Maximum job time",
		help: "Stop any runner after this long. This also applies to jobs already running, so lowering it can end them.",
		unit: "minutes",
		fallback: 360,
		min: 5,
		// GitHub ends jobs on self-hosted runners after five days.
		max: 7200,
	},
	RUNNER_GROUP_ID: {
		label: "Runner group ID",
		help: "The group new organisation runners join. 1 is the default group. Personal accounts have no groups.",
		unit: "",
		fallback: 1,
		min: 1,
		max: 2_147_483_647,
	},
} as const satisfies Record<string, NumericSettingInfo>;

export type NumericSetting = keyof typeof NUMERIC_SETTINGS;
export const NUMERIC_SETTING_NAMES = Object.keys(NUMERIC_SETTINGS) as NumericSetting[];

/** Values saved from the dashboard. They win over the configuration. */
export type SettingOverrides = Partial<Record<NumericSetting, number>>;

/** A setting's value when the dashboard has not changed it. */
export function configuredValue(env: SettingsEnv, name: NumericSetting): number {
	return positiveInt(env[name], NUMERIC_SETTINGS[name].fallback);
}

function positiveInt(value: string | undefined, fallback: number): number {
	const parsed = Number(value);
	return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function parseSettings(env: SettingsEnv, overrides: SettingOverrides = {}): Settings {
	const numeric = (name: NumericSetting) => overrides[name] ?? configuredValue(env, name);
	const allowedOwners = new Set(
		(env.ALLOWED_OWNERS ?? "")
			.split(",")
			.map((owner) => owner.trim().toLowerCase())
			.filter((owner) => owner.length > 0),
	);
	return {
		allowedOwners,
		allowPublicRepos: (env.ALLOW_PUBLIC_REPOS ?? "").trim().toLowerCase() === "true",
		idleTimeoutMs: numeric("IDLE_TIMEOUT_MINUTES") * MINUTE_MS,
		maxJobMs: numeric("MAX_JOB_MINUTES") * MINUTE_MS,
		maxRunnersPerSize: numeric("MAX_RUNNERS_PER_SIZE"),
		runnerGroupId: numeric("RUNNER_GROUP_ID"),
	};
}
