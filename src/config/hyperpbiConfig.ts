import type { BlockStoreMode } from "../blockstore/protocol";
import { MapBindingKeys, NormalizedField } from "../data/normalizeData";
import { parseJson } from "../utils/safeJson";
import { ProviderConfiguration } from "../providers/providerTypes";
import { defaultProviderConfig, validateProviderConfig } from "../providers/providerConfig";

export type DataLoadingMode = "adaptive" | "onDemand" | "fullDataset";
export type ChartSamplingAlgorithm = "auto" | "minmax" | "lttb" | "disabled";

export interface ChartSamplingConfig {
    algorithm?: ChartSamplingAlgorithm;
    targetPoints?: number;
    resampleOnZoom?: boolean;
}

export function resolveChartSampling(config: HyperPbiConfig): Required<ChartSamplingConfig> {
    return {
        algorithm: config.chartSampling?.algorithm ?? "auto",
        targetPoints: config.chartSampling?.targetPoints ?? 3_500,
        resampleOnZoom: config.chartSampling?.resampleOnZoom ?? true,
    };
}

export interface DataLoadingConfig {
    mode: DataLoadingMode;
    maxLoadedRows?: number;
    progressiveRendering?: boolean;
}

export function resolveDataLoading(config: HyperPbiConfig) {
    const mode = config.dataLoading?.mode ?? "fullDataset";
    return { mode, maxLoadedRows: config.dataLoading?.maxLoadedRows, progressiveRendering: config.dataLoading?.progressiveRendering ?? mode !== "fullDataset" };
}

export interface HyperPbiConfig {
    version: "1.0";
    bindings?: { map?: Partial<MapBindingKeys> };
    interactions?: { crossFilter?: boolean; multiSelect?: boolean; externalMode?: "auto" | "filter" | "selection" };
    renderer?: { showHeader?: boolean; showRowCount?: boolean; showStudioButton?: boolean; showDataLoadProgress?: boolean; profilePerformance?: boolean };
    dataLoading?: DataLoadingConfig;
    blockStore?: { mode?: BlockStoreMode; diagnostics?: boolean };
    chartSampling?: ChartSamplingConfig;
    security?: { cssMode?: "scoped" | "trusted"; htmlMode?: "sanitized" | "trusted"; svgMode?: "sanitized" | "trusted"; showSanitizerWarnings?: boolean };
    providers?: ProviderConfiguration;
    fields?: { aliases?: Record<string,string> };
    maps?: { publishedMaps?: import("../maps/imports/mapImportTypes").PublishedMapCatalogEntry[] };
    motion?: { enabled?: boolean; reducedMotion?: "respect-system" | "always-reduce" | "never-reduce"; maxConcurrentAnimations?: number };
}

export const defaultConfig: HyperPbiConfig = {
    version: "1.0",
    bindings: { map: {} },
    interactions: { crossFilter: true, multiSelect: true, externalMode: "auto" },
    renderer: { showHeader: false, showRowCount: false, showStudioButton: true },
    dataLoading: { mode: "fullDataset" },
    security: { cssMode: "scoped", htmlMode: "sanitized", svgMode: "sanitized", showSanitizerWarnings: false },
    providers: defaultProviderConfig,
    fields: { aliases: {} },
    motion: { enabled: true, reducedMotion: "respect-system", maxConcurrentAnimations: 12 }
};

export const defaultConfigJson = JSON.stringify(defaultConfig, null, 2);

