import { render } from "preact";
import { useMemo, useState } from "preact/hooks";
import * as echarts from "echarts/core";
import "@tabler/core/dist/css/tabler.css";
import "../../src/styles/tabler-overrides.css";
import "../../src/styles/hyperpbi.css";
import "../../src/styles/hyperpbi-shell.css";
import { HyperPbiRoot } from "../../src/render/HyperPbiRoot";
import { createRuntimeSettings } from "../../src/runtime/runtimeSettings";
import { parseCsvText } from "../../src/data/fileImport";
import { prepareSpecification } from "../../src/schema/prepareSpecification";
import { lazyAggregates } from "../../src/data/aggregations";
import { RuntimePerformance } from "../../src/data/runtimePerformance";
import type { DataRow } from "../../src/data/normalizeData";
import type { AdvancedChartComponent, HyperPbiSchema } from "../../src/schema/hyperpbiSchema";
import sample from "../../examples/specs/scada-pressure-trends.json";

const mode = new URLSearchParams(location.search).get("mode");
const sampledMode = mode === "sampling";
const root = document.getElementById("app")!;
const csv = await fetch(new URL("../../examples/data/scada-pressure-trends.csv", import.meta.url)).then(response => response.text());
const source = parseCsvText(csv).data;
const profile = new RuntimePerformance();
const settings = createRuntimeSettings();
const picked: number[][] = [];
const sampleSpec = structuredClone(sample);
Object.assign(sampleSpec.definitions.pressurePlot, { initOptions: { renderer: "svg" } });

const clock = Date.UTC(2026, 0, 1);
const pressureChart: AdvancedChartComponent = {
    type: "advancedChart", id: "dynamic", title: "Facility pressure", heightMode: "fill", frameless: true, minHeight: 250,
    initOptions: { renderer: "svg" },
    interaction: { enabled: true, internalMode: "highlight", externalMode: "selection" },
    ...(mode === "range" ? { events: { rangeSelect: { enabled: true } } } : {}),
    seriesBy: { field: "plant", x: "hourDateTime", y: "averagePressure", type: "line", gapAfter: 3_600_000,
        ...(sampledMode ? { series: { showSymbol: true, symbolSize: 6 } } : {}) },
    options: {
        useUTC: true, xAxis: { type: "time", ...(mode === "range" ? { min: clock, max: clock + 6 * 3_600_000 } : {}) }, yAxis: { min: 0 },
        legend: mode === "single" ? { orient: "vertical", right: 0, selectedMode: "single" } : { top: 0, type: "scroll", orient: "horizontal" },
        tooltip: { trigger: "axis", renderMode: "html" },
        ...(sampledMode ? { dataZoom: [{ type: "inside", filterMode: "none" }] } : {}),
    },
};
const other = {
    version: "2.0", components: [
        { type: "advancedChart", id: "hidden", hidden: true, dataset: "unused", seriesBy: pressureChart.seriesBy },
        { type: "advancedChart", id: "desktop", responsive: { xs: { visible: false }, xl: { visible: true } },
            dataset: "unused", seriesBy: pressureChart.seriesBy },
        pressureChart,
        ...(sampledMode ? [{ id: "fullCount", type: "metricGrid", metrics: [{ title: "Received readings", aggregation: "count" }] }] : []),
    ],
    data: { datasets: { unused: { source: "powerbi", sort: [{ field: "hourDateTime", direction: "asc" }] } } },
};
const prepared = prepareSpecification(mode === "sample" ? sampleSpec : other, source, { repair: false });
if (!prepared.schema) throw new Error(prepared.errors.join("; "));
const schema: HyperPbiSchema = prepared.schema;

function instance() {
    const host = document.querySelector<HTMLElement>(".hp-chart-canvas[_echarts_instance_]");
    const chart = host && echarts.getInstanceByDom(host);
    if (!host || !chart) throw new Error("Chart has not been initialized yet.");
    return { host, chart };
}

const selectExternal = (indices: number[]) => { picked.push(indices); return { sent: true }; };
const report = {
    pointLocation: (seriesIndex: number, x: number, y: number) => {
        const { host, chart } = instance();
        const rect = host.getBoundingClientRect();
        const position = chart.convertToPixel({ seriesIndex }, [x, y]) as number[];
        return { x: rect.left + position[0], y: rect.top + position[1] };
    },
    setCategories: (_names: string[]) => {},
    picked,
    option: () => {
        const { host, chart } = instance();
        const option = chart.getOption() as {
            series: Array<{ name: string; data: [number, number | null][] | Float64Array; showSymbol: boolean }>;
            legend: Array<{ data: string[]; selected: Record<string, boolean>; scrollDataIndex: number; orient: string }>;
            xAxis: Array<{ axisLabel: { formatter: string } }>;
            yAxis: Array<{ min: number }>;
            dataZoom?: Array<{ start: number; end: number }>;
        };
        return { ...option, width: chart.getWidth(), height: chart.getHeight(), id: host.getAttribute("_echarts_instance_") };
    },
    zoom: (start: number, end: number) => instance().chart.dispatchAction({ type: "dataZoom", start, end }),
    scroll: (scrollDataIndex: number) => instance().chart.dispatchAction({ type: "legendScroll", scrollDataIndex }),
    showTip: (seriesIndex: number, dataIndex: number) => instance().chart.dispatchAction({ type: "showTip", seriesIndex, dataIndex }),
    datasetEvaluations: () => profile.snapshot().phases.datasets?.calls ?? 0,
};

declare global { interface Window { pressureTrends: typeof report; } }
window.pressureTrends = report;

const categories = Array.from({ length: 52 }, (_, index) => `Facility ${String(index + 1).padStart(2, "0")}`);

function Harness() {
    const [names, setNames] = useState(categories);
    report.setCategories = setNames;
    const rows = useMemo<DataRow[]>(() => mode === "sample" ? source.rows : Array.from({ length: mode === "packed" || sampledMode ? 600 : 4 }, (_, index) =>
        names.map((name, series) => ({ [Object.values(source.fields).find(field => field.displayName === "plant")!.key]: name,
            [Object.values(source.fields).find(field => field.displayName === "hourDateTime")!.key]: new Date(clock + (index + (mode === "range" ? series * 2 : 0)) * 3_600_000),
            [Object.values(source.fields).find(field => field.displayName === "averagePressure")!.key]: index === 1 && series === 1 ? null : sampledMode && index === 100 && series === 0 ? 900 : index + series,
        }))).flat(), [names]);
    const data = useMemo(() => ({
        ...source, rows, aggregates: lazyAggregates(rows), performance: profile,
        rowKeys: rows.map((_, index) => `row-${index}`),
    }), [rows]);
    return <HyperPbiRoot instanceId="pressure" schema={schema} data={data} settings={settings}
        config={{ version: "1.0", ...(mode === "packed" ? { chartSampling: { algorithm: "disabled" } }
            : sampledMode ? { renderer: { profilePerformance: true } } : {}) }} renderMs={0} selectExternal={selectExternal} />;
}

render(<Harness />, root);
