import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchRequest } from "../src/launch";

vi.mock("cloudflare:workers", () => ({
	DurableObject: class {
		constructor(
			readonly ctx: unknown,
			readonly env: unknown,
		) {}
	},
}));

const github = {
	generateJitConfig: vi.fn(async () => ({ runnerId: 900, encodedJitConfig: "jit" })),
	deleteRunner: vi.fn(async () => undefined),
	getRunner: vi.fn(async () => ({ busy: false, status: "online" })),
	getJob: vi.fn(async () => ({ status: "completed", name: "test" })),
	findRunnerByName: vi.fn(async () => undefined),
};
vi.mock("../src/github/client", async (original) => ({
	...(await original<typeof import("../src/github/client")>()),
	GitHubApp: class {
		constructor() {
			Object.assign(this, github);
		}
	},
}));

const { JobRunner } = await import("../src/durable/runner");

const MINUTE = 60_000;
const REQUEST: LaunchRequest = {
	runnerName: "cf-4cpu-7",
	size: "cf-4cpu",
	jobId: 7,
	appId: 1,
	installationId: 2,
	owner: "acme",
	ownerType: "Organization",
	repo: "app",
	repoFullName: "acme/app",
};

class FakeContainer {
	running = false;
	images: Record<string, string> = { runner: "registry/runner@sha256:abc" };
	start = vi.fn((_options: unknown) => {
		this.running = true;
	});
	signal = vi.fn();
	setInactivityTimeout = vi.fn(async () => undefined);
	destroy = vi.fn(async () => this.exit());
	private waiting: { resolve: () => void; reject: (error: unknown) => void }[] = [];
	monitor = vi.fn(() => new Promise<void>((resolve, reject) => this.waiting.push({ resolve, reject })));

	exit(error?: unknown) {
		this.running = false;
		for (const { resolve, reject } of this.waiting.splice(0)) error === undefined ? resolve() : reject(error);
	}
}

function setup() {
	const storage = new Map<string, unknown>();
	let alarm: number | null = null;
	const container = new FakeContainer();
	const ledger = {
		getSettings: vi.fn(async (): Promise<Record<string, number>> => ({})),
		markLaunchAttempt: vi.fn(async () => ({ attempts: 1, createdAt: Date.now() })),
		claimSlot: vi.fn(async () => true),
		markRunning: vi.fn(async () => ({ cancelled: false })),
		markLaunchFailed: vi.fn(async () => undefined),
		markStartFailed: vi.fn(async () => undefined),
		markStopped: vi.fn(async () => undefined),
		markLost: vi.fn(async () => undefined),
		noteStopReason: vi.fn(async () => undefined),
		get: vi.fn(async () => ({ createdAt: Date.now(), jobName: "test" })),
	};
	const objects = {
		JobLedger: { getByName: () => ledger },
		AppRegistry: { getByName: () => ({ getApp: async () => ({ appId: 1 }) }) },
	};
	const ready: Promise<unknown>[] = [];
	const ctx = {
		container,
		exports: objects,
		storage: {
			get: async (key: string) => storage.get(key),
			put: async (key: string, value: unknown) => void storage.set(key, value),
			setAlarm: async (at: number) => {
				alarm = at;
			},
		},
		blockConcurrencyWhile: (work: () => Promise<unknown>) => {
			const done = work();
			ready.push(done);
			return done;
		},
	};
	const create = async (env: Record<string, string> = {}) => {
		const runner = new JobRunner(ctx as never, env as never);
		await Promise.all(ready);
		return runner;
	};
	return { create, container, ledger, storage, alarm: () => alarm };
}

// Lets the exit handler, which nothing awaits, run to completion.
const settle = () => vi.advanceTimersByTimeAsync(1);

beforeEach(() => {
	vi.useFakeTimers({ now: Date.parse("2027-01-01T12:00:00Z") });
	vi.clearAllMocks();
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	vi.spyOn(console, "log").mockImplementation(() => undefined);
});

