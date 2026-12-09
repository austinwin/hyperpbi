"use strict";

import powerbi from "powerbi-visuals-api";
import { Fragment, h, render } from "preact";
import { FormattingSettingsService } from "powerbi-visuals-utils-formattingmodel";
import "./../style/visual.less";
import { NormalizedData } from "./data/normalizeData";
import { IncrementalData, type DataOperation } from "./powerbi/IncrementalData";
import { BlockStoreData, hasBlockStoreBinding } from "./powerbi/BlockStoreData";
import type { BlockStoreMode } from "./blockstore/protocol";
import { BlockStoreDiagnostics } from "./components/system/BlockStoreDiagnostics";
import { defaultConfigJson, parseConfig, resolveDataLoading, type DataLoadingMode } from "./config/hyperpbiConfig";
import { HyperPbiStudio } from "./editor/HyperPbiStudio";
import { LandingPage } from "./editor/LandingPage";
import { SetupExperience } from "./editor/SetupExperience";
import { HyperPbiRoot } from "./render/HyperPbiRoot";
import { ViewerRenderStability } from "./render/ViewerRenderStability";
import { createDefaultSchema } from "./schema/defaultSchema";
import { HyperPbiSchema } from "./schema/hyperpbiSchema";
import { validateReferences } from "./schema/validateReferences";
import { toRuntimeSettings, VisualFormattingSettingsModel } from "./settings";
import { createInstanceId } from "./utils/ids";
import { parseJson } from "./utils/safeJson";
import { persistVisualState, readVisualState } from "./powerbi/visualState";
import { prepareRuntimeData } from "./editor/prepareAuthoringData";
import { defaultStudioLayout } from "./editor/studioLayout";
import { prepareSpecification } from "./schema/prepareSpecification";
import { createInteractionDiagnostics, ExternalSelectionFailureReason, ExternalSelectionResult, InteractionDetails, InteractionDiagnostics } from "./powerbi/interactionDiagnostics";
import { ExternalFilterResult } from "./powerbi/externalFilters";
import { FilterOperator } from "./schema/hyperpbiSchema";
import type { ProviderAccessState } from "./providers/providerTypes";
import { providerServiceOrigin } from "./providers/providerPolicy";
import { EXTERNAL_PROVIDERS_AVAILABLE } from "./providers/providerBuild";
import { configuredMapEndpoints } from "./providers/configuredMapEndpoints";
import { shouldRenderLandingPage } from "./powerbi/visualRuntimeMode";
import { PowerBiHostBridge } from "./powerbi/PowerBiHostBridge";
import { configuredRemoteDataEndpoints } from "./data/remoteDataSources";
import type { RuntimePhase } from "./data/runtimePerformance";
import { DataLoadNotice } from "./components/system/DataLoadNotice";

import VisualConstructorOptions = powerbi.extensibility.visual.VisualConstructorOptions;
import VisualUpdateOptions = powerbi.extensibility.visual.VisualUpdateOptions;
import IVisual = powerbi.extensibility.visual.IVisual;

export class Visual implements IVisual {
    private readonly target: HTMLElement;
    private readonly host: powerbi.extensibility.visual.IVisualHost;
    private readonly selectionManager: powerbi.extensibility.ISelectionManager;
    private readonly hostBridge: PowerBiHostBridge;
    private readonly instanceId = createInstanceId();
    private readonly formattingSettingsService = new FormattingSettingsService();
    private readonly viewerRenderStability = new ViewerRenderStability(900);
    private formattingSettings = new VisualFormattingSettingsModel();
    private runtimeSettings = toRuntimeSettings(this.formattingSettings);
    private runtimeSettingsSignature = JSON.stringify(this.runtimeSettings);
    private progressFrame?: number;
    private readonly standardData = new IncrementalData();
    private blockStoreData?: BlockStoreData;
    private unresolvedBlockStoreRequest = false;
    private blockStoreMode: BlockStoreMode = "auto";
    private lastBlockStoreView?: WeakRef<powerbi.DataView>;
    private get ingestion(): IncrementalData | BlockStoreData { return this.blockStoreData ?? this.standardData; }
    private data = this.ingestion.data;
    private specification = "";
    private configuration = defaultConfigJson;
    private editMode = powerbi.EditMode.Default;
    private draftSpecification?: string;
    private draftConfiguration?: string;
    private renderMs = 0;
    private studioLayout = JSON.stringify(defaultStudioLayout);
    private webAccessAvailable = false;
    private providerAccess:ProviderAccessState={tiles:{allowed:false,reason:"Provider access has not been checked."},geocoder:{allowed:false,reason:"Provider access has not been checked."}};
    private providerAccessSequence=0;private providerAccessSignature="";
    private interactionDiagnostics: InteractionDiagnostics = createInteractionDiagnostics(false, false, 0);
    private nextFetchQueued?: ReturnType<typeof setTimeout>;
    private fetchTimeout?: ReturnType<typeof setTimeout>;
    private destroyed = false;
    private loadingMode: DataLoadingMode = "fullDataset";
    private requestedWindow?: number;
    private requestedFullDataset?: number;
    private parsedSpecification?: { text: string; aliasKey: string; fields: NormalizedData["fields"]; result: ReturnType<Visual["parseSpecification"]> };
    private configCache?: { text: string; result: ReturnType<typeof parseConfig> };
    private referenceCache?: { schema: HyperPbiSchema; fields: NormalizedData["fields"]; warnings: string[] };
    private providerInput?: { specification: string; configuration: string };
    private lastDataView?: powerbi.DataView;

