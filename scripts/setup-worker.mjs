#!/usr/bin/env node
// Deploys cf-actions and puts Cloudflare Access in front of its pages. Safe to run again: it keeps
// an existing encryption key and existing Access applications.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CF = join(ROOT, "node_modules", ".bin", process.platform === "win32" ? "cf.cmd" : "cf");

const USAGE = `Usage: pnpm setup-worker [options]

  --no-deploy       Only set up Access, for a Worker that is already deployed
                    (for example with the Deploy to Cloudflare button)
  --worker <name>   The deployed Worker's name, with --no-deploy
  --yes             Accept every default: generate the key, allow account members
  --help            Show this help`;

export class SetupError extends Error {}

/** The Worker's name in cloudflare.config.ts. */
export function workerNameFromConfig(source) {
	const name = /\bworker:\s*\{\s*name:\s*"([^"]+)"/.exec(source)?.[1];
	if (!name) throw new SetupError("Could not find the Worker's name in cloudflare.config.ts.");
	return name;
}

/**
 * Access rules for an answer like "me@example.com, @example.org". An empty answer allows the
 * members of the Cloudflare account.
 */
export function accessRules(answer, accountId) {
	const entries = answer.split(/[\s,]+/).filter(Boolean);
	if (entries.length === 0) return [{ cloudflare_account_member: { account_id: accountId } }];
	return entries.map((entry) => {
		const match = /^([^\s@]*)@([^\s@]+\.[^\s@]+)$/.exec(entry);
		if (!match) throw new SetupError(`"${entry}" is not an email address or an @domain.`);
		return match[1] ? { email: { email: entry } } : { email_domain: { domain: match[2] } };
	});
}

/** The Access applications this Worker still needs, given the ones the account already has. */
export function missingAccessApps({ worker, hosts, apps, include }) {
	const covers = (app, type, key, value) =>
		(app.destinations ?? []).some((destination) => destination.type === type && destination[key] === value);
	const missing = [];

	// GitHub cannot sign in, so its webhooks skip Access. This comes first so that turning Access on
	// for a Worker that is already running jobs never blocks a webhook.
	const webhooks = hosts
		.map((host) => `${host}/webhook`)
		.filter((uri) => !apps.some((app) => covers(app, "public", "uri", uri)));
	if (webhooks.length > 0) {
		missing.push({
			type: "self_hosted",
			name: `${worker.name} webhook`,
			domain: webhooks[0],
			destinations: webhooks.map((uri) => ({ type: "public", uri })),
			app_launcher_visible: false,
			policies: [{ name: `${worker.name} webhook`, decision: "bypass", include: [{ everyone: {} }] }],
		});
	}
	if (!apps.some((app) => covers(app, "worker", "worker_id", worker.id))) {
		missing.push({
			type: "self_hosted",
			name: worker.name,
			destinations: [{ type: "worker", worker_id: worker.id }],
			policies: [{ name: `${worker.name} admins`, decision: "allow", include }],
		});
	}
	return missing;
}

/** Runs a cf command and returns its JSON output. */
function cf(args, accountId) {
	const result = spawnSync(CF, args, {
		cwd: ROOT,
		encoding: "utf8",
		maxBuffer: 64 * 1024 * 1024,
		shell: process.platform === "win32",
		env: { ...process.env, ...(accountId ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}) },
	});
	if (result.error) throw new SetupError("Could not run cf. Run `pnpm install` first.");
	let output;
	try {
		output = JSON.parse(result.stdout);
	} catch {
		output = undefined;
	}
	if (result.status !== 0 || output === undefined || output.error) {
		const detail = output?.error ?? parseJson(result.stderr)?.error;
		const error = new SetupError(detail?.message ?? (result.stderr.trim() || `cf ${args[0]} failed`));
		error.status = detail?.status;
		throw error;
	}
	return output;
}

function parseJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
}

function getWorker(name, accountId) {
	try {
		return cf(["workers", "get", name], accountId);
	} catch (error) {
		if (error.status === 404) return undefined;
		throw error;
	}
}

/** Asks on the terminal. With `hidden`, what is typed is not shown. */
function ask(question, { hidden = false } = {}) {
	return new Promise((resolve, reject) => {
		const terminal = createInterface({ input: process.stdin, output: process.stdout, terminal: true });
		terminal.on("SIGINT", () => {
			terminal.close();
			reject(new SetupError("Cancelled."));
		});
		terminal.question(question, (answer) => {
			terminal.close();
			if (hidden) process.stdout.write("\n");
			resolve(answer.trim());
		});
		// readline redraws the line through this method on every key press.
		if (hidden) terminal._writeToOutput = () => {};
	});
}

async function chooseAccount(yes) {
	const login = cf(["auth", "whoami", "--json"]);
	if (!login.authenticated) throw new SetupError("You are not signed in to Cloudflare. Run `pnpm cf auth login` first.");
	const accounts = login.accounts ?? [];
	const wanted = process.env.CLOUDFLARE_ACCOUNT_ID;
	if (wanted) return accounts.find((account) => account.id === wanted) ?? { id: wanted, name: wanted };
	if (accounts.length === 1) return accounts[0];
	if (accounts.length === 0) throw new SetupError("Set CLOUDFLARE_ACCOUNT_ID to the account to use.");
	if (yes) throw new SetupError("You can use several accounts. Set CLOUDFLARE_ACCOUNT_ID to choose one.");
	console.log("\nWhich Cloudflare account?");
	accounts.forEach((account, index) => console.log(`  ${index + 1}. ${account.name}`));
	const account = accounts[Number(await ask("Number: ")) - 1];
	if (!account) throw new SetupError("That is not one of the numbers.");
	return account;
}

