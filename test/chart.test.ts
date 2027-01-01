import { describe, expect, it } from "vitest";
import { axisMax, columnChart, sparkline } from "../src/pages/chart";

describe("axisMax", () => {
	it("picks a round number at or above the highest value", () => {
		expect(axisMax(0.0043)).toBeCloseTo(0.005);
		expect(axisMax(12)).toBe(20);
		expect(axisMax(0)).toBe(1);
		expect(axisMax(45, { steps: [30, 60, 120] })).toBe(60);
	});
	it("keeps half of it whole for counts", () => {
		expect(axisMax(1, { integers: true })).toBe(2);
		expect(axisMax(4, { integers: true })).toBe(6);
		expect(axisMax(0, { integers: true })).toBe(2);
	});
});

describe("columnChart", () => {
	it("tells a missing value from zero, and escapes names in tooltips", () => {
		const { value } = columnChart({
			title: "T",
			format: String,
			series: [{ name: `<b>"x"`, color: "time" }],
			columns: [
				{ label: "a", at: "A", values: [null] },
				{ label: "b", at: "B", values: [3] },
			],
		});
		expect(value).not.toContain("<b>");
		expect(value).toContain("&quot;–&quot;");
		expect(value).toContain("height:60.00%");
	});
});

describe("sparkline", () => {
	it("needs two values to draw a line", () => {
		expect(sparkline([null, 5, null], "x").value).not.toContain("<svg");
		expect(sparkline([1, null, 5], "x").value).toContain("<polyline");
	});
});
