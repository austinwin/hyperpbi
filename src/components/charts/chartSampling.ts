import { format, type EChartsCoreOption } from "echarts/core";
import type { ChartSamplingConfig } from "../../config/hyperpbiConfig";
import type { EChartZoomEvent } from "./chartEvents";
import type { EChartSelectionRef } from "./EChartRenderer";
import { allocatePointBudget, pointBound, sampleSeries, type OrderedPoints, type SeriesSamplingAlgorithm } from "./seriesSampling";

interface PlotSeries extends OrderedPoints {
    series: EChartsCoreOption;
    scalar?: boolean;
    subset(indices: number[]): unknown;
}

export interface SampledChart {
    option: EChartsCoreOption;
    indices?: number[][];
    inputPoints: number;
    renderedPoints: number;
    samplingMs: number;
    algorithm: SeriesSamplingAlgorithm | "disabled";
    cacheHit?: boolean;
}

const numeric = (value: unknown) => typeof value === "number" ? value : NaN;

function getSeries(raw: EChartsCoreOption): PlotSeries | undefined {
    if (raw.type !== "line" || raw.stack || raw.sampling !== undefined || raw.clip === false) return;
    const data = raw.data;
    if (data instanceof Float64Array) {
        return {
            series: raw, count: data.length / 2,
            x: index => data[index * 2], y: index => data[index * 2 + 1],
            subset: indices => {
                const packed = new Float64Array(indices.length * 2);
                indices.forEach((index, position) => {
                    packed[position * 2] = data[index * 2];
                    packed[position * 2 + 1] = data[index * 2 + 1];
                });
                return packed;
            },
        };
    }
    if (!Array.isArray(data)) return;
    const value = (index: number): unknown => {
        const datum: unknown = data[index];
        return datum && typeof datum === "object" && !Array.isArray(datum)
            ? (datum as { value?: unknown }).value : datum;
    };
    const pairs = Array.isArray(value(0));
    return {
        series: raw, count: data.length,
        scalar: !pairs,
        x: pairs ? index => numeric((value(index) as unknown[])[0]) : index => index,
        y: pairs ? index => numeric((value(index) as unknown[])[1]) : index => numeric(value(index)),
        // Scalar series need their original category indices after compaction.
        subset: pairs ? indices => indices.map(index => data[index]) : indices => indices.map(index => {
            const datum = data[index];
            return datum && typeof datum === "object" ? { ...datum, value: [index, value(index)] } : [index, datum];
        }),
    };
}

export function viewportPointBudget(width: number, target: number): number {
    if (width <= 0) return target;
    return Math.max(1, Math.round(target * (Math.min(14, Math.max(1, Math.round(width / 64))) / 14)));
}

function selectedBySeries(selected: readonly EChartSelectionRef[]): Map<number, number[]> {
    const result = new Map<number, number[]>();
    for (const { seriesIndex, dataIndex } of selected) {
        const positions = result.get(seriesIndex);
        if (positions) positions.push(dataIndex);
        else result.set(seriesIndex, [dataIndex]);
    }
    return result;
}

function axisRange(axis: { min?: unknown; max?: unknown }, series: PlotSeries[]): [number, number] {
    let min = Infinity, max = -Infinity;
    for (const item of series) if (item.count) {
        min = Math.min(min, item.x(0));
        max = Math.max(max, item.x(item.count - 1));
    }
    return [typeof axis.min === "number" ? axis.min : min, typeof axis.max === "number" ? axis.max : max];
}

function chartWindow(zoom: EChartZoomEvent | undefined, domain: [number, number]) {
    if (!zoom || !domain.every(Number.isFinite)) return;
    const [min, max] = domain;
    const parsed = (value: unknown, percent: number) => typeof value === "number" && Number.isFinite(value)
        ? value : min + (max - min) * percent / 100;
    const start = parsed(zoom.startValue, zoom.start ?? 0);
    const end = parsed(zoom.endValue, zoom.end ?? 100);
    if (start > min || end < max) return [Math.min(start, end), Math.max(start, end)];
}

interface SampleTooltipPoint { value?: unknown; name?: string; axisValueLabel?: string; $vars: string[]; }

function scalarTooltip(value: unknown): unknown {
    if (!value || typeof value !== "object" || Array.isArray(value)) return value;
    const tooltip = value as Record<string, unknown>;
    const authored = tooltip.formatter;
    if (typeof authored !== "function" && typeof authored !== "string") return tooltip;
    return {
        ...tooltip,
        formatter: (params: SampleTooltipPoint | SampleTooltipPoint[], ...args: unknown[]) => {
            const restore = (point: SampleTooltipPoint) => ({
                ...point, value: Array.isArray(point.value) ? point.value[1] : point.value,
                name: point.axisValueLabel ?? point.name,
            });
            const original = Array.isArray(params) ? params.map(restore) : restore(params);
            return typeof authored === "string" ? format.formatTpl(authored, original, true) : authored(original, ...args);
        },
    };
}