async function deploy(name, account, yes) {
	try {
		execFileSync("docker", ["info"], { stdio: "ignore" });
	} catch {
		throw new SetupError("Docker is not running. The deploy needs it to build the runner image.");
	}

	const existing = getWorker(name, account.id);
	if (existing && !yes) {
		console.log(`\n${account.name} already has a Worker called ${name}. Deploying replaces its code.`);
		console.log("If it is an older cf-actions, read \"Updating\" in the README first: upgrading can stop running jobs.");
		if (!/^y(es)?$/i.test(await ask("Deploy over it? [y/N] "))) throw new SetupError("Nothing was changed.");
	}

	const secrets = existing ? cf(["workers", "secrets", "list", "--worker", name], account.id) : [];
	const args = ["deploy"];
	let directory;
	try {
		if (secrets.some((secret) => secret.name === "ENCRYPTION_KEY")) {
			console.log("\nKeeping the encryption key that is already set.");
		} else {
			console.log("\nThe encryption key protects your GitHub App's credentials. You do not need to keep a copy.");
			const typed = yes ? "" : await ask("Encryption key (press Enter to generate one): ", { hidden: true });
			if (typed && typed.length < 32) throw new SetupError("Use at least 32 characters for the encryption key.");
			directory = mkdtempSync(join(tmpdir(), "cf-actions-"));
			const file = join(directory, "secrets.json");
			writeFileSync(file, JSON.stringify({ ENCRYPTION_KEY: typed || randomBytes(32).toString("hex") }), { mode: 0o600 });
			args.push("--secrets-file", file);
		}
		console.log("\nDeploying. The first deploy builds the runner image, which takes a few minutes.\n");
		const result = spawnSync(CF, args, {
			cwd: ROOT,
			stdio: "inherit",
			shell: process.platform === "win32",
			env: { ...process.env, CLOUDFLARE_ACCOUNT_ID: account.id },
		});
		if (result.status !== 0) throw new SetupError("The deploy failed. Fix the problem above, then run this again.");
	} finally {
		if (directory) rmSync(directory, { recursive: true, force: true });
	}
}

async function protect(worker, account, yes) {
	const hosts = [
		...(worker.subdomain?.enabled ? [new URL(worker.subdomain.url).host] : []),
		...(worker.references?.domains ?? []).map((domain) => domain.hostname).filter(Boolean),
	];
	if (hosts.length === 0) throw new SetupError("This Worker has no workers.dev address or custom domain.");

	let apps;
	try {
		apps = cf(["zero-trust", "access", "applications", "list"], account.id);
	} catch (error) {
		throw new SetupError(
			`Could not read Cloudflare Access: ${error.message}\nIf this account has never used Zero Trust, open https://one.dash.cloudflare.com once to turn it on (there is a free plan), then run this again with --no-deploy.`,
		);
	}

	let include = [];
	if (missingAccessApps({ worker, hosts, apps, include }).some((app) => app.name === worker.name)) {
		console.log("\nWho can open the status and setup pages? Enter email addresses or @domains, separated by commas.");
		const answer = yes ? "" : await ask(`Allow (press Enter for members of ${account.name}): `);
		include = accessRules(answer, account.id);
	}
	const missing = missingAccessApps({ worker, hosts, apps, include });
	for (const app of missing) {
		cf(["zero-trust", "access", "applications", "create", "--body", JSON.stringify(app)], account.id);
		console.log(`Created the Access application "${app.name}".`);
	}
	if (missing.length === 0) console.log("\nCloudflare Access is already set up for this Worker.");
	return hosts[0];
}

async function main() {
	let values;
	try {
		({ values } = parseArgs({
			options: {
				"no-deploy": { type: "boolean", default: false },
				worker: { type: "string" },
				yes: { type: "boolean", default: false },
				help: { type: "boolean", default: false },
			},
		}));
	} catch (error) {
		throw new SetupError(`${error.message}\n\n${USAGE}`);
	}
	if (values.help) return console.log(USAGE);
	if (values.worker && !values["no-deploy"]) {
		throw new SetupError("--worker needs --no-deploy. To deploy under another name, change `name` in cloudflare.config.ts.");
	}
	if (!values.yes && !process.stdin.isTTY) throw new SetupError("This asks questions, so run it in a terminal, or pass --yes.");

	const account = await chooseAccount(values.yes);
	const name = values.worker ?? workerNameFromConfig(readFileSync(join(ROOT, "cloudflare.config.ts"), "utf8"));
	console.log(`Setting up ${name} in ${account.name}.`);
	if (!values["no-deploy"]) await deploy(name, account, values.yes);

	const worker = getWorker(name, account.id);
	if (!worker) throw new SetupError(`There is no Worker called ${name} in ${account.name}.`);
	const host = await protect(worker, account, values.yes);
	console.log(`\nDone. Next, create your GitHub App: https://${host}/setup`);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
	main().catch((error) => {
		console.error(`\n${error instanceof SetupError ? error.message : error.stack}`);
		process.exitCode = 1;
	});
}