describe("JobRunner", () => {
	it("starts the runner image at the requested size, with the alarm already set", async () => {
		const { create, container, ledger, alarm } = setup();
		expect(await (await create()).launch(REQUEST)).toBe("started");
		expect(container.start).toHaveBeenCalledExactlyOnceWith({
			image: "registry/runner@sha256:abc",
			instance: "standard-4",
			enableInternet: true,
			env: { JIT_CONFIG: "jit" },
		});
		expect(container.setInactivityTimeout).toHaveBeenCalled();
		expect(alarm()).toBe(Date.now() + 2 * MINUTE);
		expect(ledger.markRunning).toHaveBeenCalledWith("cf-4cpu-7", 900, Date.now());
	});

	it("records the exit code when the runner finishes", async () => {
		const { create, container, ledger } = setup();
		await (await create()).launch(REQUEST);
		container.exit();
		await settle();
		expect(ledger.markStopped).toHaveBeenCalledWith("cf-4cpu-7", expect.objectContaining({ exitCode: 0, reason: "exit" }));
	});

	it("explains an exit caused by an outdated runner version", async () => {
		const { create, container, ledger } = setup();
		await (await create()).launch(REQUEST);
		container.exit(Object.assign(new Error("exit 7"), { exitCode: 7 }));
		await settle();
		expect(ledger.markStopped).toHaveBeenCalledWith(
			"cf-4cpu-7",
			expect.objectContaining({ exitCode: 7, reason: "runner version too old: redeploy" }),
		);
	});

	it("retries a container Cloudflare could not start, removing the unused registration", async () => {
		const { create, container, ledger } = setup();
		const runner = await create();
		await runner.launch(REQUEST);
		container.exit(new Error("no capacity"));
		await settle();
		expect(ledger.markStartFailed).toHaveBeenCalledWith("cf-4cpu-7", "container did not start: no capacity", false);
		expect(ledger.markStopped).not.toHaveBeenCalled();

		expect(await runner.launch(REQUEST)).toBe("started");
		expect(github.deleteRunner).toHaveBeenCalledWith(expect.anything(), 900);
		expect(container.start).toHaveBeenCalledTimes(2);
	});

	it("does not retry when the platform stops a container that was running a job", async () => {
		const { create, container, ledger } = setup();
		const runner = await create();
		await runner.launch(REQUEST);
		await runner.markAssigned();
		container.exit(new Error("host went away"));
		await settle();
		expect(ledger.markStartFailed).not.toHaveBeenCalled();
		expect(ledger.markStopped).toHaveBeenCalledWith("cf-4cpu-7", expect.objectContaining({ reason: "host went away" }));
	});

	it("waits for a slot without registering a runner", async () => {
		const { create, container, ledger } = setup();
		ledger.claimSlot.mockResolvedValue(false);
		expect(await (await create({ MAX_RUNNERS_PER_SIZE: "3" })).launch(REQUEST)).toBe("retry-later");
		expect(ledger.claimSlot).toHaveBeenCalledWith("cf-4cpu-7", "cf-4cpu", 3);
		expect(ledger.markLaunchFailed).toHaveBeenCalledWith("cf-4cpu-7", "all 3 cf-4cpu runners are busy", false);
		expect(github.generateJitConfig).not.toHaveBeenCalled();
		expect(container.start).not.toHaveBeenCalled();
	});

	it("goes by the job time set on the dashboard, and ends nothing when it cannot be read", async () => {
		const { create, container, ledger } = setup();
		ledger.getSettings.mockResolvedValue({ MAX_JOB_MINUTES: 600 });
		const runner = await create({ MAX_JOB_MINUTES: "360" });
		await runner.launch(REQUEST);
		await runner.markAssigned();
		vi.advanceTimersByTime(400 * MINUTE);
		await runner.alarm();
		ledger.getSettings.mockRejectedValueOnce(new Error("ledger unavailable"));
		await runner.alarm();
		expect(container.signal).not.toHaveBeenCalled();
		vi.advanceTimersByTime(201 * MINUTE);
		await runner.alarm();
		expect(ledger.noteStopReason).toHaveBeenCalledWith("cf-4cpu-7", "max-runtime");
		expect(container.signal).toHaveBeenCalledWith(15);
	});

	it("starts one container for concurrent and repeated launches", async () => {
		const { create, container } = setup();
		const runner = await create();
		await Promise.all([runner.launch(REQUEST), runner.launch(REQUEST)]);
		expect(await runner.launch(REQUEST)).toBe("already-started");
		expect(container.start).toHaveBeenCalledTimes(1);
	});

	it("asks an idle container to stop, then destroys it if it has not exited", async () => {
		const { create, container, ledger } = setup();
		const runner = await create();
		await runner.launch(REQUEST);
		vi.advanceTimersByTime(10 * MINUTE);
		await runner.alarm();
		expect(ledger.noteStopReason).toHaveBeenCalledWith("cf-4cpu-7", "idle-timeout");
		expect(container.signal).toHaveBeenCalledWith(15);

		vi.advanceTimersByTime(2 * MINUTE);
		await runner.alarm();
		expect(container.destroy).not.toHaveBeenCalled();
		vi.advanceTimersByTime(3 * MINUTE);
		await runner.alarm();
		expect(container.destroy).toHaveBeenCalledTimes(1);
		await settle();
		expect(ledger.markStopped).toHaveBeenCalledTimes(1);
	});

	it("leaves a busy runner alone and stops it at the maximum job time", async () => {
		const { create, container, ledger } = setup();
		const runner = await create();
		await runner.launch(REQUEST);
		await runner.markAssigned();
		vi.advanceTimersByTime(359 * MINUTE);
		await runner.alarm();
		expect(container.signal).not.toHaveBeenCalled();
		vi.advanceTimersByTime(MINUTE);
		await runner.alarm();
		expect(ledger.noteStopReason).toHaveBeenCalledWith("cf-4cpu-7", "max-runtime");
		expect(container.signal).toHaveBeenCalledWith(15);
	});

	it("keeps watching a container after the Durable Object restarts", async () => {
		const { create, container, ledger } = setup();
		await (await create()).launch(REQUEST);
		container.setInactivityTimeout.mockClear();
		await create();
		expect(container.setInactivityTimeout).toHaveBeenCalledTimes(1);
		container.exit();
		await settle();
		expect(ledger.markStopped).toHaveBeenCalledWith("cf-4cpu-7", expect.objectContaining({ exitCode: 0 }));
	});

	it("records an exit that happened while the Durable Object was not running", async () => {
		const { create, container, ledger } = setup();
		await (await create()).launch(REQUEST);
		container.running = false;
		await (await create()).alarm();
		expect(ledger.markStopped).toHaveBeenCalledWith("cf-4cpu-7", expect.objectContaining({ exitCode: null, reason: "lost" }));
	});

	it("closes a ledger row it knows nothing about", async () => {
		const { create, ledger } = setup();
		expect(await (await create()).reconcile("cf-2cpu-99")).toBe("stopped");
		expect(ledger.markLost).toHaveBeenCalledWith("cf-2cpu-99");
	});
});
