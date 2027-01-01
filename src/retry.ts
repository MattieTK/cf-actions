import { type AppEnv, ledgerStub, pickLaunchRequest, runnerStub } from "./launch";
import { githubFor } from "./runs";

export type RetryOutcome = "started" | "still-waiting" | "not-queued" | "not-needed";

/** Tries a waiting or given-up launch now, rather than when the backstop next would. */
export async function retryLaunch(env: AppEnv, runnerName: string): Promise<RetryOutcome> {
	const ledger = ledgerStub(env);
	const record = await ledger.get(runnerName);
	if (record?.status !== "pending" && record?.status !== "failed") return "not-needed";

	// The job may have been cancelled or expired since. Its runner would start and find no work.
	const job = await (await githubFor(env, record.appId)).getJob(record, record.jobId);
	if (record.status === "failed" && !(await ledger.requeueFailed(runnerName))) return "not-needed";
	if (job?.status !== "queued") {
		await ledger.cancelPending(runnerName, `job is no longer queued (${job?.status ?? "gone"})`);
		return "not-queued";
	}
	const outcome = await runnerStub(env, record.jobId).launch(pickLaunchRequest(record));
	return outcome === "started" || outcome === "already-started" ? "started" : "still-waiting";
}
