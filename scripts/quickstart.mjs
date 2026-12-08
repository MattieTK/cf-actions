#!/usr/bin/env node
// Guided first deploy of cf-actions: checks the prerequisites, creates the secrets, deploys with
// cf or Wrangler, checks the Worker answers, and prints what to do next. Run `pnpm quickstart`.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import {
	USAGE,
	chooseAccount,
	deployCommand,
	findWorkerUrl,
	nextSteps,
	parseArgs,
	parseDeployedSecrets,
	parseJsonc,
	parseWhoami,
	planSecrets,
	secretsFileContent,
} from "./quickstart-lib.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const SECRETS_FILE = ".cf-actions-secrets";

const ok = (message) => console.log(`✓ ${message}`);
const note = (message) => console.log(`  ${message}`);
function fail(message) {
	console.error(`✗ ${message}`);
	process.exit(1);
}

function binPath(tool) {
	const local = join(root, "node_modules", ".bin", tool);
	return existsSync(local) ? local : tool;
}

/** Runs a CLI command quietly and returns its exit code with stdout and stderr combined. */
function capture(tool, args, env) {
	const result = spawnSync(binPath(tool), args, { cwd: root, env, encoding: "utf8" });
	if (result.error) return { code: 127, output: String(result.error.message) };
	return { code: result.status ?? 1, output: `${result.stdout}${result.stderr}` };
}

/** Runs a command with its output shown as it arrives, and returns that output as well. */
function stream(tool, args, env) {
	return new Promise((resolve) => {
		const child = spawn(binPath(tool), args, { cwd: root, env, stdio: ["inherit", "pipe", "pipe"] });
		let output = "";
		for (const [source, sink] of [
			[child.stdout, process.stdout],
			[child.stderr, process.stderr],
		]) {
			source.on("data", (chunk) => {
				output += chunk;
				sink.write(chunk);
			});
		}
		child.on("error", (error) => resolve({ code: 127, output: String(error.message) }));
		child.on("close", (code) => resolve({ code: code ?? 1, output }));
	});
}

async function pickAccount(accounts) {
	if (!process.stdin.isTTY) {
		const list = accounts.map((account) => `    ${account.id}  ${account.name}`).join("\n");
		fail(`You can reach more than one Cloudflare account. Choose one with --account <id>:\n${list}`);
	}
	console.log("You can reach more than one Cloudflare account:");
	accounts.forEach((account, index) => console.log(`  ${index + 1}. ${account.name} (${account.id})`));
	const prompt = createInterface({ input: process.stdin, output: process.stdout });
	const answer = await prompt.question("Deploy to which one? Enter its number: ");
	prompt.close();
	const chosen = accounts[Number(answer) - 1];
	if (!chosen) fail(`"${answer}" is not one of the accounts listed.`);
	return chosen.id;
}

function listDeployedSecrets(tool, workerName, env) {
	const args =
		tool === "cf"
			? ["workers", "secrets", "list", "--script-name", workerName]
			: ["secret", "list", "--name", workerName, "--format", "json"];
	const { code, output } = capture(tool, args, env);
	return { deployed: parseDeployedSecrets(code, output), output };
}

async function waitForHealth(url) {
	// A workers.dev hostname can take a little while to answer after its first deploy.
	for (let attempt = 0; attempt < 20; attempt++) {
		try {
			const response = await fetch(`${url}/healthz`, { signal: AbortSignal.timeout(5000) });
			if (response.ok && (await response.text()).trim() === "ok") return true;
		} catch {
			// Not answering yet.
		}
		await new Promise((resolve) => setTimeout(resolve, 3000));
	}
	return false;
}

