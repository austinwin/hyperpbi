import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { advancedAdapter } from "../src/components/charts/adapters/existingAdapters";
import { DynamicLegend } from "../src/components/charts/dynamicLegend";
import { layoutDynamicChart, type DynamicEChartOption } from "../src/components/charts/dynamicChartLayout";
import { applyChartStyle } from "../src/components/charts/chartStyle";
import { createRuntimeSettings } from "../src/runtime/runtimeSettings";
import { parseCsvText } from "../src/data/fileImport";
import { evaluateDatasets } from "../src/data/datasets";
import { prepareSpecification } from "../src/schema/prepareSpecification";
import { validateV2Schema } from "../src/schema/validateV2Schema";
import type { DataRow } from "../src/data/normalizeData";
import type { AdvancedChartComponent, TabsComponent } from "../src/schema/hyperpbiSchema";

const hour = 3_600_000;
const start = Date.UTC(2026, 0, 28);
const component: AdvancedChartComponent = {
    type: "advancedChart", id: "pressure",
    seriesBy: { field: "plant", x: "hourDateTime", y: "averagePressure", type: "line", gapAfter: hour },
    options: { xAxis: { type: "time" }, yAxis: { min: 0 }, useUTC: true },
};
const reading = (plant: DataRow["plant"], offset: number, averagePressure: DataRow["averagePressure"]): DataRow =>
    ({ plant, hourDateTime: start + offset * hour, averagePressure });

function build(rows: DataRow[], chart = component, buildBindings = false) {
    const lineage = vi.fn(row => [rows.indexOf(row)]);
    const result = advancedAdapter.build(chart, rows, {
        theme: createRuntimeSettings().theme, sourceRows: rows, sourceRowKeys: [], sourceIndex: new Map(),
        sourceIndicesForRow: lineage, buildBindings,
    });
    return { result, option: result.option as DynamicEChartOption, lineage };
}