    constructor(options?: VisualConstructorOptions) {
        if (!options) throw new Error("HyperPBI requires Power BI visual constructor options.");
        this.target = options.element; this.host = options.host; this.selectionManager = this.host.createSelectionManager();
        this.hostBridge = new PowerBiHostBridge({ host: this.host, selectionManager: this.selectionManager, selectionRowCount: () => this.ingestion.selectionCount ? this.data.rows.length : 0, selectionIdForRow: index => this.ingestion.getSelectionId(this.host, index), fields: () => this.data.fields, interactionsEnabled: () => this.runtimeSettings.enableInteractions });
        this.syncLoadingPolicy();
        this.target.classList.add("hyperpbi-visual-host");
        void this.checkProviderAccess();
    }

    public update(options: VisualUpdateOptions): void {
        try { this.updateFromHost(options); }
        catch (error) {
            this.clearFetchTimeout();
            this.ingestion.markIncomplete("HyperPBI could not process the host update. Refresh and capture RUNTIME_INGESTION_FAILED for support.", "RUNTIME_INGESTION_FAILED");
            this.data = this.ingestion.data;
            render(h(DataLoadNotice, { status: this.data.loadStatus, onRetry: this.retryData }), this.target);
            this.host.eventService?.renderingFailed(options, error instanceof Error ? error.message : "HyperPBI runtime failure");
        }
    }

