import type { EChartsCoreOption } from "echarts/core";
import type {
    DataZoomComponentOption, SliderDataZoomComponentOption, GridComponentOption, ScrollableLegendComponentOption, TooltipComponentOption,
    XAxisComponentOption, YAxisComponentOption,
} from "echarts";

export interface DynamicEChartOption extends EChartsCoreOption {
    legend: Omit<ScrollableLegendComponentOption, "data"> & { data: string[] };
    grid: GridComponentOption;
    dataZoom?: DataZoomComponentOption | DataZoomComponentOption[];
    series: EChartsCoreOption[];
    xAxis: XAxisComponentOption;
    yAxis: YAxisComponentOption;
    tooltip: TooltipComponentOption;
}

function offset(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/** Reserve default plot margins for native ECharts controls. Authored grid edges take precedence. */
export function layoutDynamicChart(option: DynamicEChartOption): DynamicEChartOption {
    const legend = { ...option.legend };
    const visible = legend.show !== false && Boolean(legend.data?.length);
    const vertical = legend.orient === "vertical";
    const top = legend.top !== undefined && legend.top !== "auto" && legend.top !== "bottom";
    const left = legend.left !== undefined && legend.left !== "auto" && legend.left !== "right";
    const legendHeight = Math.max(24, offset(legend.itemHeight) + 12, offset(legend.textStyle?.fontSize) + 12);
    const margins: Record<string, string | number> = { top: 12, right: 12, bottom: 10, left: 12 };
    if (vertical) {
        if (legend.left === undefined && legend.right === undefined) legend.right = 6;
        legend.top ??= 10;
        legend.bottom ??= 10;
        legend.width ??= 112;
        legend.textStyle = { width: typeof legend.width === "number" ? Math.max(24, legend.width - 24) : 88, overflow: "truncate", ...legend.textStyle };
        if (visible) margins[left ? "left" : "right"] = typeof legend.width === "number" ? legend.width + 20 : "27%";
    } else {
        legend.left ??= 10;
        legend.right ??= 10;
        if (!top && legend.top !== "bottom") legend.bottom ??= 0;
        if (visible) margins[top ? "top" : "bottom"] = offset(legend[top ? "top" : "bottom"]) + legendHeight;
    }
    if (!visible) legend.show = false;

    // Inside zoom consumes no space. Native sliders default to the edge of
    // the plot, above a lower legend or below an upper legend.
    const zooms = option.dataZoom == null ? undefined : [option.dataZoom].flat();
    const dataZoom = zooms?.map(zoom => {
        if (zoom.type !== "slider") return zoom;
        const slider = zoom as SliderDataZoomComponentOption;
        if (slider.orient === "vertical" || slider.yAxisIndex !== undefined && slider.xAxisIndex === undefined) {
            const width = slider.width ?? 16;
            if (slider.left !== undefined && slider.left !== "auto") {
                margins.left = Math.max(Number(margins.left) || 12, offset(slider.left) + offset(width) + 6);
                return { ...slider, width };
            }
            const right = slider.right ?? (vertical && visible && !left ? Number(margins.right) || 6 : 3);
            margins.right = Math.max(Number(margins.right) || 12, offset(right) + offset(width) + 6);
            return { ...slider, width, right };
        }
        const height = slider.height ?? 16;
        if (slider.top !== undefined) {
            margins.top = Math.max(Number(margins.top), offset(slider.top) + offset(height) + 6);
            return { ...slider, height };
        }
        const bottom = slider.bottom ?? (!vertical && !top && visible ? offset(legend.bottom) + legendHeight : 3);
        margins.bottom = Math.max(Number(margins.bottom), offset(bottom) + offset(height) + 8);
        return { ...slider, height, bottom };
    });
    return { ...option, legend, grid: { ...margins, ...option.grid }, ...(dataZoom ? { dataZoom } : {}) };
}
