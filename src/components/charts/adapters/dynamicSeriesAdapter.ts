import { format, time, type EChartsCoreOption } from "echarts/core";
import type { DataRow, Primitive } from "../../../data/normalizeData";
import type { AdvancedChartComponent, DynamicChartSeries } from "../../../schema/hyperpbiSchema";
import { mergeEChartOptions, sanitizeEChartOptions } from "../safeEChartOptions";
import { sanitizeDynamicSeriesOptions } from "../dynamicSeriesConfig";
import { baseOption, formatBuiltInChartValue } from "./shared";
import type { DynamicEChartOption } from "../dynamicChartLayout";
import type { ChartBuildContext, ChartBuildResult, ChartDatumBinding } from "./types";

type CategoryValue = string | number | boolean;
type AxisType = "category" | "time" | "log" | "value";
type Point = [x: number, y: number | null];
const PACKED_POINT_THRESHOLD = 30_000;
interface SeriesGroup {
    data: Point[];
    rows?: Array<DataRow | undefined>;
    sorted: boolean;
    valid: boolean;
}

function numeric(value: Primitive): number | null {
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value !== "string" || !value.trim()) return null;
    const result = Number(value);
    return Number.isFinite(result) ? result : null;
}

function category(value: Primitive): CategoryValue | null {
    if (typeof value === "string") return value.trim() ? value : null;
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "boolean") return value;
    return value instanceof Date && Number.isFinite(value.getTime()) ? value.toISOString() : null;
}

// Hash the typed category, independent of the order or contents of the current view.
function seriesColor(value: string, palette: unknown): unknown {
    let hash = 2166136261;
    for (let i = 0; i < value.length; i++) hash = Math.imul(hash ^ value.charCodeAt(i), 16777619);
    hash ^= hash >>> 16;
    if (Array.isArray(palette) && palette.length) return palette[(hash >>> 0) % palette.length];
    return `hsl(${(hash >>> 0) % 360}, ${62 + (hash >>> 9) % 18}%, ${42 + (hash >>> 19) % 14}%)`;
}

function packPoints(points: Point[]): Float64Array {
    const packed = new Float64Array(points.length * 2);
    for (let index = 0; index < points.length; index++) {
        const [x, y] = points[index];
        packed[index * 2] = x;
        packed[index * 2 + 1] = y ?? NaN;
    }
    return packed;
}

function seriesId(value: CategoryValue): string {
    return `${typeof value}:${value}`;
}

function legendName(value: CategoryValue): string {
    // ECharts stores selection by name in a plain object. Reserve its object
    // keys and distinguish typed values that have the same display label.
    if (typeof value !== "string" || value.startsWith("~") || Object.hasOwn(Object.prototype, value) || value === "\n" || value === "\r") {
        return `~${seriesId(value)}`;
    }
    return value;
}

const plainText = (value: string) => value.replace(/[{}]/g, match => match === "{" ? "｛" : "｝");

function dynamicTooltip(
    xType: AxisType, labels: Map<string, string>, xLabels: string[], authored: DynamicEChartOption["tooltip"],
    utc: boolean, decimals?: number,
) {
    const html = authored.renderMode === "html";
    const escape = html ? format.encodeHTML : plainText;
    const template = typeof authored.formatter === "string" ? authored.formatter : undefined;
    const numbers = decimals === undefined ? undefined : new Intl.NumberFormat(undefined, { minimumFractionDigits: decimals, maximumFractionDigits: decimals });
    const dates = xType === "time" ? new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium", timeStyle: "short", ...(utc ? { timeZone: "UTC" } : {}),
    }) : undefined;
    const formatter: Exclude<DynamicEChartOption["tooltip"]["formatter"], string | undefined> = params => {
        const candidates = (Array.isArray(params) ? params : [params]).filter((point): point is typeof point & { value: [number, number] } =>
            Array.isArray(point.value) && typeof point.value[0] === "number" &&
            typeof point.value[1] === "number" && Number.isFinite(point.value[1]));
        if (!candidates.length) return "";
        const x = candidates[0].value[0];
        const active = candidates.filter(point => point.value[0] === x);
        if (template) return format.formatTpl(template, active.map(point => ({
            ...point, $vars: point.$vars ?? ["seriesName", "name", "value"], seriesName: escape(labels.get(point.seriesName ?? "") ?? point.seriesName ?? ""),
            name: escape(point.name ?? ""),
        })), false);
        const heading = dates ? dates.format(x) : xType === "category" ? xLabels[x] : formatBuiltInChartValue(x);
        const lines = active.map(point => {
            const label = escape(labels.get(point.seriesName ?? "") ?? point.seriesName ?? "");
            const y = point.value[1]!;
            return `${point.marker ?? ""}${label}: ${numbers?.format(y) ?? formatBuiltInChartValue(y)}`;
        });
        return [escape(heading ?? ""), ...lines].join(html ? "<br/>" : "\n");
    };
    return formatter;
}