describe("advancedChart seriesBy", () => {
    it.each([1, 4, 6, 7, 52])("builds %i series and matching native legend items", count => {
        const rows = Array.from({ length: count }, (_, index) => reading(`Facility ${index + 1}`, 0, index));
        const { option } = build(rows);
        expect(option.series).toHaveLength(count);
        expect(option.legend.data).toEqual(rows.map(row => row.plant));
        expect(option.legend.type).toBe("scroll");
    });

    it("uses only active categories, discovers new categories, and keeps stable series colors", () => {
        const rows = [reading("Intake", 0, 20), reading("West", 0, 31), reading("Invalid", 0, NaN)];
        const before = build(rows).option;
        const filtered = build([rows[1], reading("New", 0, 42)]).option;
        expect(before.legend.data).toEqual(["Intake", "West"]);
        expect(filtered.legend.data).toEqual(["West", "New"]);
        expect(filtered.series[0]).toEqual(before.series[1]);
        expect(build([]).option).toMatchObject({ series: [], legend: { data: [] } });
    });

    it("preserves zero and gaps, ignores invalid categories and timestamps, and maps sorted points to their actual lineage", () => {
        const rows = [
            reading("Intake", 8, "21.5"), reading("Intake", 0, 0), reading("Intake", 1, null),
            reading("Intake", 2, " "), reading("Intake", 3, "invalid"), reading("Intake", 4, false),
            reading("Invalid", 9, Infinity), reading(null, 9, 40), { ...reading("Invalid", 9, 30), hourDateTime: "invalid" },
        ];
        const { option, result, lineage } = build(rows, component, true);
        expect(option.legend.data).toEqual(["Intake"]);
        expect(option.series[0].data).toEqual([0, 1, 2, 3, 4, 5, 8].map((offset, index) =>
            [start + offset * hour, index === 0 ? 0 : index === 6 ? 21.5 : null]));
        expect(lineage).not.toHaveBeenCalled();
        expect(result.bindingAt?.(0, 1)).toBeUndefined();
        expect(result.bindingAt?.(0, 6)).toMatchObject({ sourceRowIndices: [0], field: "plant", value: "Intake", xValue: start + 8 * hour });
        expect(lineage).toHaveBeenCalledTimes(1);
        const tooltip = option.tooltip.formatter as (params: unknown) => string;
        const content = tooltip([{ seriesName: "Intake", value: [start, 0] }, { seriesName: "Invalid", value: [start, NaN] }]);
        expect(content).toContain("Intake: 0");
        expect(content).toContain("2026");
        expect(content).not.toMatch(/Invalid|<br/);
    });

    it.each(["line", "area", "bar", "scatter"] as const)("supports %s and merges shared settings and typed overrides", type => {
        const { option } = build([reading("Intake", 0, 20), reading("West", 0, 30)], {
            ...component, seriesBy: {
                ...component.seriesBy!, type, series: { showSymbol: false, lineStyle: { width: 3 } },
                overrides: [{ value: "Intake", series: { lineStyle: { type: "dashed" }, itemStyle: { color: "#2b8492" } } }],
            },
        });
        expect(option.series[0]).toMatchObject({
            type: type === "area" ? "line" : type, showSymbol: false, itemStyle: { color: "#2b8492" },
            lineStyle: { width: 3, type: "dashed" },
        });
        if (type === "area") expect(option.series[0].areaStyle).toBeDefined();
    });

    it.each([10_000, 30_000, 100_000, 300_000])("retains all %i readings and creates no passive lineage", count => {
        const names = Array.from({ length: 52 }, (_, index) => `Facility ${index + 1}`);
        const rows = Array.from({ length: count }, (_, index) =>
            reading(names[index % names.length], Math.floor(index / names.length), index % 103));
        const { option, result, lineage } = build(rows);
        expect(option.series).toHaveLength(52);
        expect(option.series.reduce((total, series) => total + (series.data instanceof Float64Array ? series.data.length / 2 : (series.data as unknown[]).length), 0)).toBe(count);
        expect(result.bindings).toEqual([]);
        expect(lineage).not.toHaveBeenCalled();
    });

    it("packs large numeric plots without turning zero or null into another value", () => {
        const rows = [reading("Intake", 0, 0), reading("Intake", 1, null),
            ...Array.from({ length: 29_998 }, (_, index) => reading("Intake", index + 3, 25))];
        const { option, result, lineage } = build(rows, component, true);
        const packed = option.series[0].data as Float64Array;
        expect(packed).toBeInstanceOf(Float64Array);
        expect([...packed.slice(0, 8)]).toEqual([start, 0, start + hour, NaN, start + 2 * hour, NaN, start + 3 * hour, 25]);
        expect(lineage).not.toHaveBeenCalled();
        expect(result.bindingAt?.(0, 3)).toMatchObject({ sourceRowIndices: [2], xValue: start + 3 * hour });
    });

    it("handles sparse categorical X without constructing a dense cross product", () => {
        const rows = ["a", "b", "c"].map((x, index) => ({ plant: index === 1 ? "West" : "Intake", x, averagePressure: index }));
        const { option } = build(rows, { ...component, seriesBy: { ...component.seriesBy!, x: "x" }, options: {} });
        expect(option.xAxis).toMatchObject({ data: ["a", "b", "c"] });
        expect(option.series[0].data).toEqual([[0, 0], [1, null], [2, 2]]);
    });

    it("keeps legacy static options and their chart row-limit warning", () => {
        const chart: AdvancedChartComponent = {
            type: "advancedChart", id: "legacy", maxDataRows: 1, category: "plant",
            options: { xAxis: { type: "time" }, yAxis: { min: 0 }, series: [{ type: "line", showSymbol: false }] },
        };
        const rows = [reading("Intake", 0, 1), reading("West", 0, 2)];
        const { result, lineage } = build(rows, chart, true);
        expect(result.option).toMatchObject({ dataset: { source: [rows[0]] }, series: chart.options?.series });
        expect(result.warnings[0]).toContain("1 of 2 rows");
        expect(lineage).not.toHaveBeenCalled();
        expect(result.bindingAt?.(0, 0)?.sourceRowIndices).toEqual([0]);
    });

    it("rejects authored callbacks, generated series keys, and duplicate overrides", () => {
        const invalid = { ...component, seriesBy: {
            ...component.seriesBy!, series: { showSymbol: false, data: [], label: { formatter: () => "unsafe" } },
            overrides: [{ value: "Intake", series: {} }, { value: "Intake", series: {} }],
        } };
        const messages = validateV2Schema({ version: "2.0", components: [invalid] }).diagnostics.map(diagnostic => diagnostic.message);
        expect(messages).toEqual(expect.arrayContaining([expect.stringContaining("seriesBy.series.data"), expect.stringContaining("functions"), expect.stringContaining("duplicates")]));
    });

    it("validates the complete SCADA example and evaluates facility and overview resolutions", () => {
        const spec: unknown = JSON.parse(readFileSync("examples/specs/scada-pressure-trends.json", "utf8"));
        const data = parseCsvText(readFileSync("examples/data/scada-pressure-trends.csv", "utf8")).data;
        const prepared = prepareSpecification(spec, data, { repair: false });
        expect(prepared.errors).toEqual([]);
        const datasets = evaluateDatasets(data, prepared.schema!.data?.datasets, new Map(), {}, {}, true);
        const tabs = prepared.schema!.components[0] as TabsComponent;
        expect(tabs.toolbar?.[0].id).toBe("pressureResolution");
        for (const tab of tabs.tabs) for (const child of tab.children!) {
            const chart = child as AdvancedChartComponent;
            const input = datasets.datasets.get(chart.dataset ?? "powerbi")!.data;
            expect(build(input.rows, chart).option.series).toHaveLength(tab.id === "overview" ? 1 : 6);
        }
    });
});

