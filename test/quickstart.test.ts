import { describe, expect, it } from "vitest";
import {
	chooseAccount,
	deployCommand,
	extractJson,
	findWorkerUrl,
	nextSteps,
	parseArgs,
	parseDeployedSecrets,
	parseJsonc,
	parseWhoami,
	planSecrets,
	secretsFileContent,
} from "../scripts/quickstart-lib.mjs";

describe("quickstart arguments", () => {
	it("defaults to cf and passes everything after -- to the deploy command", () => {
		expect(parseArgs([])).toMatchObject({ tool: "cf", check: false, deployArgs: [] });
		expect(parseArgs(["--wrangler", "--check", "--", "--containers-rollout=none"])).toMatchObject({
			tool: "wrangler",
			check: true,
			deployArgs: ["--containers-rollout=none"],
		});
	});

	it("reads the account in both forms and rejects a missing value or unknown option", () => {
		expect(parseArgs(["--account", "abc"]).account).toBe("abc");
		expect(parseArgs(["--account=abc"]).account).toBe("abc");
		expect(() => parseArgs(["--account"])).toThrow("--account needs an account ID");
		expect(() => parseArgs(["--account", "--check"])).toThrow("--account needs an account ID");
		expect(() => parseArgs(["--nope"])).toThrow("Unknown option --nope");
	});
});

describe("reading CLI output", () => {
	it("parses JSON with comments without touching // inside strings", () => {
		expect(parseJsonc('// top\n{ "name": "cf-actions", /* inline */ "url": "https://example.com" }')).toEqual({
			name: "cf-actions",
			url: "https://example.com",
		});
	});

	it("finds the JSON inside surrounding notices", () => {
		expect(extractJson('notice\n{ "a": [1, 2] }\ntrailer')).toEqual({ a: [1, 2] });
		expect(extractJson('warning\n[ { "name": "X" } ]')).toEqual([{ name: "X" }]);
		expect(extractJson("no json here")).toBeUndefined();
		expect(extractJson("{ broken")).toBeUndefined();
	});

	it("normalises the two whoami formats", () => {
		const accounts = [{ id: "a1", name: "Personal" }];
		expect(parseWhoami("cf", JSON.stringify({ authenticated: true, tokenValid: true, accounts }))).toEqual({
			loggedIn: true,
			accounts,
		});
		expect(parseWhoami("cf", JSON.stringify({ authenticated: true, tokenValid: false, accounts })).loggedIn).toBe(false);
		expect(parseWhoami("wrangler", JSON.stringify({ loggedIn: true, accounts })).loggedIn).toBe(true);
		expect(parseWhoami("wrangler", "You are not authenticated. Please run `wrangler login`.")).toEqual({
			loggedIn: false,
			accounts: [],
		});
	});

	it("tells a missing Worker from one with secrets and from an unreadable answer", () => {
		expect(parseDeployedSecrets(1, "APIError\n[10007] This Worker does not exist on your account.")).toBe("absent");
		expect(parseDeployedSecrets(0, '[{"name":"ADMIN_TOKEN","type":"secret_text"}]')).toEqual(["ADMIN_TOKEN"]);
		expect(parseDeployedSecrets(0, "[]")).toEqual([]);
		expect(parseDeployedSecrets(1, "Authentication error [code: 10000]")).toBeUndefined();
		expect(parseDeployedSecrets(0, "unexpected")).toBeUndefined();
	});

	it("finds the workers.dev URL of this Worker only", () => {
		const output = "Uploaded cf-actions (3.1 sec)\n  https://cf-actions.example-team.workers.dev\nDone";
		expect(findWorkerUrl(output, "cf-actions")).toBe("https://cf-actions.example-team.workers.dev");
		expect(findWorkerUrl("https://other.example-team.workers.dev", "cf-actions")).toBeUndefined();
	});
});

describe("choosing an account", () => {
	const accounts = [
		{ id: "a1", name: "Personal" },
		{ id: "a2", name: "Work" },
	];

	it("uses the requested account, or the only one, and otherwise asks", () => {
		expect(chooseAccount("a9", accounts)).toEqual({ id: "a9" });
		expect(chooseAccount(undefined, [accounts[0]!])).toEqual({ id: "a1" });
		expect(chooseAccount(undefined, accounts)).toEqual({ choose: accounts });
		expect(chooseAccount(undefined, [])).toEqual({ id: undefined });
	});
});

describe("planning secrets", () => {
	it("generates secrets only for a Worker that has none", () => {
		expect(planSecrets({ fileExists: false, deployed: "absent" })).toEqual({ action: "generate" });
		expect(planSecrets({ fileExists: false, deployed: [] })).toEqual({ action: "generate" });
	});

	it("uploads an existing file when the Worker is missing a secret", () => {
		expect(planSecrets({ fileExists: true, deployed: "absent" })).toEqual({ action: "upload" });
		expect(planSecrets({ fileExists: true, deployed: ["ENCRYPTION_KEY"] })).toEqual({ action: "upload" });
	});

	it("never replaces the secrets of a Worker that has both, even when a file exists", () => {
		const deployed = ["ADMIN_TOKEN", "ENCRYPTION_KEY"];
		expect(planSecrets({ fileExists: true, deployed })).toEqual({ action: "keep" });
		expect(planSecrets({ fileExists: false, deployed })).toEqual({ action: "keep" });
	});

	it("refuses to generate a new ENCRYPTION_KEY over an existing one", () => {
		expect(planSecrets({ fileExists: false, deployed: ["ENCRYPTION_KEY"] }).action).toBe("fail");
	});

	it("stops when it cannot tell what the Worker has", () => {
		expect(planSecrets({ fileExists: false, deployed: undefined }).action).toBe("fail");
	});
});

describe("deploying", () => {
	it("builds the same deploy command for both tools", () => {
		expect(deployCommand("cf", { secretsFile: ".cf-actions-secrets" })).toEqual({
			bin: "cf",
			args: ["deploy", "--secrets-file", ".cf-actions-secrets"],
		});
		expect(deployCommand("wrangler", { secretsFile: undefined, extraArgs: ["--dry-run"] })).toEqual({
			bin: "wrangler",
			args: ["deploy", "--dry-run"],
		});
	});

	it("writes the secrets file in .env format", () => {
		expect(secretsFileContent("aa", "bb")).toBe("ADMIN_TOKEN=aa\nENCRYPTION_KEY=bb\n");
	});

	it("points at the secrets file only when this run used it", () => {
		const url = "https://cf-actions.example-team.workers.dev";
		const fresh = nextSteps({ url, secretsFile: ".cf-actions-secrets", secretsAction: "generate" });
		expect(fresh).toContain(`${url}/setup`);
		expect(fresh).toContain("the ADMIN_TOKEN value in .cf-actions-secrets");
		expect(nextSteps({ url, secretsFile: ".cf-actions-secrets", secretsAction: "keep" })).toContain(
			"the ADMIN_TOKEN you set when you first deployed",
		);
	});
});