/** The caller supplies only adapter-owned, ordered Cartesian line data. */
export function createChartSampler(option: EChartsCoreOption) {
    const axis = option.xAxis as { type?: string; min?: unknown; max?: unknown } | undefined;
    if (!axis || !["category", "time", "value"].includes(axis.type ?? "") || option.brush || !Array.isArray(option.series)) return;
    const zooms = (option.dataZoom ? [option.dataZoom].flat() : []) as Array<Record<string, unknown>>;
    if (zooms.some(zoom => zoom.orient === "vertical" || zoom.yAxisIndex !== undefined ||
        zoom.radiusAxisIndex !== undefined || zoom.angleAxisIndex !== undefined || zoom.singleAxisIndex !== undefined)) return;
    const series = (option.series as EChartsCoreOption[]).map(getSeries);
    if (!series.length || series.some(item => !item)) return;
    const sources = series as PlotSeries[];
    const counts = sources.map(item => item.count);
    const inputPoints = counts.reduce((sum, count) => sum + count, 0);
    const domain = axisRange(axis, sources);
    const cache = new Map<string, SampledChart>();
    let overview: { key: string; indices: number[][] } | undefined;
    const original: SampledChart = { option, inputPoints, renderedPoints: inputPoints, samplingMs: 0, algorithm: "disabled" };
    return (
        settings: Required<ChartSamplingConfig>, budget: number, zoom?: EChartZoomEvent, selected: readonly EChartSelectionRef[] = [],
    ): SampledChart => {
        if (settings.algorithm === "disabled" || inputPoints <= budget) return original;
        const started = performance.now();
        const algorithm = settings.algorithm === "lttb" ? "lttb" : "minmax";
        const window = settings.resampleOnZoom ? chartWindow(zoom, domain) : undefined;
        const ranges = sources.map(item => window ? [
            Math.max(0, pointBound(item, window[0], false) - 1),
            Math.min(item.count, pointBound(item, window[1], true) + 1),
        ] : [0, item.count]);
        const key = JSON.stringify([algorithm, budget, ranges, selected]);
        const cached = cache.get(key);
        if (cached) return { ...cached, cacheHit: true, samplingMs: performance.now() - started };

        // Retain a small full-domain overview for extrema, domain and slider
        // context. Most of the point budget follows the visible time window.
        const reserved = window ? Math.floor(budget / 8) : 0;
        if (window) {
            const overviewKey = `${algorithm}:${reserved}`;
            if (overview?.key !== overviewKey) {
                const quotas = allocatePointBudget(counts, counts.map(count => Math.min(count, 4)), reserved);
                overview = { key: overviewKey, indices: sources.map((item, index) => sampleSeries(item, 0, item.count, quotas[index], algorithm)) };
            }
        }
        const visibleCounts = ranges.map(([start, end]) => end - start);
        const budgets = allocatePointBudget(visibleCounts, visibleCounts.map(count => Math.min(count, 4)), budget - reserved);
        const pinned = selectedBySeries(selected);
        const indices = sources.map((item, index) => {
            const [start, end] = ranges[index];
            const positions = sampleSeries(item, start, end, budgets[index], algorithm);
            const extra = window ? overview!.indices[index].filter(position => position < start || position >= end) : [];
            const keep = pinned.get(index)?.filter(position => position >= 0 && position < item.count) ?? [];
            return extra.length || keep.length ? [...new Set([...positions, ...extra, ...keep])].sort((a, b) => a - b) : positions;
        });
        const renderedPoints = indices.reduce((sum, positions) => sum + positions.length, 0);
        // For a viewport with many short, gap-delimited runs the required
        // points can fill the budget. In that case keep the original option.
        const result: SampledChart = renderedPoints >= inputPoints
            ? { ...original, algorithm, samplingMs: performance.now() - started } : {
            option: {
                ...option,
                ...(sources.every(item => item.scalar) ? { tooltip: scalarTooltip(option.tooltip) } : {}),
                series: sources.map((item, index) => ({ ...item.series, data: item.subset(indices[index]) })),
            },
            indices, inputPoints, renderedPoints, samplingMs: performance.now() - started, algorithm,
        };
        if (cache.size === 4) cache.delete(cache.keys().next().value!);
        cache.set(key, result);
        return result;
    };
}

export function renderedSelection(sample: SampledChart, point: EChartSelectionRef): EChartSelectionRef {
    const positions = sample.indices?.[point.seriesIndex];
    if (!positions) return point;
    let low = 0, high = positions.length;
    while (low < high) {
        const middle = (low + high) >>> 1;
        if (positions[middle] < point.dataIndex) low = middle + 1;
        else high = middle;
    }
    return { ...point, dataIndex: low };
}

export function isPointRendered(sample: SampledChart, point: EChartSelectionRef): boolean {
    if (!sample.indices) return true;
    return sample.indices[point.seriesIndex]?.[renderedSelection(sample, point).dataIndex] === point.dataIndex;
}
