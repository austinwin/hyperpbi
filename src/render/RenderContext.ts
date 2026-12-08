import { createContext } from "preact";
import { useContext } from "preact/hooks";
import { DataRow, NormalizedData } from "../data/normalizeData";
import { HyperPbiSchema } from "../schema/hyperpbiSchema";
import { RuntimeSettings } from "../runtime/runtimeSettings";
import { DashboardAction, DashboardState } from "./stateStore";
import { HyperPbiConfig } from "../config/hyperpbiConfig";
import { ExternalSelectionFailureReason, ExternalSelectionResult, InteractionDetails } from "../powerbi/interactionDiagnostics";
import { ExternalFilterResult } from "../powerbi/externalFilters";
import { FilterOperator } from "../schema/hyperpbiSchema";
import type { UiAction, UiActionResult } from "../actions/uiActionTypes";
import type { DatasetResult } from "../data/datasets";
import type { ProviderAccessState } from "../providers/providerTypes";
import type { MapViewportState } from "../components/maps/MapBlock";
import type { RemoteDataSourceStatus } from "../data/remoteDataSources";
import type { DynamicContext, DynamicEvent, DynamicTrigger } from "../fragments/fragmentTypes";

export interface ResolvedDatasetView {
    name: string;
    /** Root workspace source. Only "powerbi" carries report-model identity. Older test/adapter views may omit it and are treated as Power BI-rooted for compatibility. */
    sourceId?: string;
    rows: DataRow[];
    fields: NormalizedData["fields"];
    /** Row positions in the evaluated logical dataset before component interaction filtering. */
    rowIndices: number[];
    rowIndexAt?: (index: number) => number;
    rowKeys: string[];
    /** Contributing original Power BI data-view row positions for each logical row. */
    sourceRowIndices: number[][];
    sourceRowIndicesAt?: (index: number) => number[];
    /** Contributing original Power BI row keys/identities for each logical row. */
    sourceRowKeys: string[][];
    sourceRowKeysAt?: (index: number) => string[];
    totalRows: number;
}

export interface RenderContextValue {
    instanceId?: string;
    profiler?: import("./RuntimeProfiler").RuntimeProfiler;
    executionMode?: "dashboard" | "fragment";
    remoteSourceHost?: "web" | "powerbi";
    data: NormalizedData;
    sourceReadiness?: "ready" | "previewOnly" | "partial";
    sourceQueryRevision?: number;
    loadMoreRows?: () => boolean;
    rows: DataRow[];
    sourceRows: DataRow[];
    sourceRowKeys: string[];
    /** Unadapted rows and identities from the single Power BI data view. */
    powerBiSourceRows?: DataRow[];
    powerBiSourceRowKeys?: string[];
    getCalculatedMetrics?: (rows: DataRow[]) => NormalizedData["calculatedMetrics"];
    getRowsForComponent: (componentId: string) => DataRow[];
    getDatasetView?: (name?: string, componentId?: string) => ResolvedDatasetView | undefined;
    componentRows: (componentId: string) => number[];
    schema: HyperPbiSchema;
    settings: RuntimeSettings;
    state: DashboardState;
    /** Read the committed dashboard state when an event fires on a retained leaf. */
    getLatestContext?: () => RenderContextValue;
    dispatch: (action: DashboardAction) => void;
    warnings: string[];
    selectExternal: (rowIndices: number[], multiSelect?: boolean, details?: InteractionDetails) => ExternalSelectionResult;
    /** Select indices in the original Power BI source, bypassing component-dataset lineage adapters. */
    selectSourceRows?: (rowIndices: number[], multiSelect?: boolean, details?: InteractionDetails) => ExternalSelectionResult;
    clearExternal: (details?: InteractionDetails) => ExternalSelectionResult;
    applyExternalFilter: (field:string,operator:FilterOperator,value:unknown,details?:InteractionDetails) => ExternalFilterResult;
    clearExternalFilter: (details?:InteractionDetails) => ExternalFilterResult;
    reportInteraction: (details: InteractionDetails, reason?: ExternalSelectionFailureReason, rowIndices?: number[]) => void;
    config: HyperPbiConfig;
    webAccessAvailable: boolean;
    providerAccess?:ProviderAccessState;
    ownerByRuntimeId?: Readonly<Record<string, string>>;
    componentPathById?: Readonly<Record<string, string>>;
    // ── UI Actions ──
    executeUiAction: (action: UiAction | UiAction[], event?: Event) => UiActionResult;
    isOverlayOpen: (id: string) => boolean;
    overlayRuntime?: import("../components/overlays/overlayRuntime").OverlayRuntime;
    datasets?: Map<string,DatasetResult>;
    remoteSources?: Readonly<Record<string, RemoteDataSourceStatus>>;
    dynamicEvents?: Readonly<Record<string, DynamicEvent>>;
    dynamicState?: DynamicContext;
    dynamicEventKeys?: ReadonlySet<string>;
    emitDynamicEvent?: (source: string, event: DynamicTrigger["event"], values: DynamicContext) => void;
    datasetLineage?: number[][];
    datasetLineageAt?: (index: number) => number[];
    /** Internal interaction payload row indices are local to this dataset unless marked as Power BI source indices. */
    interactionIndexSpace?: "component" | "powerbi";
    /** Use original row keys for linked internal filtering while retaining semantic external-filter fields. */
    interactionUsesSourceIdentity?: boolean;
    mapCommands?: import("../maps/interactions/mapStudioCommands").MapCommandChannel;
    onMapViewportChange?: (mapId: string, viewport: MapViewportState) => void;
}

export const RenderContext = createContext<RenderContextValue | undefined>(undefined);
export function useRenderContext(): RenderContextValue {
    const value = useContext(RenderContext);
    if (!value) throw new Error("HyperPBI render context is unavailable.");
    return value;
}
