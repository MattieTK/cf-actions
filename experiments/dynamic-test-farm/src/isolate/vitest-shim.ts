// What a test file gets when it imports "vitest" inside a Dynamic Worker. The bundler aliases
// `vitest` to this module, so test files run unchanged. Built from the same packages Vitest uses
// (@vitest/runner, @vitest/expect, @vitest/spy), so describe/it/hooks, matchers and mocks behave
// the same. Features that need Vitest's Node process (module mocking, snapshots, fake timers)
// are not here and throw a message saying so.
import {
	ASYMMETRIC_MATCHERS_OBJECT,
	GLOBAL_EXPECT,
	JestAsymmetricMatchers,
	JestChaiExpect,
	JestExtend,
	chai,
	getState,
	setState,
} from "@vitest/expect";
import { clearAllMocks, fn, isMockFunction, resetAllMocks, restoreAllMocks, spyOn } from "@vitest/spy";

export {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	it,
	onTestFailed,
	onTestFinished,
	suite,
	test,
} from "@vitest/runner";

chai.use(JestExtend);
chai.use(JestChaiExpect);
chai.use(JestAsymmetricMatchers);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Loose = any;

function createExpect(): Loose {
	const expect: Loose = (value: unknown, message?: string) => {
		const { assertionCalls } = getState(expect);
		setState({ assertionCalls: assertionCalls + 1 }, expect);
		return (chai.expect as Loose)(value, message);
	};
	Object.assign(expect, chai.expect);
	Object.assign(expect, (globalThis as Loose)[ASYMMETRIC_MATCHERS_OBJECT]);
	expect.getState = () => getState(expect);
	expect.setState = (state: object) => setState(state, expect);
	expect.extend = (matchers: object) => (chai.expect as Loose).extend(expect, matchers);
	expect.assertions = (expected: number) => {
		expect.setState({ expectedAssertionsNumber: expected, expectedAssertionsNumberErrorGen: () => new Error(`expected number of assertions to be ${expected}, but got ${expect.getState().assertionCalls}`) });
	};
	expect.hasAssertions = () => {
		expect.setState({ isExpectingAssertions: true, isExpectingAssertionsError: new Error("expected any number of assertion, but got none") });
	};
	expect.unreachable = (message?: string) => {
		chai.assert.fail(`expected${message ? ` "${message}" ` : " "}not to be reached`);
	};
	resetExpectState(expect);
	return expect;
}

export function resetExpectState(target: Loose = expect, testPath?: string, currentTestName?: string): void {
	setState(
		{
			assertionCalls: 0,
			isExpectingAssertions: false,
			isExpectingAssertionsError: null,
			expectedAssertionsNumber: null,
			expectedAssertionsNumberErrorGen: null,
			testPath,
			currentTestName,
		},
		target,
	);
}

export const expect = createExpect();
Object.defineProperty(globalThis, GLOBAL_EXPECT, { value: expect, writable: true, configurable: true });

export const assert = chai.assert;
export { chai };

function unsupported(name: string) {
	return () => {
		throw new Error(
			`vi.${name}() is not available in the Dynamic Worker test farm. Keep this test file on a normal runner.`,
		);
	};
}

export const vi = {
	fn,
	spyOn,
	isMockFunction,
	clearAllMocks() {
		clearAllMocks();
		return vi;
	},
	resetAllMocks() {
		resetAllMocks();
		return vi;
	},
	restoreAllMocks() {
		restoreAllMocks();
		return vi;
	},
	stubGlobal(name: string, value: unknown) {
		const had = Object.getOwnPropertyDescriptor(globalThis, name);
		stubbedGlobals.set(name, stubbedGlobals.get(name) ?? had ?? null);
		Object.defineProperty(globalThis, name, { value, writable: true, configurable: true, enumerable: true });
		return vi;
	},
	unstubAllGlobals() {
		for (const [name, original] of stubbedGlobals) {
			if (original) Object.defineProperty(globalThis, name, original);
			else delete (globalThis as Loose)[name];
		}
		stubbedGlobals.clear();
		return vi;
	},
	stubEnv(name: string, value: string | undefined) {
		const env = (globalThis as Loose).process?.env ?? {};
		if (!stubbedEnv.has(name)) stubbedEnv.set(name, env[name]);
		if (value === undefined) delete env[name];
		else env[name] = value;
		return vi;
	},
	unstubAllEnvs() {
		const env = (globalThis as Loose).process?.env ?? {};
		for (const [name, original] of stubbedEnv) {
			if (original === undefined) delete env[name];
			else env[name] = original;
		}
		stubbedEnv.clear();
		return vi;
	},
	mock: unsupported("mock"),
	doMock: unsupported("doMock"),
	unmock: unsupported("unmock"),
	importActual: unsupported("importActual"),
	importMock: unsupported("importMock"),
	hoisted: unsupported("hoisted"),
	resetModules: unsupported("resetModules"),
	useFakeTimers: unsupported("useFakeTimers"),
	useRealTimers: unsupported("useRealTimers"),
	advanceTimersByTime: unsupported("advanceTimersByTime"),
	setSystemTime: unsupported("setSystemTime"),
};
export const vitest = vi;

const stubbedGlobals = new Map<string, PropertyDescriptor | null>();
const stubbedEnv = new Map<string, string | undefined>();

// Type-level assertions are checked by the type checker, not at run time. In Vitest they are
// no-ops that accept any chain of properties and calls, and they are here too.
const typeAssertion: Loose = new Proxy(() => typeAssertion, { get: () => typeAssertion });
export const expectTypeOf = (..._args: unknown[]) => typeAssertion;
export const assertType = (..._args: unknown[]) => undefined;

/** Names a test file can use without importing them when the suite runs with `globals: true`. */
export const GLOBAL_NAMES = [
	"afterAll", "afterEach", "assert", "assertType", "beforeAll", "beforeEach", "chai", "describe", "expect",
	"expectTypeOf", "it", "onTestFailed", "onTestFinished", "suite", "test", "vi", "vitest",
] as const;