    private updateFromHost(options: VisualUpdateOptions): void {
        if (this.destroyed) return;
        const started = performance.now(); this.host.eventService?.renderingStarted(options);
        const dataView = options.dataViews?.[0];
        const operation: DataOperation = options.operationKind === powerbi.VisualDataChangeOperationKind.Segment ? "segment"
            : options.operationKind === powerbi.VisualDataChangeOperationKind.Append ? "append" : "replace";
        // Segment callbacks carry data for the active query. Formatting,
        // persisted edits, and provider access are handled by regular updates.
        if (operation !== "replace" && (options.editMode === undefined || options.editMode === this.editMode)) {
            this.acceptData(dataView, operation, started);
            this.finishHostUpdate(options, started, "hostSegment");
            this.scheduleFetch();
            return;
        }
        const previousEditMode = this.editMode;
        const nextEditMode = options.editMode ?? this.editMode;
        const resizeMask = powerbi.VisualUpdateType.Resize | powerbi.VisualUpdateType.ResizeEnd;
        if (operation === "replace" && options.operationKind === undefined && nextEditMode === previousEditMode &&
            (options.type & resizeMask) !== 0 && (options.type & ~resizeMask) === 0 && this.target.firstChild) {
            if (!this.ingestion.syncMetadata(dataView)) {
                this.finishHostUpdate(options, started, "hostResize");
                return;
            }
            if (!this.ingestion.fetchPending) this.clearFetchTimeout();
            this.data = this.ingestion.data;
            this.hostBridge.dataUpdated();
        }
        if (dataView) {
            this.formattingSettings = this.formattingSettingsService.populateFormattingSettingsModel(VisualFormattingSettingsModel, dataView);
            const nextSettings = toRuntimeSettings(this.formattingSettings);
            const signature = JSON.stringify(nextSettings);
            if (signature !== this.runtimeSettingsSignature) {
                this.runtimeSettingsSignature = signature;
                this.runtimeSettings = nextSettings;
            }
        }
        const leavingNativeEditor = previousEditMode === powerbi.EditMode.Advanced && nextEditMode !== powerbi.EditMode.Advanced && Boolean(this.draftSpecification);
        if (leavingNativeEditor && this.draftSpecification && this.draftConfiguration !== undefined &&
            this.parseSpecification(this.draftSpecification).schema && !this.readConfig(this.draftConfiguration).errors.length) {
            this.specification = this.draftSpecification;
            this.configuration = this.draftConfiguration;
            this.draftSpecification = this.draftConfiguration = undefined;
            persistVisualState(this.host, { specification: this.specification, configuration: this.configuration });
        } else {
            const persisted = readVisualState(dataView);
            if (persisted.specification !== undefined) this.specification = persisted.specification;
            if (persisted.configuration !== undefined || persisted.specification?.trim()) {
                this.configuration = persisted.configuration || (this.specification.trim() ? "{}" : defaultConfigJson);
            }
            if (persisted.studioLayout !== undefined) this.studioLayout = persisted.studioLayout;
        }
        this.editMode = nextEditMode;
        const previousBlockMode = this.blockStoreMode;
        this.syncLoadingPolicy();
        const dataUpdate = (options.type & powerbi.VisualUpdateType.Data) !== 0 || options.operationKind !== undefined;
        const changedTransport = operation === "replace" && this.syncTransport(dataView);
        const changedExplicitMode = previousBlockMode !== this.blockStoreMode && Boolean(this.blockStoreData) &&
            (previousBlockMode === "standard" || this.blockStoreMode === "standard");
        if (dataUpdate || changedTransport || changedExplicitMode) {
            const previousView = this.blockStoreData ? this.lastBlockStoreView?.deref() : this.lastDataView;
            const repeatedView = !changedTransport && !changedExplicitMode && operation === "replace" && dataView && ((dataView === previousView && (!this.blockStoreData || options.operationKind === undefined)) ||
                (!this.blockStoreData && options.operationKind === undefined && dataView.table?.rows && dataView.table.rows === previousView?.table?.rows));
            if (repeatedView && this.ingestion.syncMetadata(dataView)) {
                if (!this.ingestion.fetchPending) this.clearFetchTimeout();
                this.hostBridge.dataUpdated();
                this.data = this.ingestion.data;
            }
            if (!repeatedView && this.ingestion.accept(dataView, operation)) {
                if (operation === "replace") this.hostBridge.dataUpdated();
                this.clearFetchTimeout();
                this.data = this.ingestion.data;
                if (this.blockStoreData) this.lastBlockStoreView = dataView && new WeakRef(dataView);
                else this.lastDataView = dataView;
            }
        } else if (this.ingestion.syncMetadata(dataView)) {
            if (!this.ingestion.fetchPending) this.clearFetchTimeout();
            this.hostBridge.dataUpdated();
            this.data = this.ingestion.data;
        }
        void this.checkProviderAccess();
        this.interactionDiagnostics = { ...this.interactionDiagnostics, externalInteractionEnabled: this.runtimeSettings.enableInteractions, hostAllowsInteractions: this.host.hostCapabilities.allowInteractions === true, selectionIdentityCount: this.ingestion.selectionCount };
        this.renderMs = performance.now() - started;
        this.renderCurrent();
        if (previousEditMode !== this.editMode && this.editMode === powerbi.EditMode.Advanced && this.profilingEnabled()) {
            this.ingestion.performance.record("editorStart", started);
        }
        this.finishHostUpdate(options, started, dataUpdate ? "hostData" : "hostPresentation");
        this.scheduleFetch();
    }

    private profilingEnabled(): boolean {
        return this.runtimeSettings.debug.showPerformance || this.configCache?.result.config?.renderer?.profilePerformance === true;
    }

    private finishHostUpdate(options: VisualUpdateOptions, started: number, phase: RuntimePhase): void {
        if (this.profilingEnabled()) this.ingestion.performance.record(phase, started);
        this.host.eventService?.renderingFinished(options);
    }

    private acceptData(dataView: powerbi.DataView | undefined, operation: DataOperation, started: number): void {
        const blockStoreSegment = hasBlockStoreBinding(dataView);
        if (blockStoreSegment && !this.blockStoreData) this.unresolvedBlockStoreRequest = false;
        if (blockStoreSegment !== Boolean(this.blockStoreData) || !this.ingestion.accept(dataView, operation)) return;
        this.clearFetchTimeout();
        this.data = this.ingestion.data;
        this.interactionDiagnostics = { ...this.interactionDiagnostics, selectionIdentityCount: this.ingestion.selectionCount };
        this.renderMs = performance.now() - started;
        if (this.data.loadStatus?.completeness === "loading") {
            if (this.progressFrame === undefined) this.progressFrame = requestAnimationFrame(() => {
                this.progressFrame = undefined;
                this.renderCurrent();
            });
            return;
        }
        this.renderCurrent();
    }

