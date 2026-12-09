import type { FieldOrigin, QueryAggregation } from "./fieldMetadata";
import type { RuntimePerformance } from "./runtimePerformance";

export type Primitive = string | number | boolean | Date | null | undefined;
export type DataRow = Record<string, Primitive>;

export interface NormalizedField {
    key: string;
    blockStoreType?: import("../blockstore/protocol").BlockStoreType;
    displayName: string;
    queryName?: string;
    sourceTable?: string;
    sourceColumn?: string;
    qualifiedName?: string;
    type: "measure" | "date" | "latitude" | "longitude" | "geometry" | "schema" | "dimension";
    format?: string;
    roles: string[];
    /** Power BI metadata classification. Kept optional for persisted/test data compatibility. */
    kind?: "column" | "measure" | "unknown";
    /** Primitive metadata type used by the AI-facing semantic manifest. */
    dataType?: "text" | "number" | "boolean" | "date" | "datetime" | "unknown";
    /** Visual-query summarization applied by Power BI to an underlying model column. */
    queryAggregation?: QueryAggregation;
    /** True only when queryAggregation wraps a model column rather than identifying a model measure. */
    isImplicitAggregation?: boolean;
    /** Stable metadata provenance used by validation and external-filter diagnostics. */
    origin?: FieldOrigin;
    /** Direct field dependencies for safe calculated fields; never a Power BI model target. */
    dependencies?: string[];
}

export type MapLocationMode = "geometry" | "latLon" | "xy" | "address" | "none";
export type MapFeatureType = "point" | "line" | "polygon" | "geometry" | "address";

export interface MapBindingKeys {
    layer?: string;
    type?: string;
    latitude?: string;
    longitude?: string;
    x?: string;
    y?: string;
    address?: string;
    city?: string;
    state?: string;
    zip?: string;
    geometry?: string;
    color?: string;
    size?: string;
    tooltip: string[];
    details: string[];
}

export interface NormalizedMapFeature {
    id: string;
    rowIndex: number;
    rowKey: string;
    type: MapFeatureType;
    geometry: GeoJSON.GeoJsonObject | null;
    lat: number | null;
    lon: number | null;
    x: number | null;
    y: number | null;
    address: string | null;
    colorValue: Primitive;
    sizeValue: number | null;
    properties: Record<string, Primitive>;
    row: DataRow;
}

export interface NormalizedMapLayer { name: string; features: NormalizedMapFeature[]; }

export type MapCoordinateDiagnosticCode =
    | "MAP_COORDINATE_QUERY_AGGREGATED"
    | "MAP_COORDINATE_NON_NUMERIC"
    | "MAP_COORDINATE_OUT_OF_RANGE"
    | "MAP_COORDINATE_PAIR_INCOMPLETE"
    | "MAP_COORDINATE_ROWS_DROPPED"
    | "MAP_COORDINATE_BINDING_VALID";
export interface MapCoordinateDiagnostic {
    code: MapCoordinateDiagnosticCode;
    severity: "info" | "warning" | "error";
    message: string;
    fieldKey?: string;
    fieldDisplayName?: string;
    queryName?: string;
    queryAggregation?: QueryAggregation;
    sourceTable?: string;
    sourceColumn?: string;
    roles?: string[];
}
export interface MapCoordinateCounts {
    dataViewRowCount: number;
    validPairCount: number;
    invalidPairCount: number;
    incompletePairCount: number;
    nonNumericPairCount: number;
    outOfRangePairCount: number;
}

export interface MapLocationCounts {
    totalInputRows: number;
    validFeatureCount: number;
    incompletePairCount: number;
    nonNumericCount: number;
    outOfRangeCount: number;
    geometryParseFailureCount: number;
    filteredRowCount: number;
}

export interface NormalizedMapData {
    hasGeometry: boolean;
    hasLatLon: boolean;
    hasXY: boolean;
    hasAddress: boolean;
    mode: MapLocationMode;
    bindings: MapBindingKeys;
    layers: NormalizedMapLayer[];
    warnings: string[];
    invalidFeatureCount: number;
    diagnostics?: MapCoordinateDiagnostic[];
    coordinateCounts?: MapCoordinateCounts;
    locationCounts?: MapLocationCounts;
    displayedCandidates?: number;
    availableLayerValues?: string[];
    requestedLayerFound?: boolean;
}

export interface Aggregates {
    count: number;
    sum: Record<string, number>;
    avg: Record<string, number>;
    min: Record<string, number>;
    max: Record<string, number>;
    distinctCount: Record<string, number>;
    first: Record<string, Primitive>;
}

export interface DataLoadStatus {
    blockStore?: import("../blockstore/session").BlockStoreDiagnostics;
    /** Elapsed host continuation time for the current query. */
    hostWaitMs?: number;
    loadedRowCount: number;
    mode?: import("../config/hyperpbiConfig").DataLoadingMode;
    moreRowsAvailable: boolean;
    fetchInProgress?: boolean;
    completeness?: "loading" | "partial" | "limited" | "complete" | "incomplete";
    /** The renderer is holding a snapshot from the previous query. */
    stale?: boolean;
    /** Rows are a Studio sample pending publication of the query. */
    previewOnly?: boolean;
    canRequestMore?: boolean;
    maxLoadedRows?: number;
    segments?: number;
    message?: string;
    diagnosticCode?: "HOST_QUERY_UNAVAILABLE" | "HOST_FETCH_REJECTED" | "HOST_FETCH_FAILED" | "HOST_TIMEOUT" | "HOST_METADATA_MISMATCH" | "HOST_SEGMENT_INVALID" | "RUNTIME_INGESTION_FAILED" | "BLOCKSTORE_INVALID";
    failureSource?: "powerbi" | "hyperpbi";
    queryRevision?: number;
    fieldCount?: number;
    ignoredSegments?: number;
}

export interface NormalizedData {
    fields: Record<string, NormalizedField>;
    rows: DataRow[];
    rowKeys: string[];
    aggregates: Aggregates;
    map: NormalizedMapData;
    schemaFromField?: string;
    calculatedMetrics?: Record<string, Primitive>;
    loadStatus?: DataLoadStatus;
    /** Analytical templates evaluated against a partial Power BI result must withhold totals. */
    suppressHostAnalytics?: boolean;
    performance?: RuntimePerformance;
    /** True only for a declared remote source before its real response schema is available. */
    dynamicSchema?: boolean;
}
