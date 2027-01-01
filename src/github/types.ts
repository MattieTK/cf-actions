/** The subset of GitHub payloads we read. Field names follow GitHub's API. */

export type OwnerType = "Organization" | "User";

export interface WorkflowJobEvent {
	readonly action: "queued" | "waiting" | "in_progress" | "completed" | string;
	readonly workflow_job: {
		readonly id: number;
		readonly run_id: number;
		readonly run_attempt?: number;
		readonly head_branch?: string | null;
		readonly head_sha?: string | null;
		readonly name: string;
		readonly workflow_name?: string | null;
		readonly labels: readonly string[];
		readonly status: string;
		readonly conclusion: string | null;
		readonly runner_name: string | null;
		readonly created_at?: string | null;
		readonly started_at?: string | null;
		readonly completed_at?: string | null;
		readonly html_url?: string | null;
	};
	readonly repository: {
		readonly name: string;
		readonly full_name: string;
		readonly private: boolean;
		readonly owner: { readonly login: string; readonly type: OwnerType | string };
	};
	readonly installation?: { readonly id: number };
}

/** Credentials returned by the App manifest conversion and stored (encrypted) in AppRegistry. */
export interface AppCredentials {
	readonly appId: number;
	readonly slug: string;
	readonly name: string;
	readonly ownerLogin: string;
	readonly ownerType: OwnerType | string;
	readonly htmlUrl: string;
	readonly privateKey: string;
	readonly webhookSecret: string;
}

/** Where a just-in-time runner is registered. */
export type RunnerTarget =
	| { readonly kind: "org"; readonly org: string; readonly installationId: number }
	| { readonly kind: "repo"; readonly owner: string; readonly repo: string; readonly installationId: number };

export interface WebhookDelivery {
	readonly id: number;
	readonly guid: string;
	readonly delivered_at: string;
	readonly redelivery: boolean;
	readonly status_code: number;
	readonly event: string;
	readonly action: string | null;
}

/** The parts of a workflow run we read. */
export interface WorkflowRun {
	readonly id: number;
	readonly name: string | null;
	readonly display_title: string;
	readonly event: string;
	readonly status: string | null;
	readonly conclusion: string | null;
	readonly head_branch: string | null;
	readonly head_sha: string;
	readonly run_attempt?: number;
	readonly created_at: string;
	readonly run_started_at?: string;
	readonly updated_at: string;
	/** Empty for pull requests from forks. */
	readonly pull_requests: readonly { readonly number: number }[] | null;
}

export interface WorkflowStep {
	readonly number: number;
	readonly name: string;
	readonly status: string;
	readonly conclusion: string | null;
	readonly started_at?: string | null;
	readonly completed_at?: string | null;
}

/** A job as GitHub's REST API returns it. */
export interface WorkflowJob {
	readonly id: number;
	readonly run_id: number;
	readonly run_attempt?: number;
	readonly name: string;
	readonly workflow_name?: string | null;
	readonly head_branch?: string | null;
	readonly head_sha?: string;
	readonly labels: readonly string[];
	readonly status: string;
	readonly conclusion: string | null;
	readonly created_at?: string;
	readonly started_at: string | null;
	readonly completed_at: string | null;
	readonly runner_name: string | null;
	readonly steps?: readonly WorkflowStep[];
}