    private renderCurrent(): void {
        if (this.destroyed) return;
        if (this.progressFrame !== undefined) cancelAnimationFrame(this.progressFrame);
        this.progressFrame = undefined;
        const settings = this.runtimeSettings;
        if (this.editMode === powerbi.EditMode.Advanced) {
            this.viewerRenderStability.reset();
            const initialSpec = this.specification || JSON.stringify(createDefaultSchema(this.data), null, 2);
            render(h(HyperPbiStudio, { instanceId: this.instanceId, data: this.data, onRetryData: this.retryData, onLoadMoreData: this.loadingMode !== "fullDataset" ? this.loadMoreData : undefined, onLoadAllData: this.loadingMode !== "fullDataset" ? this.loadAllData : undefined, settings, initialSpecification: initialSpec, initialConfiguration: this.configuration || defaultConfigJson, initialDraftSpecification: this.draftSpecification, initialDraftConfiguration: this.draftConfiguration, initialLayout: this.studioLayout, onSave: this.saveAndCloseStudio, onDraftChange: this.captureDraft, onLayoutChange: this.saveStudioLayout, selectionIdentityCount: this.ingestion.selectionCount, hostAllowsInteractions: this.host.hostCapabilities.allowInteractions === true, initialInteractionDiagnostics: this.interactionDiagnostics, selectExternal: this.selectRows, clearExternal: this.clearSelection, applyExternalFilter:this.applyFilter,clearExternalFilter:this.clearFilter, initialEditorTab: "ai", webAccessAvailable: this.webAccessAvailable,providerAccess:this.providerAccess,remoteSourceHost:"powerbi" }), this.target);
            return;
        }
        if (this.blockStoreData && this.data.loadStatus?.completeness !== "complete") {
            this.viewerRenderStability.reset();
            const diagnostics = this.readConfig(this.configuration).config?.blockStore?.diagnostics;
            render(h("div", { class: "hyperpbi-root" },
                h(DataLoadNotice, { status: this.data.loadStatus, onRetry: this.retryData }),
                diagnostics && h(BlockStoreDiagnostics, { status: this.data.loadStatus })
            ), this.target);
            return;
        }
        if (shouldRenderLandingPage(this.data, this.specification)) {
            this.viewerRenderStability.reset();
            render(h(LandingPage, {}), this.target);
            return;
        }
        if (!this.specification.trim()) {
            this.viewerRenderStability.reset();
            const showProgress = this.readConfig(this.configuration).config?.renderer?.showDataLoadProgress;
            const showBlockStore = this.readConfig(this.configuration).config?.blockStore?.diagnostics;
            render(h(Fragment, null,
                showBlockStore && h(BlockStoreDiagnostics, { status: this.data.loadStatus }),
                h(SetupExperience, { data: this.data, showProgress, onRetry: this.retryData, onLoadMore: this.loadingMode !== "fullDataset" ? this.loadMoreData : undefined, onLoadAll: this.loadingMode !== "fullDataset" ? this.loadAllData : undefined })
            ), this.target);
            return;
        }

        const schemaResult = this.parseSpecification(this.specification);
        const configResult = this.readConfig(this.configuration);
        if (!schemaResult.schema || !configResult.config) {
            this.renderViewerFailure([...schemaResult.errors, ...configResult.errors]);
            return;
        }

        const runtimeData = prepareRuntimeData(this.data, schemaResult.schema, configResult.config);
        if (!runtimeData.data) {
            this.renderViewerFailure(runtimeData.errors);
            return;
        }

        if (this.referenceCache?.schema !== schemaResult.schema || this.referenceCache.fields !== runtimeData.data.fields) {
            this.referenceCache = {
                schema: schemaResult.schema, fields: runtimeData.data.fields,
                warnings: validateReferences(schemaResult.schema, runtimeData.data),
            };
        }
        this.viewerRenderStability.markSuccess();
        render(h(HyperPbiRoot, { instanceId: this.instanceId, schema: schemaResult.schema, data: runtimeData.data, settings, config: configResult.config, referenceWarnings: this.referenceCache?.warnings, renderMs: this.renderMs, selectExternal: this.selectRows, clearExternal: this.clearSelection, applyExternalFilter:this.applyFilter,clearExternalFilter:this.clearFilter, reportInteraction: this.reportInteraction, webAccessAvailable: this.webAccessAvailable,providerAccess:this.providerAccess,remoteSourceHost:"powerbi",onRetryData:this.retryData,onLoadMoreData:this.loadingMode !== "fullDataset" ? this.loadMoreData : undefined,onLoadAllData:this.loadingMode !== "fullDataset" ? this.loadAllData : undefined,ownerByRuntimeId:schemaResult.ownerByRuntimeId,componentPathById:schemaResult.componentPathById }), this.target);
    }

