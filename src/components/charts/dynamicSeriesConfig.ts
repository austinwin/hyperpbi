import { sanitizeEChartOptions } from "./safeEChartOptions";

export const dynamicSeriesTypes = ["line", "area", "bar", "scatter"] as const;
const generatedKeys = new Set([
    "id", "name", "type", "data", "source", "encode", "datasetIndex", "datasetId", "dimensions",
    "seriesLayoutBy", "coordinateSystem", "gridIndex", "xAxisIndex", "yAxisIndex", "polarIndex", "calendarIndex",
]);
const seriesByKeys = new Set(["field", "x", "y", "type", "gapAfter", "series", "overrides"]);
export const isChartOptionObject = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === "object" && !Array.isArray(value);

export function sanitizeDynamicSeriesOptions(value: unknown, path: string) {
    if (!isChartOptionObject(value)) return { option: {}, warnings: [`${path} must be an object.`] };
    const sanitized = sanitizeEChartOptions({ series: value });
    const option = isChartOptionObject(sanitized.option.series) ? { ...sanitized.option.series } : {};
    const warnings = sanitized.warnings.map(warning => warning.replace(/^options\.series/, path));
    for (const key of generatedKeys) if (Object.hasOwn(value, key)) {
        delete option[key];
        warnings.push(`${path}.${key} is generated from the seriesBy binding.`);
    }
    return { option, warnings };
}

export function dynamicSeriesErrors(value: unknown, options: unknown, maxDataRows: unknown, chartStyle: unknown): string[] {
    if (!isChartOptionObject(value)) return ["seriesBy must be an object."];
    const errors = Object.keys(value).filter(key => !seriesByKeys.has(key)).map(key => `seriesBy.${key} is unsupported.`);
    for (const key of ["field", "x", "y"]) {
        if (typeof value[key] !== "string" || !value[key].trim()) errors.push(`seriesBy.${key} requires a field name.`);
    }
    if (!dynamicSeriesTypes.some(type => type === value.type)) errors.push("seriesBy.type must be line, area, bar, or scatter.");
    if (value.gapAfter !== undefined && (typeof value.gapAfter !== "number" || !Number.isFinite(value.gapAfter) || value.gapAfter <= 0)) {
        errors.push("seriesBy.gapAfter must be a positive, finite number.");
    }
    if (maxDataRows !== undefined) errors.push("maxDataRows applies to static advanced charts. Dynamic series use the entire bound dataset.");
    if (isChartOptionObject(chartStyle) && Array.isArray(chartStyle.series) && chartStyle.series.length) {
        errors.push("Use seriesBy.series and seriesBy.overrides to style generated series.");
    }
    if (isChartOptionObject(options)) {
        for (const key of ["series", "dataset", "timeline", "baseOption", "options", "media"]) {
            if (options[key] !== undefined) errors.push(`options.${key} cannot be combined with seriesBy.`);
        }
        for (const key of ["legend", "grid", "xAxis", "yAxis", "tooltip"]) {
            if (options[key] != null && !isChartOptionObject(options[key])) errors.push(`options.${key} must be a single object with seriesBy.`);
        }
        if (isChartOptionObject(options.yAxis) && options.yAxis.type !== undefined && !["value", "log"].includes(String(options.yAxis.type))) {
            errors.push("Dynamic series require a value or log yAxis.");
        }
        if (isChartOptionObject(options.legend) && options.legend.selectedMode !== undefined &&
            !["multiple", "single"].includes(String(options.legend.selectedMode))) {
            errors.push("Dynamic series legend selection must be multiple or single.");
        }
    }
    if (value.series !== undefined) errors.push(...sanitizeDynamicSeriesOptions(value.series, "seriesBy.series").warnings);
    if (value.overrides !== undefined) {
        if (!Array.isArray(value.overrides)) errors.push("seriesBy.overrides must be an array.");
        else {
            const seen = new Set<unknown>();
            value.overrides.forEach((override, index) => {
                const path = `seriesBy.overrides[${index}]`;
                if (!isChartOptionObject(override) || Object.keys(override).some(key => key !== "value" && key !== "series") ||
                    !["string", "number", "boolean"].includes(typeof override.value) ||
                    typeof override.value === "number" && !Number.isFinite(override.value)) {
                    errors.push(`${path} requires a scalar category value and a series option object.`);
                    return;
                }
                if (seen.has(override.value)) errors.push(`${path} duplicates a category override.`);
                seen.add(override.value);
                errors.push(...sanitizeDynamicSeriesOptions(override.series, `${path}.series`).warnings);
            });
        }
    }
    return errors;
}
