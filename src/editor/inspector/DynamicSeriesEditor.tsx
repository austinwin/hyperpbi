import { useState } from "preact/hooks";
import { dynamicSeriesTypes, isChartOptionObject } from "../../components/charts/dynamicSeriesConfig";
import type { NormalizedField } from "../../data/normalizeData";
import type { DynamicChartSeries } from "../../schema/hyperpbiSchema";
import { DraftInput } from "../map-studio/MapDraftInput";

interface Props {
    item: Record<string, unknown>;
    fields: Record<string, NormalizedField>;
    onReplace: (changes: Record<string, unknown>) => boolean;
    panel: "data" | "series" | "appearance";
}

const record = (value: unknown) => isChartOptionObject(value) ? value : {};
const bindingLabels = { field: "Series category", x: "X field", y: "Y value field" };
const numeric = (field: NormalizedField) => field.dataType === "number" || field.type === "measure";

export function DynamicSeriesEditor({ item, fields, onReplace, panel }: Props) {
    const [category, setCategory] = useState("");
    const config = item.seriesBy as DynamicChartSeries | undefined;
    const options = record(item.options);
    const available = Object.values(fields);
    const measures = available.filter(field => numeric(field) || field.dataType === "unknown" || !field.dataType);
    const defaultGroup = available.find(field => !numeric(field) && field.type !== "date") ?? available[0];
    const defaultX = available.find(field => field.type === "date" || field.dataType === "datetime") ?? available[0];
    const update = (patch: Partial<DynamicChartSeries>) => onReplace({ seriesBy: { ...config, ...patch } });
    const updateOptions = (key: "xAxis" | "legend", patch: Record<string, unknown>) =>
        onReplace({ options: { ...options, [key]: { ...record(options[key]), ...patch } } });
    const enable = () => {
        if (!defaultGroup || !defaultX || !measures.length) return;
        const nextOptions = { ...options };
        for (const key of ["series", "dataset", "timeline", "baseOption", "options", "media"]) delete nextOptions[key];
        for (const key of ["legend", "grid", "xAxis", "yAxis", "tooltip"]) {
            if (Array.isArray(nextOptions[key])) nextOptions[key] = (nextOptions[key] as unknown[])[0];
        }
        const yAxis = record(nextOptions.yAxis);
        if (yAxis.type === "category" || yAxis.type === "time") nextOptions.yAxis = { ...yAxis, type: "value", data: undefined };
        const chartStyle = isChartOptionObject(item.chartStyle) ? { ...item.chartStyle, series: undefined } : undefined;
        onReplace({
            seriesBy: { field: defaultGroup.key, x: defaultX.key, y: measures[0].key, type: "line" },
            options: nextOptions, maxDataRows: undefined, chartStyle,
        });
    };

    if (panel === "data") return <fieldset>
        <legend>Dynamic series</legend>
        {config ? <>
            <div class="hp-chart-controls">
                {(["field", "x", "y"] as const).map(key => <label key={key}>
                    {bindingLabels[key]}
                    <select aria-label={bindingLabels[key]} value={config[key]} onChange={event => update({ [key]: event.currentTarget.value })}>
                        {(key === "y" ? measures : available).map(field => <option key={field.key} value={field.key}>{field.displayName}</option>)}
                    </select>
                </label>)}
                <label>Series type<select aria-label="Series type" value={config.type} onChange={event => update({ type: event.currentTarget.value as DynamicChartSeries["type"] })}>
                    {dynamicSeriesTypes.map(type => <option key={type} value={type}>{type[0].toUpperCase() + type.slice(1)}</option>)}
                </select></label>
                <label>X-axis type<select aria-label="X-axis type" value={String(record(options.xAxis).type ?? "")}
                    onChange={event => updateOptions("xAxis", { type: event.currentTarget.value || undefined })}>
                    <option value="">Infer from field</option><option value="time">Datetime</option>
                    <option value="category">Category</option><option value="value">Number</option><option value="log">Logarithmic</option>
                </select></label>
            </div>
            <button type="button" onClick={() => onReplace({ seriesBy: undefined })}>Use static ECharts options</button>
        </> : <>
            <small>Use a category field to generate series from current rows. Enabling it replaces static series and dataset options.</small>
            <button type="button" disabled={!defaultGroup || !defaultX || !measures.length} onClick={enable}>Enable dynamic series</button>
        </>}
    </fieldset>;
    if (!config) return null;

    if (panel === "appearance") {
        const legend = record(options.legend);
        return <fieldset><legend>Native legend</legend><div class="hp-chart-controls">
            <label>Orientation<select aria-label="Orientation" value={String(legend.orient ?? "horizontal")} onChange={event => {
                const orient = event.currentTarget.value;
                updateOptions("legend", { orient, left: undefined, right: undefined, top: undefined, bottom: undefined });
            }}><option value="horizontal">Horizontal</option><option value="vertical">Vertical</option></select></label>
            <label>Selection mode<select aria-label="Selection mode" value={String(legend.selectedMode ?? "multiple")} onChange={event => updateOptions("legend", { selectedMode: event.currentTarget.value })}>
                <option value="multiple">Multiple</option><option value="single">Single</option>
            </select></label>
            <label>Pagination<select aria-label="Pagination" value={String(legend.type ?? "scroll")} onChange={event => updateOptions("legend", { type: event.currentTarget.value })}>
                <option value="scroll">Scroll</option><option value="plain">Plain</option>
            </select></label>
        </div></fieldset>;
    }
    const shared = config.series ?? {};
    const overrides = config.overrides ?? [];
    const fieldType = fields[config.field]?.dataType;
    const value = fieldType === "number" ? Number(category) : fieldType === "boolean"
        ? category === "true" ? true : category === "false" ? false : undefined : category;
    const valid = Boolean(category.trim()) && value !== undefined && (typeof value !== "number" || Number.isFinite(value)) &&
        !overrides.some(override => override.value === value);
    const line = config.type === "line" || config.type === "area";
    return <>
        <fieldset><legend>Shared series options</legend>
            {line && <>
                <label><input type="checkbox" checked={shared.showSymbol === true}
                    onChange={event => update({ series: { ...shared, showSymbol: event.currentTarget.checked } })} /> Show point markers</label>
                <label><input type="checkbox" checked={shared.smooth === true}
                    onChange={event => update({ series: { ...shared, smooth: event.currentTarget.checked } })} /> Smooth lines</label>
                <label>Break line after (datetime in milliseconds)<input type="number" min="0" step="any" value={config.gapAfter ?? ""}
                    onChange={event => {
                        const input = event.currentTarget;
                        if (!input.value || input.valueAsNumber > 0) update({ gapAfter: input.value ? input.valueAsNumber : undefined });
                    }} /></label>
            </>}
            <DraftInput label="Shared color" value={String(record(shared.itemStyle).color ?? "")}
                onCommit={color => update({ series: { ...shared, itemStyle: { ...record(shared.itemStyle), color: color || undefined } } })} />
        </fieldset>
        <fieldset><legend>Category overrides</legend>
            {overrides.map((override, index) => <div class="hp-chart-controls" key={`${typeof override.value}:${String(override.value)}`}>
                <DraftInput label={`Color for ${String(override.value)}`} value={String(record(override.series.itemStyle).color ?? "")}
                    onCommit={color => update({ overrides: overrides.map((entry, position) => position !== index ? entry : {
                        ...entry, series: { ...entry.series, itemStyle: { ...record(entry.series.itemStyle), color: color || undefined } },
                    }) })} />
                <button type="button" onClick={() => update({ overrides: overrides.filter((_, position) => position !== index) })}>
                    Remove {String(override.value)}
                </button>
            </div>)}
            <label>Category value<input value={category} onInput={event => setCategory(event.currentTarget.value)} /></label>
            <button type="button" disabled={!valid} onClick={() => {
                if (value !== undefined && update({ overrides: [...overrides, { value, series: {} }] })) setCategory("");
            }}>Add category override</button>
        </fieldset>
    </>;
}
