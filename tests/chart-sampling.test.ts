import { describe, expect, it } from "vitest";
import { createChartSampler, renderedSelection, viewportPointBudget } from "../src/components/charts/chartSampling";
import { sampleSeries, type OrderedPoints } from "../src/components/charts/seriesSampling";
import { resolveChartSampling } from "../src/config/hyperpbiConfig";

const settings = resolveChartSampling({ version: "1.0" });
const hour = 3_600_000;
const epoch = Date.UTC(2026, 0, 1);
const gap = 110;
const createSeries = (count: number, offset = 0) => {
    const data = new Float64Array(count * 2);
    for (let index = 0; index < count; index++) {
        data[2 * index] = epoch + index * hour;
        data[2 * index + 1] = index === gap ? NaN : index === 257 ? 1_000 : index === 357 ? -1_000 : (index % 101) + offset;
    }
    return data;
};
function option(count: number, series = 1) {
    return { xAxis: { type: "time" }, yAxis: { min: 0 }, legend: { data: Array.from({ length: series }, (_, i) => `Facility ${i + 1}`) },
        series: Array.from({ length: series }, (_, index) => ({
            id: String(index), name: `Facility ${index + 1}`, type: "line", itemStyle: { color: `color${index}` }, data: createSeries(count, index),
        })),
    };
}

describe("render-only chart sampling", () => {
    it.each([["minmax", 10_000], ["lttb", 10_000]] as const)("preserves gaps, endpoints and extrema with %s", (algorithm, count) => {
        const full = option(count);
        const sample = createChartSampler(full)!({ ...settings, algorithm }, 500);
        const kept = sample.indices![0];
        expect(kept[0]).toBe(0);
        expect(kept.at(-1)).toBe(count - 1);
        expect(kept).toEqual([...new Set(kept)].sort((a, b) => a - b));
        expect(kept).toEqual(expect.arrayContaining([gap - 1, gap, gap + 1, 257, 357]));
        expect(sample.renderedPoints).toBeLessThanOrEqual(500);
        const output = (sample.option.series as typeof full.series)[0].data;
        expect([...output].every((value, index) => Object.is(value, full.series[0].data[2 * kept[index >>> 1] + index % 2]))).toBe(true);
        expect(full.series[0].data.length).toBe(count * 2);
    });

    it.each([10_000, 100_000, 300_000, 1_000_000])("splits a shared budget across a %i-point pressure plot", count => {
        const facilities = 52;
        const full = option(Math.floor(count / facilities), facilities);
        full.series[0].data = createSeries(Math.floor(count / facilities) + count % facilities);
        const sampled = createChartSampler(full)!(settings, 3_500);
        expect(sampled.inputPoints).toBe(count);
        expect(sampled.renderedPoints).toBeLessThanOrEqual(3_500);
        expect(sampled.renderedPoints).toBeGreaterThan(2_500);
        expect(sampled.option.legend).toBe(full.legend);
        expect(sampled.option.yAxis).toBe(full.yAxis);
        expect((sampled.option.series as typeof full.series).every((item, index) =>
            item.id === full.series[index].id && item.itemStyle === full.series[index].itemStyle)).toBe(true);
        expect(sampled.indices?.every((points, index) => points[0] === 0 && points.at(-1) === full.series[index].data.length / 2 - 1)).toBe(true);
    });

    it("gives a real source row more resolution after a zoom and pins selections through resize", () => {
        const source = option(10_000, 4);
        const sample = createChartSampler(source)!;
        const full = sample(settings, 1_000);
        const zoom = { startValue: epoch + 400 * hour, endValue: epoch + 490 * hour };
        const focused = sample(settings, 1_000, zoom);
        expect(focused.indices![0].filter(index => index >= 400 && index <= 490)).toHaveLength(91);
        expect(sample(settings, 1_000, zoom).cacheHit).toBe(true);
        expect(sample(settings, 1_000, zoom).option).toBe(focused.option);
        expect(sample({ ...settings, resampleOnZoom: false }, 1_000, zoom).option).toBe(full.option);
        const target = { seriesIndex: 2, dataIndex: 143 };
        const resized = sample(settings, viewportPointBudget(260, 3_500), zoom, [target]);
        const marker = renderedSelection(resized, target);
        expect(resized.indices![2][marker.dataIndex]).toBe(target.dataIndex);
        expect(resized.renderedPoints).toBeLessThan(full.renderedPoints);
    });

    it("preserves all mandatory gaps when they cost more than the target", () => {
        const values = [1, NaN, 3, NaN, 2, NaN, 5, NaN, NaN];
        const points: OrderedPoints = { count: values.length, x: index => index, y: index => values[index] };
        expect(sampleSeries(points, 0, values.length, 4, "minmax")).toEqual(values.map((_, index) => index));
    });

    it("preserves original behavior when disabled, under budget, stacked, or explicitly sampled by ECharts", () => {
        const source = option(800);
        const sample = createChartSampler(source)!;
        expect(sample(settings, 1_000).option).toBe(source);
        expect(sample({ ...settings, algorithm: "disabled" }, 200).option).toBe(source);
        expect(createChartSampler({ ...source, brush: {} })).toBeUndefined();
        expect(createChartSampler({ ...source, dataZoom: [{ type: "inside", yAxisIndex: 0 }] })).toBeUndefined();
        expect(createChartSampler({ ...source, series: [{ ...source.series[0], stack: "Total" }] })).toBeUndefined();
        expect(createChartSampler({ ...source, series: [{ ...source.series[0], sampling: "lttb" }] })).toBeUndefined();
    });

    it("keeps categorical axis labels and restores the scalar shape expected by authored tooltips", () => {
        const categories = Array.from({ length: 200 }, (_, index) => `Hour ${index}`);
        const source = { xAxis: { type: "category", data: categories }, tooltip: { formatter: "{b}: {c}" },
            series: [{ type: "line", data: categories.map((_, index) => index) }] };
        const sampled = createChartSampler(source)!(settings, 100);
        const tooltip = sampled.option.tooltip as { formatter: (param: unknown) => string };
        expect(sampled.option.xAxis).toBe(source.xAxis);
        expect(tooltip.formatter({ name: "Hour 19", value: [19, 19], $vars: ["seriesName", "name", "value"] })).toBe("Hour 19: 19");
    });
});
