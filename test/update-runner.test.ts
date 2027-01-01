import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { runnerRelease, updateDockerfile } from "../scripts/update-runner.mjs";

const sha256 = "a".repeat(64);
const release = (version: string, digest: string | null = `sha256:${sha256}`) => ({
	tag_name: `v${version}`,
	assets: [
		{ name: `actions-runner-linux-arm64-${version}.tar.gz`, digest: `sha256:${"b".repeat(64)}` },
		{ name: `actions-runner-linux-x64-${version}.tar.gz`, digest },
	],
});

describe("runnerRelease", () => {
	it("takes the linux-x64 checksum", () => {
		expect(runnerRelease(release("3.0.1"))).toEqual({ version: "3.0.1", sha256 });
	});

	it("refuses a release it cannot verify", () => {
		expect(() => runnerRelease(release("3.0.1", null))).toThrow("no checksum");
		expect(() => runnerRelease({ tag_name: "v3.0.1-beta", assets: [] })).toThrow("Unexpected release tag");
	});
});

describe("updateDockerfile", () => {
	const source = readFileSync("container/Dockerfile", "utf8");

	it("changes only the version and checksum in the real Dockerfile", () => {
		const updated = updateDockerfile(source, { version: "99.0.0", sha256 })!;
		const changed = updated.split("\n").filter((line, i) => line !== source.split("\n")[i]);
		expect(changed).toEqual(["ARG RUNNER_VERSION=99.0.0", `ARG RUNNER_SHA256=${sha256}`]);
	});

	it("compares versions as numbers and never goes backwards", () => {
		const at = (version: string) => source.replace(/RUNNER_VERSION=.*/, `RUNNER_VERSION=${version}`);
		expect(updateDockerfile(at("2.99.9"), { version: "2.100.0", sha256 })).toContain("2.100.0");
		expect(updateDockerfile(at("2.100.0"), { version: "2.99.9", sha256 })).toBeUndefined();
		expect(updateDockerfile(at("2.100.0"), { version: "2.100.0", sha256 })).toBeUndefined();
	});

	it("fails loudly if the Dockerfile no longer has the lines it updates", () => {
		expect(() => updateDockerfile("FROM ubuntu", { version: "3.0.0", sha256 })).toThrow("Could not find");
	});
});

describe("the README link for installs made with the button", () => {
	it("adds exactly the workflow in this repository", () => {
		const link = /\(\.\.\/\.\.\/new\/main\?([^)]+)\)/.exec(readFileSync("README.md", "utf8"))?.[1];
		const params = new URLSearchParams(link);
		const filename = params.get("filename")!;
		expect(filename).toBe(".github/workflows/update-runner.yml");
		expect(params.get("value")).toBe(readFileSync(filename, "utf8"));
	});
});
