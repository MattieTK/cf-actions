// Pure helpers for scripts/quickstart.mjs, kept free of I/O so they can be unit tested.

export const SECRET_NAMES = ["ADMIN_TOKEN", "ENCRYPTION_KEY"];

export const USAGE = `Usage: pnpm quickstart [options] [-- <extra deploy arguments>]

Deploys cf-actions to your Cloudflare account and tells you what to do next. Safe to run again:
it never replaces the secrets of a Worker that already has them.

Options
  --cf            Deploy with the cf CLI (default)
  --wrangler      Deploy with Wrangler
  --account <id>  Cloudflare account ID (default: CLOUDFLARE_ACCOUNT_ID, or your only account)
  --check         Check the prerequisites and the current deployment, then stop
  -h, --help      Show this help
`;

/** Parses the script's arguments. Everything after `--` is passed to the deploy command. */
export function parseArgs(argv) {
	const options = { tool: "cf", check: false, help: false, account: undefined, deployArgs: [] };
	for (let index = 0; index < argv.length; index++) {
		const arg = argv[index];
		if (arg === "--") {
			options.deployArgs = argv.slice(index + 1);
			break;
		}
		if (arg === "--cf") options.tool = "cf";
		else if (arg === "--wrangler") options.tool = "wrangler";
		else if (arg === "--check") options.check = true;
		else if (arg === "-h" || arg === "--help") options.help = true;
		else if (arg === "--account") {
			const value = argv[++index];
			if (!value || value.startsWith("-")) throw new Error("--account needs an account ID");
			options.account = value;
		} else if (arg.startsWith("--account=")) options.account = arg.slice("--account=".length);
		else throw new Error(`Unknown option ${arg}`);
	}
	return options;
}

/** Reads JSON with comments, keeping `//` inside strings. */
export function parseJsonc(text) {
	return JSON.parse(text.replace(/("(?:[^"\\]|\\.)*")|\/\/.*$|\/\*[\s\S]*?\*\//gm, "$1"));
}

/** Both CLIs can print notices around their JSON, so take the outermost object or array. */
export function extractJson(output) {
	const starts = [output.indexOf("{"), output.indexOf("[")].filter((position) => position >= 0);
	if (starts.length === 0) return undefined;
	const start = Math.min(...starts);
	const end = output.lastIndexOf(output[start] === "{" ? "}" : "]");
	if (end <= start) return undefined;
	try {
		return JSON.parse(output.slice(start, end + 1));
	} catch {
		return undefined;
	}
}

/** Normalises `cf auth whoami` and `wrangler whoami --json` into one shape. */
export function parseWhoami(tool, output) {
	const data = extractJson(output);
	if (!data || typeof data !== "object") return { loggedIn: false, accounts: [] };
	const loggedIn = tool === "cf" ? data.authenticated === true && data.tokenValid !== false : data.loggedIn === true;
	const accounts = Array.isArray(data.accounts)
		? data.accounts.map((account) => ({ id: String(account.id), name: String(account.name ?? account.id) }))
		: [];
	return { loggedIn, accounts };
}

/**
 * Which account to deploy to. Returns `{ id }`, or `{ choose }` with the accounts to pick from
 * when more than one is reachable and none was named.
 */
export function chooseAccount(requested, accounts) {
	if (requested) return { id: requested };
	if (accounts.length === 1) return { id: accounts[0].id };
	if (accounts.length === 0) return { id: undefined };
	return { choose: accounts };
}

/**
 * Reads the secret names of the deployed Worker from a secrets-list command. Returns the names,
 * `"absent"` when the Worker does not exist yet, or `undefined` when the output is neither.
 */
export function parseDeployedSecrets(exitCode, output) {
	// 10007 is the API's "This Worker does not exist on your account".
	if (/\b10007\b|does not exist/i.test(output)) return "absent";
	if (exitCode !== 0) return undefined;
	const data = extractJson(output);
	if (!Array.isArray(data)) return undefined;
	return data.map((secret) => String(secret.name));
}

/**
 * Decides what to do about secrets. ENCRYPTION_KEY encrypts the stored GitHub App credentials, so
 * a key the Worker already has must never be replaced by a newly generated one.
 */
export function planSecrets({ fileExists, deployed }) {
	if (deployed === undefined) {
		return { action: "fail", reason: "Could not tell whether the Worker already has secrets." };
	}
	const names = deployed === "absent" ? [] : deployed;
	if (SECRET_NAMES.every((name) => names.includes(name))) return { action: "keep" };
	if (fileExists) return { action: "upload" };
	if (names.includes("ENCRYPTION_KEY")) {
		return {
			action: "fail",
			reason:
				"The Worker has an ENCRYPTION_KEY but no ADMIN_TOKEN, and there is no secrets file. " +
				"Set ADMIN_TOKEN yourself rather than generating a new ENCRYPTION_KEY.",
		};
	}
	return { action: "generate" };
}

export function secretsFileContent(adminToken, encryptionKey) {
	return `ADMIN_TOKEN=${adminToken}\nENCRYPTION_KEY=${encryptionKey}\n`;
}

/** Finds the Worker's workers.dev URL in deploy output. */
export function findWorkerUrl(output, workerName) {
	const escaped = workerName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	const match = new RegExp(`https://${escaped}\\.[a-z0-9-]+\\.workers\\.dev`, "i").exec(output);
	return match ? match[0] : undefined;
}

export function deployCommand(tool, { secretsFile, extraArgs = [] }) {
	const args = ["deploy"];
	if (secretsFile) args.push("--secrets-file", secretsFile);
	return { bin: tool, args: [...args, ...extraArgs] };
}

export function nextSteps({ url, secretsFile, secretsAction }) {
	const password =
		secretsAction === "keep"
			? "the ADMIN_TOKEN you set when you first deployed"
			: `the ADMIN_TOKEN value in ${secretsFile}`;
	return [
		`1. Open ${url}/setup`,
		`   Sign in with any username. The password is ${password}.`,
		"2. Create the GitHub App for your account or organisation, then install it on the",
		"   private repositories whose jobs should run on Cloudflare.",
		"3. In those repositories, change the jobs you want to move:",
		"     runs-on: cf-2cpu   # or cf-1cpu, cf-4cpu",
		"4. Check it end to end: copy examples/smoke-test.yml into a repository's",
		"   .github/workflows/ and run it from the Actions tab.",
		`5. Watch launches and costs on the status page: ${url}/`,
	].join("\n");
}
