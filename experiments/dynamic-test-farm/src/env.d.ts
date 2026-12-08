declare module "*.txt" {
	const text: string;
	export default text;
}

declare namespace Cloudflare {
	interface Env {
		SHARD_RUNNER: DurableObjectNamespace<import("./farm").ShardRunner>;
	}
}