    private renderViewerFailure(errors: string[]): void {
        const signature = JSON.stringify([
            this.specification,
            this.configuration,
            Object.keys(this.data.fields).sort(),
            errors
        ]);

        this.viewerRenderStability.fail(signature, {
            showLoading: () => render(
                h("div", {
                    class: "hyperpbi-root",
                    role: "status",
                    "aria-live": "polite",
                    style: {
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        padding: "16px",
                        background: "var(--hp-surface, #ffffff)",
                        color: "var(--hp-text, #182433)"
                    }
                }, h("div", {
                    style: {
                        fontSize: "12px",
                        color: "color-mix(in srgb, var(--hp-text, #182433) 62%, transparent)"
                    }
                }, "Loading visual…")),
                this.target
            ),
            showFailure: () => render(
                h("div", {
                    class: "hyperpbi-root",
                    role: "alert",
                    style: {
                        display: "flex",
                        alignItems: "center",
                        justifyContent: "center",
                        padding: "20px",
                        background: "var(--hp-surface, #ffffff)",
                        color: "var(--hp-text, #182433)"
                    }
                }, h("div", {
                    style: {
                        width: "min(420px, 100%)",
                        padding: "14px 16px",
                        border: "1px solid var(--hp-border, #dce1e7)",
                        borderRadius: "8px",
                        background: "var(--hp-surface, #ffffff)"
                    }
                },
                    h("div", { style: { fontSize: "13px", fontWeight: 650 } }, "Unable to load this visual."),
                    h("div", {
                        style: {
                            marginTop: "4px",
                            fontSize: "11px",
                            lineHeight: 1.45,
                            color: "color-mix(in srgb, var(--hp-text, #182433) 62%, transparent)"
                        }
                    }, "Report authors can open Edit to review the visual configuration.")
                )),
                this.target
            )
        });
    }