describe("dynamic native legend view state", () => {
    const option = (names: string[], single = false) => {
        const result = build(names.map((name, index) => reading(name, 0, index))).option;
        if (single) result.legend.selectedMode = "single";
        return result;
    };

    it("keeps deselection and scroll position for surviving categories and clears the model for empty data", () => {
        const legend = new DynamicLegend();
        expect(legend.update(option(["A", "B", "C"]), "plant").legend.selected).toEqual({ A: true, B: true, C: true });
        legend.select({ A: true, B: false, C: true });
        legend.scroll(1);
        expect(legend.update(option(["C", "A", "B"]), "plant").legend).toMatchObject({ selected: { B: false }, scrollDataIndex: 2 });
        expect(legend.update(option([]), "plant").legend).toMatchObject({ selected: {}, data: [], scrollDataIndex: 0 });
        expect(legend.update(option(["New", "B"]), "plant").legend.selected).toEqual({ New: true, B: false });
        legend.select({ New: true, B: true });
        expect(legend.update(option(["New", "B"]), "plant").legend.selected).toEqual({ New: true, B: true });
    });

    it("selects one series and restores the preferred category when it returns", () => {
        const legend = new DynamicLegend();
        expect(legend.update(option(["A", "B"], true), "plant").legend.selected).toEqual({ A: true, B: false });
        legend.select({ A: false, B: true });
        expect(legend.update(option(["C", "A"], true), "plant").legend.selected).toEqual({ C: true, A: false });
        expect(legend.update(option(["A", "B", "C"], true), "plant").legend.selected).toEqual({ A: false, B: true, C: false });
    });

    it("reserves space for a lower legend and slider while preserving authored axis zero", () => {
        const chart = option(["A", "B"]);
        const result = layoutDynamicChart(applyChartStyle(chart, { zoom: true, yAxis: [{ domain: "auto" }] }) as DynamicEChartOption);
        expect(result.yAxis.min).toBe(0);
        expect(result.dataZoom).toMatchObject([{ type: "inside" }, { type: "slider", bottom: 24 }]);
        expect(Number(result.grid.bottom)).toBeGreaterThan(40);
    });
});
