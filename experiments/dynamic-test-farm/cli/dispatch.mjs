// Sends shards to the farm and collects one outcome per shard.

function headers(token) {
	return { Authorization: `Bearer ${token}`, "Content-Type": "application/json" };
}

function query({ via, hint, runId, limit }) {
	const params = new URLSearchParams({ via, run: runId });
	if (hint) params.set("hint", hint);
	if (limit) params.set("limit", String(limit));
	return params.toString();
}

/** One HTTP request per shard, all in flight together (up to `concurrency`). */
async function dispatchPerRequest(shards, options) {
	const outcomes = new Array(shards.length);
	let next = 0;
	const worker = async () => {
		while (next < shards.length) {
			const index = next++;
			const shard = shards[index];
			const started = performance.now();
			try {
				const response = await fetch(`${options.url}/run?${query(options)}`, {
					method: "POST",
					headers: headers(options.token),
					body: JSON.stringify({ id: shard.id, code: shard.code }),
				});
				const text = await response.text();
				outcomes[index] = response.ok
					? JSON.parse(text)
					: { id: shard.id, ok: false, error: `HTTP ${response.status}: ${text.slice(0, 300)}` };
			} catch (error) {
				outcomes[index] = { id: shard.id, ok: false, error: String(error.cause?.message ?? error.message ?? error) };
			}
			outcomes[index].clientMs = Math.round(performance.now() - started);
		}
	};
	await Promise.all(Array.from({ length: Math.min(options.concurrency || shards.length, shards.length) }, worker));
	return outcomes;
}

/** One request carrying every shard. The farm fans out and streams outcomes back as NDJSON. */
async function dispatchBatch(shards, options) {
	const started = performance.now();
	const response = await fetch(`${options.url}/batch?${query(options)}`, {
		method: "POST",
		headers: headers(options.token),
		body: JSON.stringify({ shards: shards.map(({ id, code }) => ({ id, code })) }),
	});
	if (!response.ok) throw new Error(`farm answered HTTP ${response.status}: ${(await response.text()).slice(0, 300)}`);
	const byId = new Map();
	let buffered = "";
	const decoder = new TextDecoder();
	for await (const chunk of response.body) {
		buffered += decoder.decode(chunk, { stream: true });
		let newline;
		while ((newline = buffered.indexOf("\n")) >= 0) {
			const outcome = JSON.parse(buffered.slice(0, newline));
			outcome.clientMs = Math.round(performance.now() - started);
			byId.set(outcome.id, outcome);
			buffered = buffered.slice(newline + 1);
		}
	}
	return shards.map((shard) => byId.get(shard.id) ?? { id: shard.id, ok: false, error: "no result returned" });
}

export function dispatch(shards, options) {
	return options.transport === "batch" ? dispatchBatch(shards, options) : dispatchPerRequest(shards, options);
}