    private async checkProviderAccess():Promise<void>{
        if(!EXTERNAL_PROVIDERS_AVAILABLE)return;
        const activeConfiguration=this.editMode===powerbi.EditMode.Advanced&&this.draftConfiguration?this.draftConfiguration:this.configuration;
        const activeSpecification=this.editMode===powerbi.EditMode.Advanced&&this.draftSpecification?this.draftSpecification:this.specification;
        if (this.providerInput?.specification === activeSpecification && this.providerInput.configuration === activeConfiguration) return;
        this.providerInput = { specification: activeSpecification, configuration: activeConfiguration };
        const providers=parseConfig(activeConfiguration||defaultConfigJson).config?.providers;
        const tile=providers?.basemap?.enabled?providers.basemap.tileUrl:undefined;
        const geocoder=providers?.geocoder?.enabled&&providers.geocoder.provider!=="none"?providers.geocoder.endpoint:undefined;
        const parsedSpecification=parseJson(activeSpecification).value;
        const serviceEndpoints=[...new Set([...configuredMapEndpoints(activeSpecification),...configuredRemoteDataEndpoints(parsedSpecification)])];
        const signature=JSON.stringify([tile,geocoder,serviceEndpoints]);
        if(signature===this.providerAccessSignature)return;
        this.providerAccessSignature=signature;
        const sequence=++this.providerAccessSequence;
        const safe=(endpoint:string|undefined)=>{
            if(!endpoint)return undefined;
            try{
                const url=new URL(endpoint.replace(/\{[^}]+\}/g,"0"));
                if(url.protocol!=="https:"||url.username||url.password)return undefined;
                return url.origin.toLowerCase();
            }catch{return undefined;}
        };
        const check=async(endpoint:string|undefined,label:string)=>{
            const sanitized=safe(endpoint);
            if(!endpoint)return{allowed:false,reason:`The ${label} provider is disabled.`};
            if(!sanitized)return{allowed:false,reason:`The ${label} endpoint configuration is invalid.`};
            try{
                const status=await this.host.webAccessService.webAccessStatus(sanitized);
                return{allowed:status===powerbi.PrivilegeStatus.Allowed,endpoint:sanitized,reason:status===powerbi.PrivilegeStatus.Allowed?undefined:`Power BI denied WebAccess to the configured ${label} endpoint.`};
            }catch{return{allowed:false,endpoint:sanitized,reason:`Power BI could not verify WebAccess for the configured ${label} endpoint.`};}
        };
        const [tiles,result,...serviceResults]=await Promise.all([check(tile,"tile"),check(geocoder,"geocoder"),...serviceEndpoints.map(endpoint=>check(endpoint,"external service"))]);
        if(this.destroyed||sequence!==this.providerAccessSequence)return;
        const services=Object.fromEntries(serviceEndpoints.flatMap((endpoint,index)=>{
            const origin=providerServiceOrigin(endpoint);
            return origin?[[origin,serviceResults[index]]]:[];
        }));
        this.providerAccess={tiles,geocoder:result,services};
        this.webAccessAvailable=tiles.allowed||result.allowed||serviceResults.some(access=>access.allowed);
        this.renderCurrent();
    }

    private readConfig(text: string): ReturnType<typeof parseConfig> {
        if (this.configCache?.text !== text) this.configCache = { text, result: parseConfig(text) };
        return this.configCache.result;
    }

    private parseSpecification(text: string): { schema?: HyperPbiSchema; errors: string[]; ownerByRuntimeId?: Record<string,string>; componentPathById?: Record<string,string> } {
        const aliasOverrides = this.readConfig(this.configuration).config?.fields?.aliases;
        const aliasKey = JSON.stringify(aliasOverrides ?? {});
        if (this.parsedSpecification?.text === text && this.parsedSpecification.aliasKey === aliasKey &&
            this.parsedSpecification.fields === this.data.fields) return this.parsedSpecification.result;

        const started = performance.now();
        const parsed = parseJson(text);
        const prepared = parsed.error ? undefined : prepareSpecification(parsed.value, this.data, {
            repair: false, aliasOverrides,
        });
        const result = prepared?.schema
            ? { schema: prepared.schema, errors: [], ownerByRuntimeId: prepared.ownerByRuntimeId, componentPathById: prepared.componentPathById }
            : { errors: prepared?.errors ?? [`Specification JSON: ${parsed.error}`] };
        this.parsedSpecification = { text, aliasKey, fields: this.data.fields, result };
        this.ingestion.performance.record("validation", started);
        return result;
    }

    private saveAndCloseStudio = (specification: string, configuration: string): void => {
        this.specification = specification; this.configuration = configuration;
        this.draftSpecification = this.draftConfiguration = undefined;
        persistVisualState(this.host, { specification, configuration, studioLayout: this.studioLayout });
        this.host.switchFocusModeState(false);
        this.editMode = powerbi.EditMode.Default;
        this.syncDraftTransport();
        this.renderCurrent();
        this.scheduleFetch();
    };

    private captureDraft = (specification: string, configuration: string): void => {
        this.draftSpecification = specification;
        this.draftConfiguration = configuration;
        if (this.syncDraftTransport()) {
            this.renderCurrent();
            this.scheduleFetch();
        }
        void this.checkProviderAccess();
    };

    private saveStudioLayout = (studioLayout: string): void => { this.studioLayout = studioLayout; persistVisualState(this.host, { specification: this.specification, configuration: this.configuration, studioLayout }); };

    private updateInteractionDiagnostics = (rowIndices: number[], details: InteractionDetails, result: ExternalSelectionResult): void => {
        this.interactionDiagnostics = { ...this.interactionDiagnostics, externalInteractionEnabled: this.runtimeSettings.enableInteractions, hostAllowsInteractions: this.host.hostCapabilities.allowInteractions === true, selectionIdentityCount: this.ingestion.selectionCount, lastClickedComponentId: details.componentId, lastClickedComponentType: details.componentType, lastClickedField: details.field, lastClickedValue: details.value, lastResolvedSourceRowCount:details.matchedRowCount??rowIndices.length, lastSelectedSourceRowIndices: rowIndices.slice(0, 25), externalMode:details.externalMode??"selection",filterSent:false,selectionSent:result.sent, externalSelectionSent: result.sent, filterTargetTable:undefined,filterTargetColumn:undefined,reasonExternalSelectionNotSent: result.sent ? undefined : result.reason };
    };

    private selectRows = (rowIndices: number[], multiSelect = false, details: InteractionDetails = {}): ExternalSelectionResult => {
        if (this.blockStoreData || this.data.loadStatus?.stale) return { sent: false, reason: "no selection identities" };
        const indices = rowIndices;
        const result = this.hostBridge.requestSelectionSync({ rowIndices: indices, multiSelect, details });
        rowIndices = result.sent ? indices : [];
        this.updateInteractionDiagnostics(rowIndices, details, result); return result;
    };

    private clearSelection = (details: InteractionDetails = {}): ExternalSelectionResult => {
        if (this.blockStoreData) return { sent: false, reason: "no selection identities" };
        const result = this.hostBridge.requestSelectionSync({ rowIndices: [], clear: true, details });
        this.updateInteractionDiagnostics([], details, result); return result;
    };

    private updateFilterDiagnostics=(details:InteractionDetails,result:ExternalFilterResult):void=>{this.interactionDiagnostics={...this.interactionDiagnostics,externalInteractionEnabled:this.runtimeSettings.enableInteractions,hostAllowsInteractions:this.host.hostCapabilities.allowInteractions===true,selectionIdentityCount:this.ingestion.selectionCount,lastClickedComponentId:details.componentId,lastClickedComponentType:details.componentType,lastClickedField:details.field,lastClickedValue:details.value,lastResolvedSourceRowCount:details.matchedRowCount??0,lastSelectedSourceRowIndices:[],externalMode:"filter",filterSent:result.sent,selectionSent:false,externalSelectionSent:false,filterTargetTable:result.target?.table,filterTargetColumn:result.target?.column,reasonExternalSelectionNotSent:result.sent?undefined:result.reason};};
    private applyFilter=(field:string,operator:FilterOperator,value:unknown,details:InteractionDetails={}):ExternalFilterResult=>{if(this.blockStoreData||this.data.loadStatus?.stale)return{sent:false,reason:"interaction payload unavailable"};const result=this.hostBridge.requestExternalFilterSync({field,operator,value,details});this.updateFilterDiagnostics({...details,field},result);return result;};
    private clearFilter=(details:InteractionDetails={}):ExternalFilterResult=>{if(this.blockStoreData)return{sent:false,reason:"interaction payload unavailable"};const result=this.hostBridge.requestExternalFilterSync({clear:true,details});this.updateFilterDiagnostics(details,result);return result;};

    private reportInteraction = (details: InteractionDetails, reason: ExternalSelectionFailureReason = "component did not call selectExternal", rowIndices: number[] = []): void => this.updateInteractionDiagnostics(rowIndices, details, { sent: false, reason });

    private syncLoadingPolicy(): boolean {
        const configuration = this.editMode === powerbi.EditMode.Advanced ? this.draftConfiguration ?? this.configuration : this.configuration;
        const result = this.readConfig(configuration);
        if (!result.config || result.errors.length) return false;
        this.blockStoreMode = result.config.blockStore?.mode ?? "auto";
        const mode = resolveDataLoading(result.config).mode;
        if (mode !== this.loadingMode) {
            this.loadingMode = mode;
            this.requestedWindow = this.requestedFullDataset = undefined;
        }
        if (!this.ingestion.configure(result.config)) return false;
        this.data = this.ingestion.data;
        return true;
    }

    private syncTransport(view: powerbi.DataView | undefined): boolean {
        const useBlockStore = this.blockStoreMode === "blockStore" || hasBlockStoreBinding(view) ||
            (!view && Boolean(this.blockStoreData));
        if (useBlockStore === Boolean(this.blockStoreData)) return false;
        clearTimeout(this.nextFetchQueued);
        this.nextFetchQueued = undefined;
        this.clearFetchTimeout();
        this.requestedWindow = this.requestedFullDataset = undefined;
        this.lastDataView = this.lastBlockStoreView = undefined;
        if (this.blockStoreData?.fetchPending) this.unresolvedBlockStoreRequest = true;
        this.ingestion.reset();
        this.blockStoreData = useBlockStore ? new BlockStoreData(this.onBlockStoreUpdate) : undefined;
        if (this.blockStoreData && this.unresolvedBlockStoreRequest) {
            this.blockStoreData.reset(true);
            this.unresolvedBlockStoreRequest = false;
        }
        this.syncLoadingPolicy();
        this.data = this.ingestion.data;
        this.hostBridge.dataUpdated();
        return true;
    }

    private onBlockStoreUpdate = (): void => {
        if (this.destroyed || !this.blockStoreData) return;
        this.data = this.blockStoreData.data;
        try {
            this.renderCurrent();
            this.scheduleFetch();
        } catch {
            this.blockStoreData.markIncomplete("HyperPBI could not publish the verified BlockStore query. Retry the query or refresh the report.", "RUNTIME_INGESTION_FAILED");
            this.data = this.blockStoreData.data;
            render(h(DataLoadNotice, { status: this.data.loadStatus, onRetry: this.retryData }), this.target);
        }
    };

    private syncDraftTransport(): boolean {
        const previousMode = this.blockStoreMode;
        const policy = this.syncLoadingPolicy();
        if (previousMode === this.blockStoreMode) return policy;
        const view = this.blockStoreData ? this.lastBlockStoreView?.deref() : this.lastDataView;
        const changed = this.syncTransport(view);
        if (changed || (this.blockStoreData && (previousMode === "standard" || this.blockStoreMode === "standard"))) {
            this.ingestion.accept(view, "replace");
            if (this.blockStoreData) this.lastBlockStoreView = view && new WeakRef(view);
            else this.lastDataView = view;
            this.data = this.ingestion.data;
            return true;
        }
        return policy;
    }

    private loadMoreData = (): boolean => this.requestData(false);
    private loadAllData = (): boolean => this.requestData(true);

    private requestData(all: boolean): boolean {
        if (!this.ingestion.canFetch || this.destroyed) return false;
        if (all) this.requestedFullDataset = this.ingestion.generation;
        else if (this.nextFetchQueued === undefined) this.requestedWindow = this.ingestion.generation;
        else return false;
        this.scheduleFetch();
        return true;
    }

    private wantsContinuation(revision: number): boolean {
        return Boolean(this.blockStoreData) || this.loadingMode === "fullDataset" || this.requestedWindow === revision || this.requestedFullDataset === revision;
    }

    private scheduleFetch(): void {
        const revision = this.ingestion.generation;
        if (!this.ingestion.canFetch || !this.wantsContinuation(revision) || this.nextFetchQueued !== undefined || this.destroyed) return;
        // Yield to paint and input between windows, including synchronous hosts.
        this.nextFetchQueued = setTimeout(() => {
            this.nextFetchQueued = undefined;
            if (revision !== this.ingestion.generation) { this.scheduleFetch(); return; }
            if (!this.ingestion.canFetch || !this.wantsContinuation(revision) || this.destroyed) return;
            this.requestedWindow = undefined;
            this.fetchTimeout = setTimeout(() => {
                this.fetchTimeout = undefined;
                if (!this.ingestion.timeout(revision) || this.destroyed) return;
                this.data = this.ingestion.data;
                this.renderCurrent();
            }, 60_000);
            const accepted = this.ingestion.requestNext(this.host);
            if (revision !== this.ingestion.generation) return;
            if (!accepted) {
                this.requestedFullDataset = undefined;
                this.clearFetchTimeout();
            }
            const data = this.ingestion.data;
            if (this.data.loadStatus !== data.loadStatus) {
                this.data = data;
                this.renderCurrent();
            }
        }, 0);
    }

    private retryData = (): void => {
        if (this.destroyed || this.data.loadStatus?.completeness !== "incomplete") return;
        this.clearFetchTimeout();
        clearTimeout(this.nextFetchQueued);
        this.nextFetchQueued = undefined;
        this.ingestion.beginRefresh();
        this.lastDataView = this.lastBlockStoreView = undefined;
        this.data = this.ingestion.data;
        this.renderCurrent();
        const revision = this.ingestion.generation;
        this.fetchTimeout = setTimeout(() => {
            this.fetchTimeout = undefined;
            if (this.destroyed || revision !== this.ingestion.generation) return;
            this.ingestion.markIncomplete("Power BI did not deliver the requested replacement query. Inspect the visual's See details and Performance Analyzer, then refresh the report.", "HOST_TIMEOUT");
            this.data = this.ingestion.data;
            this.renderCurrent();
        }, 60_000);
        try { this.host.refreshHostData(); }
        catch {
            if (revision !== this.ingestion.generation) return;
            this.clearFetchTimeout();
            this.ingestion.markIncomplete("Power BI could not restart this query. Refresh the report and inspect See details for query, relationship or resource errors.", "HOST_FETCH_FAILED");
            this.data = this.ingestion.data;
            this.renderCurrent();
        }
    };

    private clearFetchTimeout(): void {
        clearTimeout(this.fetchTimeout);
        this.fetchTimeout = undefined;
    }

    public getFormattingModel(): powerbi.visuals.FormattingModel { return this.formattingSettingsService.buildFormattingModel(this.formattingSettings); }
    public destroy(): void {
        this.destroyed = true;
        if (this.progressFrame !== undefined) cancelAnimationFrame(this.progressFrame);
        this.progressFrame = undefined;
        this.clearFetchTimeout();
        clearTimeout(this.nextFetchQueued);
        this.nextFetchQueued = undefined;
        this.viewerRenderStability.dispose();
        this.hostBridge.dispose();
        render(null, this.target);
        this.ingestion.reset();
        this.data = this.ingestion.data;
        this.parsedSpecification = undefined;
        this.referenceCache = undefined;
        this.configCache = undefined;
        this.lastDataView = this.lastBlockStoreView = undefined;
    }
}
