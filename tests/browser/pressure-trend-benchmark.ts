import * as echarts from "echarts/core";
import { IncrementalData } from "../../src/powerbi/IncrementalData";
import { prepareSpecification } from "../../src/schema/prepareSpecification";
import { prepareRuntimeData } from "../../src/editor/prepareAuthoringData";
import { evaluateDatasets } from "../../src/data/datasets";
import { indexRows } from "../../src/data/rowIndex";
import { getChartAdapter } from "../../src/components/charts/adapters/registry";
import { registeredEChartSeries } from "../../src/components/charts/EChartRenderer";
import { toRuntimeSettings, VisualFormattingSettingsModel } from "../../src/settings";
import type { AdvancedChartComponent, HyperPbiSchema } from "../../src/schema/hyperpbiSchema";
import type powerbi from "powerbi-visuals-api";

const hour = 3_600_000;
const start = Date.UTC(2025, 0, 1);
const category = (index: number) => `Facility ${String(index + 1).padStart(2, "0")}`;
const fields = [
    { displayName: "Plant", queryName: "Telemetry.Plant", type: { text: true }, roles: { values: true } },
    { displayName: "Hour Date Time", queryName: "Telemetry.Hour", type: { dateTime: true }, roles: { values: true } },
    { displayName: "Average Pressure", queryName: "Telemetry.Pressure", type: { numeric: true }, roles: { values: true }, isMeasure: true },
];
const theme = toRuntimeSettings(new VisualFormattingSettingsModel()).theme;
const definition = {
    source: "powerbi",
    derive: { pressure: { op: "+", args: [{ field: "telemetry_pressure" }, { value: 0 }] } },
    filter: { field: "telemetry_pressure", operator: ">=", value: 0 },
} as const;

export function benchmarkPressureTrend(count: number, dynamic: boolean) {
    if (!registeredEChartSeries.includes("line")) throw new Error("Line renderer unavailable");
    const timings: Record<string, number> = {};
    const measure = <T>(key: string, run: () => T): T => {
        const started = performance.now();
        const result = run();
        timings[key] = performance.now() - started;
        return result;
    };
    const ingestion = new IncrementalData();
    ingestion.configure({ version: "1.0", dataLoading: { mode: "fullDataset" } });
    const windows = Array.from({ length: Math.ceil(count / 30_000) }, (_, window) => {
        const offset = window * 30_000;
        return Array.from({ length: Math.min(count - offset, 30_000) }, (_, position) => {
            const index = offset + position;
            return [category(index % 52), new Date(start + Math.floor(index / 52) * hour), index % 97];
        });
    });
    measure("ingestion", () => windows.forEach((rows, index) => {
        if (index) ingestion.requestNext({ fetchMoreData: () => true });
        const view = { metadata: { columns: fields, segment: index === windows.length - 1 ? undefined : {} }, table: { columns: fields, rows } };
        ingestion.accept(view as powerbi.DataView, index ? "segment" : "replace");
    }));
    const base = ingestion.data;
    const selectionHost = { createSelectionIdBuilder: () => ({
        withTable: (_table: unknown, index: number) => ({ createSelectionId: () => ({ getKey: () => String(index) }) }),
    }) } as unknown as powerbi.extensibility.visual.IVisualHost;
    measure("requestedSelectionIdentities", () => {
        for (let index = 0; index < 100; index++) {
            if (!ingestion.getSelectionId(selectionHost, index * Math.floor(count / 100))) throw new Error("Missing simulated selection identity.");
        }
    });
    const names = Array.from({ length: 52 }, (_, index) => category(index));
    const options = {
        legend: { type: "scroll", top: 0, data: names }, xAxis: { type: "time" }, yAxis: { type: "value", min: 0 },
        ...(dynamic ? {} : {
            dataset: [{}, ...names.map(value => ({ transform: { type: "filter", config: { dimension: "telemetry_plant", "=": value } } }))],
            series: names.map((name, index) => ({ name, type: "line", datasetIndex: index + 1, encode: { x: "telemetry_hour", y: "pressure" }, showSymbol: false })),
        }),
    };
    const chart: AdvancedChartComponent = {
        type: "advancedChart", id: "pressure", dataset: "readings", ...(dynamic ? {} : { maxDataRows: count }),
        options, ...(dynamic ? { seriesBy: { field: "telemetry_plant", x: "telemetry_hour", y: "pressure", type: "line", series: { showSymbol: false } } } : {}),
    };
    const spec: HyperPbiSchema = {
        version: "2.0", components: [chart],
        data: { datasets: { readings: { ...definition, derive: { pressure: { ...definition.derive.pressure, args: [...definition.derive.pressure.args] } } } } },
    };
    const validation = measure("fieldAliases", () => prepareSpecification(spec, base, { repair: false }));
    if (validation.errors.length) throw new Error(validation.errors.join("; "));
    const prepared = measure("runtimePreparation", () => prepareRuntimeData(base, spec, { version: "1.0" }).data!);
    const cache = new Map();
    const datasets = measure("datasetFilterAndExpression", () => evaluateDatasets(prepared, spec.data?.datasets, cache, {}, {}, true).datasets.get("readings")!);
    measure("datasetCacheHit", () => evaluateDatasets(prepared, spec.data?.datasets, cache, {}, {}, true).datasets.get("readings")!);
    const aggregated = measure("datasetAggregation", () => evaluateDatasets(prepared, {
        ...spec.data?.datasets,
        facilitySummary: { source: "readings", groupBy: ["telemetry_plant"], metrics: { mean: { op: "avg", field: "pressure" } } },
    }, cache, {}, {}, true).datasets.get("facilitySummary")!);
    if (aggregated.data.rows.length !== names.length) throw new Error("Incorrect facility aggregation.");
    const rows = datasets.data.rows;
    if (rows.length !== count) throw new Error(`Expected ${count} rows, received ${rows.length}`);
    const option = measure("chartOptions", () => getChartAdapter(chart).build(chart, rows, {
        theme, sourceRows: rows, sourceRowKeys: rows === base.rows ? base.rowKeys : datasets.data.rowKeys,
        get sourceIndex() { return indexRows(rows); }, buildBindings: false, fields: datasets.data.fields,
    }).option);
    if (!dynamic) option.dataset = [{ source: rows }, ...options.dataset!.slice(1)];
    const host = document.createElement("div");
    document.body.append(host);
    const instance = echarts.init(host, undefined, { width: 900, height: 400 });
    try {
        measure("echartsSetOption", () => instance.setOption(option, { notMerge: true }));
        const model = (instance as unknown as { getModel(): { getSeries(): Array<{ getData(): { count(): number } }> } }).getModel();
        const rendered = model.getSeries().reduce((total, series) => total + series.getData().count(), 0);
        if (rendered !== count) throw new Error(`Expected ${count} points, rendered ${rendered}`);
        measure("echartsResize", () => instance.resize({ width: 830, height: 380 }));
    } finally {
        instance.dispose();
        host.remove();
    }
    return timings;
}