async function main() {
	let options;
	try {
		options = parseArgs(process.argv.slice(2));
	} catch (error) {
		console.error(`${error.message}\n\n${USAGE}`);
		process.exit(2);
	}
	if (options.help) {
		console.log(USAGE);
		return;
	}
	const { tool } = options;
	const workerName = parseJsonc(readFileSync(join(root, "wrangler.jsonc"), "utf8")).name;

	// Prerequisites.
	const major = Number(process.versions.node.split(".")[0]);
	if (major < 22) fail(`Node.js 22 or newer is needed (this is ${process.versions.node}).`);
	if (capture(tool, ["--version"], process.env).code !== 0) {
		fail(`${tool} is not installed. Run \`pnpm install\` first.`);
	}
	ok(`${tool} is installed`);

	const docker = spawnSync("docker", ["info", "--format", "{{.ServerVersion}}"], { encoding: "utf8" });
	if (docker.status !== 0) {
		fail("Docker is not running. Deploying builds the runner image locally, so start Docker and run this again.");
	}
	ok(`Docker is running (${docker.stdout.trim()})`);

	const whoami = parseWhoami(tool, capture(tool, tool === "cf" ? ["auth", "whoami"] : ["whoami", "--json"], process.env).output);
	if (!whoami.loggedIn) {
		fail(`Not logged in to Cloudflare. Run \`pnpm ${tool} ${tool === "cf" ? "auth login" : "login"}\` and run this again.`);
	}
	ok("Logged in to Cloudflare");

	const choice = chooseAccount(options.account ?? process.env.CLOUDFLARE_ACCOUNT_ID, whoami.accounts);
	const accountId = choice.choose ? await pickAccount(choice.choose) : choice.id;
	const env = accountId ? { ...process.env, CLOUDFLARE_ACCOUNT_ID: accountId } : process.env;
	if (accountId) ok(`Using Cloudflare account ${accountId}`);

	// Secrets.
	const secretsPath = join(root, SECRETS_FILE);
	const { deployed, output: secretsOutput } = listDeployedSecrets(tool, workerName, env);
	const plan = planSecrets({ fileExists: existsSync(secretsPath), deployed });
	if (plan.action === "fail") fail(`${plan.reason}\n${secretsOutput.trim()}`);
	if (deployed === "absent") note(`No Worker named ${workerName} yet: this is a first deploy.`);
	else ok(`A Worker named ${workerName} is already deployed`);

	if (options.check) {
		if (plan.action === "keep") ok("It has both secrets");
		else note(`Secrets would be ${plan.action === "generate" ? `generated into ${SECRETS_FILE}` : `uploaded from ${SECRETS_FILE}`}.`);
		console.log("\nEverything needed to deploy is in place. Run `pnpm quickstart` to deploy.");
		return;
	}

	if (plan.action === "generate") {
		const hex = () => randomBytes(32).toString("hex");
		writeFileSync(secretsPath, secretsFileContent(hex(), hex()), { mode: 0o600, flag: "wx" });
		ok(`Generated ADMIN_TOKEN and ENCRYPTION_KEY in ${SECRETS_FILE} (ignored by git; keep a copy)`);
	} else if (plan.action === "upload") {
		ok(`Using the secrets in ${SECRETS_FILE}`);
	} else {
		ok("Keeping the secrets the Worker already has");
	}

	// Deploy.
	const command = deployCommand(tool, {
		secretsFile: plan.action === "keep" ? undefined : SECRETS_FILE,
		extraArgs: options.deployArgs,
	});
	console.log(`\n$ ${command.bin} ${command.args.join(" ")}\n`);
	const deploy = await stream(command.bin, command.args, env);
	if (deploy.code !== 0) fail(`${tool} deploy failed (exit code ${deploy.code}). Nothing below this line was done.`);

	if (options.deployArgs.includes("--dry-run")) {
		console.log("\nDry run finished. Nothing was deployed.");
		return;
	}

	const url = findWorkerUrl(deploy.output, workerName);
	if (!url) {
		console.log(`\nDeployed, but the Worker's URL was not in the output. Open <your Worker's URL>/setup to continue.`);
		return;
	}
	console.log("");
	if (await waitForHealth(url)) ok(`${url}/healthz answers`);
	else note(`${url}/healthz has not answered yet. New workers.dev hostnames can take a minute.`);

	console.log(`\nDeployed. Next:\n\n${nextSteps({ url, secretsFile: SECRETS_FILE, secretsAction: plan.action })}\n`);
}

await main();
