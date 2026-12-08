import * as echarts from "echarts/core";
import { registeredEChartSeries } from "../../src/components/charts/EChartRenderer";
import { withChartZoom } from "../../src/components/charts/chartEvents";
import { createChartSampler } from "../../src/components/charts/chartSampling";
import { resolveChartSampling } from "../../src/config/hyperpbiConfig";

type Mode = "full" | "native" | "minmax" | "lttb";
const hour = 3_600_000;
const epoch = Date.UTC(2026, 0, 1);
type Model = { getSeries(): Array<{ getData(): { count(): number; getRawIndex(index: number): number } }> };

export function benchmarkChartSampling(points: number, facilities: number, mode: Mode) {
    if (!registeredEChartSeries.includes("line")) throw new Error("The chart registration is unavailable.");
    const series = Array.from({ length: facilities }, (_, index) => {
        const count = Math.floor(points / facilities) + (index < points % facilities ? 1 : 0);
        const data = new Float64Array(count * 2);
        for (let point = 0; point < count; point++) {
            data[point * 2] = epoch + hour * point;
            data[point * 2 + 1] = point === 11 ? NaN : point === Math.floor(count / 3) ? 180 :
                35 + (point % 29) + Math.sin(point * 0.027) * 8 + index / 3;
        }
        return { type: "line", id: String(index), name: `Facility ${index + 1}`, showSymbol: false,
            dimensions: ["x", "y"], encode: { x: 0, y: 1 }, data, ...(mode === "native" ? { sampling: "minmax" } : {}) };
    });
    const option = {
        animation: false, xAxis: { type: "time" }, yAxis: { min: 0 }, legend: { type: "scroll", top: 0 },
        dataZoom: [{ type: "inside", filterMode: "none" }], series,
    };
    const target = 3_500;
    const nativeMode = mode === "native" || mode === "full";
    const settings = { ...resolveChartSampling({ version: "1.0" }), algorithm: mode === "lttb" ? "lttb" as const : "minmax" as const };
    const started = performance.now();
    const sampler = nativeMode ? undefined : createChartSampler(option)!;
    const sampled = sampler?.(settings, target);
    const samplingMs = performance.now() - started;
    const host = document.createElement("div");
    document.body.append(host);
    const chart = echarts.init(host, undefined, { width: 900, height: 400, devicePixelRatio: 1 });
    const model = () => (chart as unknown as { getModel(): Model }).getModel();
    try {
        const setup = performance.now();
        chart.setOption(sampled?.option ?? option);
        const renderingMs = performance.now() - setup;
        const modelData = model().getSeries().map(item => item.getData());
        const rendered = modelData.reduce((total, data) => total + data.count(), 0);
        if (mode === "full" && rendered !== points) throw new Error(`Expected ${points} points, received ${rendered}.`);
        if (sampled && sampled.renderedPoints !== rendered) throw new Error("The engine changed the managed sample.");
        const first = modelData[0];
        const firstIndices = Array.from({ length: first.count() }, (_, index) => sampled?.indices?.[0]?.[index] ?? first.getRawIndex(index));
        const keepsGap = firstIndices.includes(11);
        const keepsEndpoints = firstIndices[0] === 0 && firstIndices.at(-1) === series[0].data.length / 2 - 1;
        const zoom = { start: 41, end: 43 };
        const zoomStarted = performance.now();
        if (sampler) chart.setOption(withChartZoom(sampler(settings, target, zoom).option, zoom), { notMerge: true });
        else chart.dispatchAction({ type: "dataZoom", ...zoom });
        const zoomMs = performance.now() - zoomStarted;
        return { samplingMs, renderingMs, zoomMs, rendered, keepsGap, keepsEndpoints };
    } finally {
        chart.dispose();
        host.remove();
    }
}
