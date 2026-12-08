// Runs inside a Dynamic Worker. Collects and runs the test files bundled into this shard with
// Vitest's own runner, and returns one plain result object per file.
import { type File, type Task, type VitestRunner, startTests } from "@vitest/runner";
import { expect, resetExpectState } from "./vitest-shim";

export interface TestResult {
	name: string;
	state: "pass" | "fail" | "skip" | "todo";
	durationMs: number;
	errors: { message: string; stack?: string; diff?: string }[];
}

export interface FileResult {
	file: string;
	/** An error thrown while importing the file or in a top-level hook. */
	error?: string;
	tests: TestResult[];
}

type Importers = Record<string, () => Promise<unknown>>;

function fullName(task: Task): string {
	const names = [task.name];
	for (let parent = task.suite; parent && parent.name; parent = parent.suite) names.unshift(parent.name);
	return names.join(" > ");
}

function collect(tasks: Task[], into: TestResult[]): void {
	for (const task of tasks) {
		if (task.type === "suite") {
			collect(task.tasks, into);
			// A failing beforeAll/afterAll is recorded on the suite, not on its tests.
			if (task.result?.state === "fail" && task.result.errors?.length) {
				into.push({ name: `${fullName(task)} (suite hook)`, state: "fail", durationMs: 0, errors: toErrors(task.result.errors) });
			}
			continue;
		}
		const state = task.result?.state;
		into.push({
			name: fullName(task),
			state: state === "pass" ? "pass" : state === "fail" ? "fail" : task.mode === "todo" ? "todo" : "skip",
			durationMs: Math.round(task.result?.duration ?? 0),
			errors: toErrors(task.result?.errors ?? []),
		});
	}
}

function toErrors(errors: readonly { message?: string; stack?: string; diff?: string }[]) {
	return errors.map((error) => ({ message: String(error.message ?? error), stack: error.stack, diff: error.diff }));
}

export async function runShard(importers: Importers): Promise<FileResult[]> {
	const runner: VitestRunner = {
		config: {
			root: "/",
			setupFiles: [],
			name: undefined,
			passWithNoTests: true,
			testNamePattern: undefined,
			allowOnly: false,
			sequence: { shuffle: false, concurrent: false, seed: 0, hooks: "stack", setupFiles: "list" },
			chaiConfig: undefined,
			maxConcurrency: 5,
			testTimeout: 5000,
			hookTimeout: 10000,
			retry: 0,
			includeTaskLocation: false,
			tags: [],
			tagsFilter: undefined,
			strictTags: false,
		},
		importFile(filepath) {
			const load = importers[filepath];
			if (!load) throw new Error(`${filepath} is not part of this shard`);
			return load();
		},
		onBeforeTryTask(test) {
			resetExpectState(expect, test.file.filepath, fullName(test));
		},
		onAfterTryTask() {
			const state = expect.getState();
			if (state.expectedAssertionsNumber !== null && state.assertionCalls !== state.expectedAssertionsNumber) {
				throw state.expectedAssertionsNumberErrorGen();
			}
			if (state.isExpectingAssertions && state.assertionCalls === 0) throw state.isExpectingAssertionsError;
		},
		extendTaskContext(context) {
			Object.defineProperty(context, "expect", { value: expect, enumerable: true });
			return context;
		},
	};

	const files: File[] = await startTests(Object.keys(importers), runner);
	return files.map((file) => {
		const tests: TestResult[] = [];
		collect(file.tasks, tests);
		const fileError = file.result?.state === "fail" && file.result.errors?.length ? toErrors(file.result.errors)[0] : undefined;
		return {
			file: file.filepath,
			error: fileError ? `${fileError.message}${fileError.stack ? `\n${fileError.stack}` : ""}` : undefined,
			tests,
		};
	});
}

/**
 * The Dynamic Worker's entrypoint: a request runs the shard and returns its results.
 *
 * Test files register their tests when they are first imported, and a module is only evaluated
 * once per isolate, so a shard can run once. A later request to the same warm isolate gets the
 * first run's results back, marked `reused`. Give a shard a new ID to run it again.
 */
export function shardHandler(importers: Importers) {
	let firstRun: Promise<FileResult[]> | undefined;
	return {
		async fetch(): Promise<Response> {
			const reused = firstRun !== undefined;
			firstRun ??= runShard(importers);
			try {
				return Response.json({ ok: true, files: await firstRun, reused });
			} catch (error) {
				const message = error instanceof Error ? `${error.message}\n${error.stack ?? ""}` : String(error);
				return Response.json({ ok: false, error: message, reused });
			}
		},
	};
}
