export function formatUsd(value: number): string {
	const magnitude = Math.abs(value);
	return `${value < 0 ? "-" : ""}$${magnitude.toFixed(magnitude < 0.1 && magnitude > 0 ? 4 : 2)}`;
}

export function formatDuration(seconds: number): string {
	const total = Math.round(seconds);
	if (total <= 0) return "–";
	const hours = Math.floor(total / 3600);
	const minutes = Math.floor((total % 3600) / 60);
	if (hours > 0) return `${hours}h ${minutes}m`;
	return minutes > 0 ? `${minutes}m ${total % 60}s` : `${total}s`;
}

export function formatPercent(share: number): string {
	const percent = share * 100;
	// Never round a failure away: 99.96% is not 100%.
	if (percent > 99 && percent < 100) return `${(Math.floor(percent * 10) / 10).toFixed(1)}%`;
	return `${Math.round(percent)}%`;
}

const EVENT_LABELS: Record<string, string> = {
	push: "Push",
	pull_request: "Pull request",
	pull_request_target: "Pull request",
	merge_group: "Merge queue",
	schedule: "Schedule",
	workflow_dispatch: "Manual",
	repository_dispatch: "API",
};

export function formatEvent(event: string): string {
	return EVENT_LABELS[event] ?? event.replaceAll("_", " ").replace(/^./, (first) => first.toUpperCase());
}