export function buildDynamicSeries(component: AdvancedChartComponent, rows: DataRow[], context: ChartBuildContext): ChartBuildResult {
    const config = component.seriesBy!;
    const { field, x, y, type, gapAfter } = config;
    const sanitized = sanitizeEChartOptions(component.options);
    const authored = sanitized.option as Partial<DynamicEChartOption>;
    const xField = context.fields?.[x];
    const xType: AxisType = authored.xAxis?.type ?? (
        xField?.dataType === "datetime" || xField?.dataType === "date" || xField?.type === "date" ? "time"
            : xField?.dataType === "number" || xField?.type === "measure" || type === "scatter" ? "value" : "category"
    );
    const yLog = authored.yAxis?.type === "log";
    const line = type === "line" || type === "area";
    const xCategories = new Map<string, number>();
    const groups = new Map<CategoryValue, SeriesGroup>();
    for (const row of rows) {
        const value = category(row[field]);
        if (value === null) continue;
        const rawX = row[x];
        let position: number | null;
        if (xType === "category") {
            const label = category(rawX);
            if (label === null) continue;
            const key = String(label);
            position = xCategories.get(key) ?? xCategories.size;
            if (position === xCategories.size) xCategories.set(key, position);
        } else if (xType === "time") {
            position = rawX == null || typeof rawX === "boolean" ? null : time.parse(rawX).getTime();
        } else position = numeric(rawX);
        if (position === null || !Number.isFinite(position) || xType === "log" && position <= 0) continue;
        const number = numeric(row[y]);
        const yValue = yLog && number !== null && number <= 0 ? null : number;
        let group = groups.get(value);
        if (!group) {
            group = { data: [], rows: context.buildBindings === false ? undefined : [], sorted: true, valid: false };
            groups.set(value, group);
        }
        const previous = group.data.at(-1);
        if (previous && previous[0] > position) group.sorted = false;
        group.data.push([position, yValue]);
        group.rows?.push(yValue === null ? undefined : row);
        if (yValue !== null) group.valid = true;
    }

    const warnings = [...sanitized.warnings];
    const seriesSettings = (value: NonNullable<DynamicChartSeries["series"]>, path: string) => {
        const clean = sanitizeDynamicSeriesOptions(value, path);
        warnings.push(...clean.warnings);
        return clean.option;
    };
    const shared = config.series ? seriesSettings(config.series, "seriesBy.series") : {};
    const overrides = new Map(config.overrides?.map(({ value, series }, index) => [
        value, seriesSettings(series, `seriesBy.overrides[${index}].series`),
    ]));
    const labels = new Map<string, string>();
    const dataGroups: Array<{ data?: Point[] | Float64Array; rows?: SeriesGroup["rows"] }> = [];
    const threshold = xType === "category" ? 1 : gapAfter ?? Infinity;
    const xLabels = [...xCategories.keys()];
    const series = Array.from(groups).filter(([, group]) => group.valid).map(([value, group]) => {
        const id = seriesId(value);
        const name = legendName(value);
        labels.set(name, String(value));
        const custom = mergeEChartOptions(shared, overrides.get(value) ?? {}) as EChartsCoreOption & {
            lineStyle?: { color?: unknown };
            itemStyle?: { color?: unknown };
        };
        const color = custom.lineStyle?.color ?? custom.itemStyle?.color ?? custom.color ?? seriesColor(id, authored.color);
        const settings = mergeEChartOptions({
            ...(line ? { showSymbol: false, connectNulls: false, lineStyle: { color } } : {}),
            ...(type === "area" ? { areaStyle: { color, opacity: 0.2 } } : {}),
            itemStyle: { color },
        }, custom);
        let { data, rows: sourceRows } = group;
        if (!group.sorted) {
            if (!sourceRows) data.sort((left, right) => left[0] - right[0]);
            else {
                const order = data.map((_, index) => index).sort((left, right) => data[left][0] - data[right][0]);
                data = order.map(index => group.data[index]);
                sourceRows = order.map(index => group.rows![index]);
            }
        }
        if (line && threshold !== Infinity && data.some((point, index) => index > 0 && point[0] - data[index - 1][0] > threshold)) {
            const withGaps: Point[] = [];
            const lineage: SeriesGroup["rows"] = sourceRows ? [] : undefined;
            data.forEach((point, index) => {
                const previous = data[index - 1];
                if (previous && point[0] - previous[0] > threshold) {
                    withGaps.push([previous[0] + threshold, null]);
                    lineage?.push(undefined);
                }
                withGaps.push(point);
                lineage?.push(sourceRows?.[index]);
            });
            data = withGaps;
            sourceRows = lineage;
        }
        // ECharts reads flat typed coordinate pairs directly into its column store.
        // NaN is its missing-value sentinel and remains a gap in the rendered line.
        const packed = xType !== "category" && rows.length >= PACKED_POINT_THRESHOLD ? packPoints(data) : undefined;
        const plotData = packed ?? data;
        dataGroups.push({ data: sourceRows ? plotData : undefined, rows: sourceRows });
        return { ...settings, id, name, type: line ? "line" : type, data: plotData,
            ...(packed ? { dimensions: ["x", "y"], encode: { x: 0, y: 1 } } : {}) };
    });

    const authoredLegend: Partial<DynamicEChartOption["legend"]> = authored.legend ?? {};
    const selected = Object.fromEntries([...labels].flatMap(([name, label]) =>
        authoredLegend.selected && Object.hasOwn(authoredLegend.selected, label) ? [[name, authoredLegend.selected[label]]] : []));
    const option = mergeEChartOptions({
        ...baseOption(context),
        grid: { outerBoundsMode: "same" },
        xAxis: { type: xType, axisLabel: { hideOverlap: true }, ...(xType === "category" ? { boundaryGap: !line } : {}) },
        yAxis: { type: "value" },
        tooltip: { trigger: type === "scatter" ? "item" : "axis", confine: true, renderMode: "richText" },
    }, authored) as DynamicEChartOption;
    delete option.dataset;
    option.series = series;
    if (xType === "category") {
        const axis = option.xAxis as Extract<DynamicEChartOption["xAxis"], { type?: "category" }>;
        option.xAxis = { ...axis, type: "category", data: xLabels };
    }
    option.legend = {
        type: "scroll", orient: "horizontal",
        selectedMode: "multiple", ...authoredLegend, data: [...labels.keys()], selected,
        formatter: (name: string) => {
            const label = labels.get(name) ?? name;
            return typeof authoredLegend.formatter === "string" ? authoredLegend.formatter.replace("{name}", label) : label;
        },
    };
    const tooltip = option.tooltip;
    const tooltipFormatter = (decimals?: number) => dynamicTooltip(xType, labels, xLabels, authored.tooltip ?? {}, option.useUTC === true, decimals);
    option.tooltip = { ...tooltip, formatter: tooltipFormatter(component.chartStyle?.tooltipDecimals) };

    const bindingField = component.interaction?.field ?? field;
    const sourceIndicesFor = (row: DataRow) => {
        if (context.sourceIndicesForRow) return context.sourceIndicesForRow(row);
        const sourceIndex = context.sourceIndex.get(row);
        return sourceIndex === undefined ? [] : [sourceIndex];
    };
    const bindingAt = (seriesIndex: number, dataIndex: number): ChartDatumBinding | undefined => {
        const group = dataGroups[seriesIndex];
        const row = group?.rows?.[dataIndex];
        return row ? makeBinding(row, seriesIndex, dataIndex, sourceIndicesFor(row)) : undefined;
    };
    const makeBinding = (row: DataRow, seriesIndex: number, dataIndex: number, sourceRowIndices?: number[]): ChartDatumBinding => {
        const data = dataGroups[seriesIndex].data!;
        return {
            seriesIndex, dataIndex, field: bindingField, value: row[bindingField],
            xValue: Array.isArray(data) ? data[dataIndex][0] : data[dataIndex * 2],
            get sourceRowIndices() { return sourceRowIndices ??= sourceIndicesFor(row); },
        };
    };
    let bindings: ChartDatumBinding[] | undefined;
    return {
        option, warnings, bindingAt, tooltipFormatter,
        selectedBindings(selected) {
            const originals = context.identitySourceRows;
            const matchingRows = originals && new Set(Array.from(selected, index => originals[index]));
            const matches: ChartDatumBinding[] = [];
            dataGroups.forEach(({ rows }, seriesIndex) => rows?.forEach((row, dataIndex) => {
                if (!row || matchingRows && !matchingRows.has(row)) return;
                const indices = sourceIndicesFor(row);
                if (indices.some(index => selected.has(index))) matches.push(makeBinding(row, seriesIndex, dataIndex, indices));
            }));
            return matches;
        },
        get bindings() {
            if (bindings) return bindings;
            const all: ChartDatumBinding[] = [];
            dataGroups.forEach(({ rows }, seriesIndex) => rows?.forEach((row, dataIndex) => {
                if (row) all.push(makeBinding(row, seriesIndex, dataIndex));
            }));
            bindings = all;
            return all;
        },
    };
}
