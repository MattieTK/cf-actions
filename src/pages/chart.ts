import { type RawHtml, html, raw } from "../html";

/** Column charts in plain HTML, so text keeps its size at any width. The page's script adds tooltips. */

export interface Series {
	readonly name: string;
	/** Names a --s-* colour in the stylesheet. */
	readonly color: string;
}

export interface Column {
	/** For the axis. */
	readonly label: string;
	/** For the tooltip. */
	readonly at: string;
	/** One per series. Null is no data, as opposed to zero. */
	readonly values: readonly (number | null)[];
	/** Further lines for the tooltip. */
	readonly extra?: readonly (readonly [string, string])[];
}

export interface ChartOptions {
	readonly title: string;
	readonly series: readonly Series[];
	readonly columns: readonly Column[];
	readonly stacked?: boolean;
	readonly format: (value: number) => string;
	/** For axis labels, when they should be shorter. */
	readonly formatTick?: (value: number) => string;
	/** Axis maximums to choose from, smallest first. Without it: 1, 2 or 5 times a power of ten. */
	readonly steps?: readonly number[];
	readonly integers?: boolean;
}

export function axisMax(highest: number, options: Pick<ChartOptions, "steps" | "integers"> = {}): number {
	if (highest <= 0) return options.integers ? 2 : (options.steps?.[0] ?? 1);
	const step = options.steps?.find((candidate) => candidate >= highest);
	if (step) return step;
	const power = 10 ** Math.floor(Math.log10(highest));
	const nice = [1, 2, 5, 10].map((factor) => factor * power).find((candidate) => candidate >= highest * (1 - 1e-9))!;
	// Half of the maximum is labelled too, so it has to be a whole number.
	return options.integers ? Math.max(2, nice % 2 === 0 ? nice : nice + 1) : nice;
}

const percent = (value: number, max: number) => `${((value / max) * 100).toFixed(2)}%`;

export function columnChart(options: ChartOptions): RawHtml {
	const { title, series, columns, stacked, format, formatTick = format } = options;
	const totals = columns.map(({ values }) =>
		stacked ? values.reduce<number>((sum, value) => sum + (value ?? 0), 0) : Math.max(0, ...values.map((value) => value ?? 0)),
	);
	const max = axisMax(Math.max(0, ...totals), options);
	// About five labels fit at any width.
	const every = Math.ceil(columns.length / 5);
	return html`<figure class="card chart" tabindex="0" aria-label="${title}. Use the left and right arrow keys to read each value.">
<figcaption>${title}<div class="legend">${series.length > 1 ? series.map((s) => html`<span><i class="key" style="background:var(--s-${s.color})"></i>${s.name}</span>`) : ""}</div></figcaption>
<div class="plot">
${[1, 0.5, 0].map((share) => html`<div class="tick" style="bottom:${share * 100}%${share === 0 ? ";border:0" : ""}"><span>${formatTick(max * share)}</span></div>`)}
<div class="cols">${columns.map((column, i) => {
		const tip = JSON.stringify({
			at: column.at,
			rows: [
				...series.map((s, n) => [s.name, column.values[n] == null ? "–" : format(column.values[n]), s.color]),
				...(column.extra ?? []),
			],
		});
		const bars = stacked
			? totals[i]! > 0
				? html`<div class="bar" style="height:${percent(totals[i]!, max)}">${series.map((s, n) =>
						column.values[n] ? html`<i style="flex:${column.values[n]};background:var(--s-${s.color})"></i>` : "",
					)}</div>`
				: ""
			: series.map((s, n) =>
					column.values[n] ? html`<div class="bar" style="height:${percent(column.values[n], max)};background:var(--s-${s.color})"></div>` : html`<div style="flex:1;max-width:24px"></div>`,
				);
		return html`<div class="col" data-tip="${tip}">${bars}${i % every === 0 ? html`<span class="x">${column.label}</span>` : ""}</div>`;
	})}</div></div></figure>`;
}

/** A small line for a table row. Periods without a value are skipped. */
export function sparkline(values: readonly (number | null)[], label: string): RawHtml {
	const points = values.flatMap((value, i) => (value === null ? [] : [{ x: i, y: value }]));
	if (points.length < 2) return html`<span class="muted">–</span>`;
	const max = Math.max(...points.map((point) => point.y)) || 1;
	const at = points.map(({ x, y }) => [2 + (x / (values.length - 1)) * 80, 20 - (y / max) * 18] as const);
	const [lastX, lastY] = at.at(-1)!;
	return raw(
		html`<svg class="spark" viewBox="0 0 84 22" role="img" aria-label="${label}"><polyline points="${at
			.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`)
			.join(" ")}" fill="none" stroke="var(--muted)" stroke-width="1.5" stroke-linejoin="round" stroke-linecap="round"/><circle cx="${lastX.toFixed(1)}" cy="${lastY.toFixed(1)}" r="2.2" fill="var(--s-time)"/></svg>`.value,
	);
}