export function parseConfig(text: string): { config?: HyperPbiConfig; errors: string[] } {
    const parsed = parseJson(text || defaultConfigJson);
    if (parsed.error) return { errors: [`Configuration JSON: ${parsed.error}`] };
    if (!parsed.value || typeof parsed.value !== "object") return { errors: ["Configuration must be a JSON object."] };
    const candidate = parsed.value as Partial<HyperPbiConfig>;
    if (candidate.version && candidate.version !== "1.0") return { errors: [`Unsupported configuration version: ${candidate.version}`] };
    const providers: ProviderConfiguration = { ...defaultConfig.providers, ...candidate.providers, basemap: { provider: candidate.providers?.basemap?.provider ?? defaultConfig.providers?.basemap?.provider ?? "none", enabled: candidate.providers?.basemap?.enabled ?? defaultConfig.providers?.basemap?.enabled ?? false, ...defaultConfig.providers?.basemap, ...candidate.providers?.basemap }, geocoder: { provider: candidate.providers?.geocoder?.provider ?? defaultConfig.providers?.geocoder?.provider ?? "none", enabled: candidate.providers?.geocoder?.enabled ?? defaultConfig.providers?.geocoder?.enabled ?? false, ...defaultConfig.providers?.geocoder, ...candidate.providers?.geocoder } };
    const config: HyperPbiConfig = { ...defaultConfig, ...candidate, version: "1.0", dataLoading: candidate.dataLoading, bindings: { ...defaultConfig.bindings, ...candidate.bindings }, interactions: { ...defaultConfig.interactions, ...candidate.interactions }, renderer: { ...defaultConfig.renderer, ...candidate.renderer }, security: { ...defaultConfig.security, ...candidate.security }, fields:{...defaultConfig.fields,...candidate.fields,aliases:{...defaultConfig.fields?.aliases,...candidate.fields?.aliases}}, motion:{...defaultConfig.motion,...candidate.motion}, providers };
    const errors = validateProviderConfig(config.providers);
    const loading = config.dataLoading;
    if (loading !== undefined) {
        if (!loading || !["adaptive", "onDemand", "fullDataset"].includes(loading.mode)) errors.push("dataLoading.mode must be adaptive, onDemand, or fullDataset.");
        if (loading?.maxLoadedRows !== undefined && (!Number.isSafeInteger(loading.maxLoadedRows) || loading.maxLoadedRows < 1)) errors.push("dataLoading.maxLoadedRows must be a positive integer. Omit it for unlimited loading.");
        if (loading?.progressiveRendering !== undefined && typeof loading.progressiveRendering !== "boolean") errors.push("dataLoading.progressiveRendering must be a boolean.");
    }
    const blockStore = config.blockStore;
    if (blockStore !== undefined) {
        if (!blockStore || typeof blockStore !== "object" || Array.isArray(blockStore)) errors.push("blockStore must be a settings object.");
        else {
            if (blockStore.mode !== undefined && !["auto", "standard", "blockStore"].includes(blockStore.mode)) errors.push("blockStore.mode must be auto, standard, or blockStore.");
            if (blockStore.diagnostics !== undefined && typeof blockStore.diagnostics !== "boolean") errors.push("blockStore.diagnostics must be a boolean.");
        }
    }
    const sampling = config.chartSampling;
    if (sampling !== undefined) {
        if (!sampling || typeof sampling !== "object" || Array.isArray(sampling)) errors.push("chartSampling must be a settings object.");
        else {
            if (sampling.algorithm !== undefined && !["auto", "minmax", "lttb", "disabled"].includes(sampling.algorithm)) errors.push("chartSampling.algorithm must be auto, minmax, lttb, or disabled.");
            if (sampling.targetPoints !== undefined && (!Number.isSafeInteger(sampling.targetPoints) || sampling.targetPoints < 1)) errors.push("chartSampling.targetPoints must be a positive integer.");
            if (sampling.resampleOnZoom !== undefined && typeof sampling.resampleOnZoom !== "boolean") errors.push("chartSampling.resampleOnZoom must be a boolean.");
        }
    }
    if (config.renderer?.showDataLoadProgress !== undefined && typeof config.renderer.showDataLoadProgress !== "boolean") errors.push("renderer.showDataLoadProgress must be a boolean.");
    if (config.renderer?.profilePerformance !== undefined && typeof config.renderer.profilePerformance !== "boolean") errors.push("renderer.profilePerformance must be a boolean.");
    if (config.maps?.publishedMaps !== undefined && (!Array.isArray(config.maps.publishedMaps) || config.maps.publishedMaps.some(item => !item || typeof item.name !== "string" || typeof item.manifestUrl !== "string" || !/^https:\/\//i.test(item.manifestUrl)))) errors.push("maps.publishedMaps must contain named public HTTPS manifest URLs.");
    if (config.security?.cssMode && !["scoped", "trusted"].includes(config.security.cssMode)) errors.push("security.cssMode must be scoped or trusted.");
    if (config.security?.htmlMode && !["sanitized", "trusted"].includes(config.security.htmlMode)) errors.push("security.htmlMode must be sanitized or trusted.");
    if (config.security?.svgMode && !["sanitized", "trusted"].includes(config.security.svgMode)) errors.push("security.svgMode must be sanitized or trusted.");
    if (config.interactions?.externalMode && !["auto", "filter", "selection"].includes(config.interactions.externalMode)) errors.push("interactions.externalMode must be auto, filter, or selection.");
    if (config.motion?.reducedMotion && !["respect-system", "always-reduce", "never-reduce"].includes(config.motion.reducedMotion)) errors.push("motion.reducedMotion must be respect-system, always-reduce, or never-reduce.");
    if (config.motion?.maxConcurrentAnimations !== undefined && (!Number.isInteger(config.motion.maxConcurrentAnimations) || config.motion.maxConcurrentAnimations < 0 || config.motion.maxConcurrentAnimations > 50)) errors.push("motion.maxConcurrentAnimations must be an integer from 0 through 50.");
    if (config.providers?.mode && !["core", "maps"].includes(config.providers.mode)) errors.push("providers.mode must be core or maps.");
    if (config.providers?.basemap?.provider && !["none", "osm", "customTile"].includes(config.providers.basemap.provider)) errors.push("Unknown basemap provider.");
    if (config.providers?.geocoder?.provider && !["none", "nominatim", "arcgis", "custom"].includes(config.providers.geocoder.provider)) errors.push("Unknown geocoder provider.");
    const aliases=Object.values(config.fields?.aliases??{});if(aliases.some(alias=>!/^[A-Za-z][A-Za-z0-9]*$/.test(alias)))errors.push("Field alias overrides must be simple identifiers.");if(new Set(aliases).size!==aliases.length)errors.push("Field alias overrides must be unique.");
    return { config, errors };
}

export function resolveConfiguredField(fields: Record<string, NormalizedField>, reference: string | undefined): string | undefined {
    if (!reference) return undefined;
    return fields[reference] ? reference : undefined;
}
