// Generates a synthetic test suite: `count` files of four tests each.
//   cpu  each test does a fixed amount of arithmetic (about a quarter of a second of CPU)
//   io   each test waits 250 ms on a timer, like a test waiting on a mocked service
// Work is fixed by iteration count, not by the clock: inside Workers the clock only moves on I/O.
// Every file is different, because a Dynamic Worker is identified by its code.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const CPU_ITERATIONS = 250_000_000;

function burn(seed, iterations) {
	let hash = 2166136261 ^ seed;
	for (let index = 0; index < iterations; index++) {
		hash ^= index;
		hash = Math.imul(hash, 16777619);
	}
	return hash >>> 0;
}

function cpuFile(fileIndex) {
	const tests = [0, 1, 2, 3].map((testIndex) => {
		const seed = fileIndex * 4 + testIndex;
		return `	it("burns CPU ${testIndex}", () => {\n\t\texpect(burn(${seed}, ${CPU_ITERATIONS})).toBe(${burn(seed, CPU_ITERATIONS)});\n\t});`;
	});
	return `import { describe, expect, it } from "vitest";\n\n${burn.toString()}\n\ndescribe("cpu file ${fileIndex}", () => {\n${tests.join("\n")}\n});\n`;
}

function ioFile(fileIndex) {
	const tests = [0, 1, 2, 3].map(
		(testIndex) =>
			`	it("waits ${testIndex}", async () => {\n\t\tawait new Promise((resolve) => setTimeout(resolve, 250));\n\t\texpect(${fileIndex} + ${testIndex}).toBe(${fileIndex + testIndex});\n\t});`,
	);
	return `import { describe, expect, it } from "vitest";\n\ndescribe("io file ${fileIndex}", () => {\n${tests.join("\n")}\n});\n`;
}

export function generate(directory, kind, count) {
	rmSync(directory, { recursive: true, force: true });
	mkdirSync(directory, { recursive: true });
	for (let index = 0; index < count; index++) {
		const name = `${kind}-${String(index).padStart(3, "0")}.test.ts`;
		writeFileSync(join(directory, name), kind === "cpu" ? cpuFile(index) : ioFile(index));
	}
}

if (import.meta.url === `file://${process.argv[1]}`) {
	const [directory, kind, count] = process.argv.slice(2);
	if (!directory || !["cpu", "io"].includes(kind) || !(Number(count) > 0)) {
		console.error("Usage: node bench/gen.mjs <directory> <cpu|io> <count>");
		process.exit(2);
	}
	generate(directory, kind, Number(count));
	console.log(`${count} ${kind} files in ${directory}`);
}
