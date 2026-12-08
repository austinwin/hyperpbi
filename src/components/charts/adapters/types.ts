import type { DynamicEChartOption } from "../dynamicChartLayout";
import type { EChartsCoreOption } from "echarts/core";
import type { DataRow, NormalizedField } from "../../../data/normalizeData";
import type { ChartComponent } from "../../../schema/hyperpbiSchema";
import type { RuntimeSettings } from "../../../runtime/runtimeSettings";

export interface ChartHierarchyNode {
    id: string;
    parentId?: string;
    path: readonly string[];
    category: string;
    label: string;
    level: number;
    value: number;
}

export interface ChartDatumBinding {
    hierarchy?: ChartHierarchyNode;
    seriesIndex: number;
    dataIndex: number;
    dataType?: "node" | "edge";
    sourceRowIndices: number[];
    field?: string;
    value?: unknown;
    xValue?: number;
}

export interface ChartBuildResult {
    option: EChartsCoreOption;
    bindings: ChartDatumBinding[];
    bindingAt?: (seriesIndex: number, dataIndex: number) => ChartDatumBinding | undefined;
    selectedBindings?: (selected: ReadonlySet<number>) => ChartDatumBinding[];
    tooltipFormatter?: (decimals?: number) => DynamicEChartOption["tooltip"]["formatter"];
    warnings: string[];
}
export interface ChartBuildContext {
    theme: RuntimeSettings["theme"];
    sourceRows: DataRow[];
    sourceRowKeys: string[];
    sourceIndex: Map<DataRow, number>;
    sourceIndicesForRow?: (row: DataRow) => number[];
    /** Original rows when a plotted row has one direct Power BI identity. */
    identitySourceRows?: DataRow[];
    fields?: Record<string, NormalizedField>;
    buildBindings?: boolean;
}

export interface ChartAdapter<T extends { type: string } = ChartComponent> {
    type: T["type"];
    fields(component: T): string[];
    build(component: T, rows: DataRow[], context: ChartBuildContext): ChartBuildResult;
}
