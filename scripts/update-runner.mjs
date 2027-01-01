#!/usr/bin/env node
// Points container/Dockerfile at the latest GitHub Actions runner. Used by
// .github/workflows/update-runner.yml, and by hand with `pnpm update-runner`.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const DOCKERFILE = fileURLToPath(new URL("../container/Dockerfile", import.meta.url));
const LATEST = "https://api.github.com/repos/actions/runner/releases/latest";

/** The version and SHA-256 of a release's linux-x64 runner, from GitHub's release API. */
export function runnerRelease(release) {
	const version = /^v(\d+\.\d+\.\d+)$/.exec(release.tag_name ?? "")?.[1];
	if (!version) throw new Error(`Unexpected release tag ${JSON.stringify(release.tag_name)}`);
	const name = `actions-runner-linux-x64-${version}.tar.gz`;
	const digest = release.assets?.find((asset) => asset.name === name)?.digest;
	const sha256 = /^sha256:([0-9a-f]{64})$/.exec(digest ?? "")?.[1];
	if (!sha256) throw new Error(`Release ${version} has no checksum for ${name}`);
	return { version, sha256 };
}

function isNewer(version, current) {
	const [a, b] = [version, current].map((value) => value.split(".").map(Number));
	const index = a.findIndex((part, i) => part !== b[i]);
	return index !== -1 && a[index] > b[index];
}

/** The Dockerfile with a newer runner, or undefined when it is already up to date. */
export function updateDockerfile(source, { version, sha256 }) {
	const current = /^ARG RUNNER_VERSION=(\d+\.\d+\.\d+)$/m.exec(source)?.[1];
	if (!current || !/^ARG RUNNER_SHA256=[0-9a-f]{64}$/m.test(source)) {
		throw new Error("Could not find RUNNER_VERSION and RUNNER_SHA256 in the Dockerfile");
	}
	if (!isNewer(version, current)) return undefined;
	return source
		.replace(/^ARG RUNNER_VERSION=.*$/m, `ARG RUNNER_VERSION=${version}`)
		.replace(/^ARG RUNNER_SHA256=.*$/m, `ARG RUNNER_SHA256=${sha256}`);
}

async function main() {
	const token = process.env.GITHUB_TOKEN;
	const response = await fetch(LATEST, {
		headers: {
			Accept: "application/vnd.github+json",
			"User-Agent": "cf-actions",
			...(token ? { Authorization: `Bearer ${token}` } : {}),
		},
	});
	if (!response.ok) throw new Error(`GitHub answered ${response.status} for the latest runner release`);
	const release = runnerRelease(await response.json());
	const updated = updateDockerfile(readFileSync(DOCKERFILE, "utf8"), release);
	if (!updated) return console.log("The runner is up to date.");
	writeFileSync(DOCKERFILE, updated);
	console.log(`Updated the runner to ${release.version}.`);
	if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `version=${release.version}\n`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();
