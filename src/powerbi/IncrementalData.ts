import type powerbi from "powerbi-visuals-api";
import { buildFieldDictionary } from "../data/fieldDictionary";
import { appendDashboardRows, DashboardRowKeys, dataViewRows, type NormalizedDashboardData } from "../data/normalizeDashboardData";
import { finalizeDashboardData } from "../data/parseDataView";
import type { DataLoadStatus, NormalizedData } from "../data/normalizeData";
import { resolveDataLoading, type HyperPbiConfig } from "../config/hyperpbiConfig";
import { RuntimePerformance } from "../data/runtimePerformance";

type Host = powerbi.extensibility.visual.IVisualHost;
type SelectionId = powerbi.visuals.ISelectionId;
export type DataOperation = "replace" | "segment" | "append";

interface SelectionSegment {
    start: number;
    end: number;
    offset: number;
    table?: powerbi.DataViewTable;
    categories?: powerbi.DataViewCategoryColumn[];
}

type MergeMetadata = { lastMergeIndex?: number };
const STUDIO_SAMPLE_LIMIT = 5_000;

export class IncrementalData {
    readonly performance = new RuntimePerformance();
    private dictionary = buildFieldDictionary([]);
    private fieldSignature = "";
    private keys?: DashboardRowKeys;
    private buffer: NormalizedDashboardData = { fields: this.dictionary.fields, rows: [], rowKeys: [] };
    private visible = finalizeDashboardData(this.buffer);
    private selectionSegments: SelectionSegment[] = [];
    private identities = new Map<number, SelectionId>();
    private seen = new WeakSet<powerbi.DataView>();
    private kind?: ReturnType<typeof dataViewRows>["kind"];
    private status: DataLoadStatus = { loadedRowCount: 0, moreRowsAvailable: false, completeness: "complete", segments: 0 };
    private awaitingSegment = false;
    private identitySources = 0;
    private revision = 0;
    private waitingForReplacement = false;
    private policy = resolveDataLoading({ version: "1.0" });
    private previousSnapshot?: NormalizedData;
    private publishedCount = 0;
    private hostHasMore = false;
    private possibleObsoleteContinuation = false;
    private fetchStarted?: number;
    private remainder?: { view: powerbi.DataView; input: ReturnType<typeof dataViewRows>; offset: number };

    get generation(): number { return this.revision; }
    get fetchPending(): boolean { return this.awaitingSegment; }

    get data(): NormalizedData {
        return { ...this.visible, loadStatus: this.status, performance: this.performance };
    }

    get selectionCount(): number { return this.status.stale ? 0 : Math.min(this.identitySources, this.status.loadedRowCount); }

    get canFetch(): boolean {
        return this.status.canRequestMore === true;
    }

    configure(config: HyperPbiConfig): boolean {
        const next = resolveDataLoading(config);
        if (next.mode === this.policy.mode && next.maxLoadedRows === this.policy.maxLoadedRows &&
            next.progressiveRendering === this.policy.progressiveRendering) return false;
        this.policy = next;
        if (!this.waitingForReplacement && !this.status.diagnosticCode) {
            if (this.remainder && this.buffer.rows.length < (next.maxLoadedRows ?? Infinity)) {
                const { view, input, offset } = this.remainder;
                this.consumeWindow(view, input, offset);
            }
            this.updatePublication();
        }
        return true;
    }

    accept(view: powerbi.DataView | undefined, operation: DataOperation): boolean {
        try { return this.acceptView(view, operation); }
        catch {
            this.markIncomplete("HyperPBI could not normalize the received data. Refresh the visual; if it repeats, capture the diagnostic code and field count for support.", "RUNTIME_INGESTION_FAILED");
            return true;
        }
    }

    private acceptView(view: powerbi.DataView | undefined, operation: DataOperation): boolean {
        const started = performance.now();
        const isNewQuery = operation === "replace";
        const missingBoundQuery = !view && this.dictionary.keys.length > 0;
        if (!isNewQuery && (!view || !this.awaitingSegment || this.waitingForReplacement || this.seen.has(view))) return false;
        const input = dataViewRows(view);
        const dictionary = buildFieldDictionary(input.columns, this.dictionary);
        const metadataSignature = JSON.stringify(dictionary.fields);
        if (isNewQuery) {
            const fields = metadataSignature === this.fieldSignature ? this.dictionary : dictionary;
            const previous = (metadataSignature === this.fieldSignature || missingBoundQuery) ? this.refreshSnapshot() : undefined;
            const supersededRequest = this.awaitingSegment || this.possibleObsoleteContinuation;
            this.reset();
            this.previousSnapshot = previous;
            this.possibleObsoleteContinuation = supersededRequest;
            this.fieldSignature = metadataSignature;
            this.dictionary = fields;
            this.keys = new DashboardRowKeys(fields);
            this.buffer = { fields: fields.fields, rows: [], rowKeys: [] };
            this.kind = input.kind;
        } else if (input.kind !== this.kind || dictionary.keys.length !== this.dictionary.keys.length ||
            dictionary.keys.some((key, index) => key !== this.dictionary.keys[index] ||
                dictionary.fields[key].queryName !== this.dictionary.fields[key].queryName ||
                dictionary.fields[key].kind !== this.dictionary.fields[key].kind ||
                dictionary.fields[key].dataType !== this.dictionary.fields[key].dataType)) {
            // A late callback from a superseded binding must not poison the
            // current request or replace its independently synchronized fields.
            this.status = { ...this.status, ignoredSegments: (this.status.ignoredSegments ?? 0) + 1 };
            return false;
        }
        if (!isNewQuery && metadataSignature !== this.fieldSignature) {
            this.dictionary = dictionary;
            this.fieldSignature = metadataSignature;
            this.buffer.fields = dictionary.fields;
            this.visible = { ...this.visible, fields: dictionary.fields };
        }
        if (missingBoundQuery || (view && !view.table && !view.categorical && input.columns.length)) {
            this.markIncomplete("Power BI supplied field metadata without query rows. Check the visual's See details and Performance Analyzer for query or memory errors. For related tables, verify active relationships, key uniqueness and filter direction; test the same fields in a native table. HyperPBI cannot access fields the host has not delivered.", "HOST_QUERY_UNAVAILABLE");
            return true;
        }
        if (input.missingColumns) {
            this.markIncomplete(`Power BI supplied ${input.columns.length} fields, but some have no corresponding result column. All delivered metadata is available in Studio; analytics are paused. Refresh and compare Values with a native table query.`, "HOST_METADATA_MISMATCH");
            return true;
        }
        const previousCount = this.buffer.rows.length;
        const mergeIndex = input.kind === "table"
            ? (view?.table as MergeMetadata | undefined)?.lastMergeIndex
            : (view?.categorical as MergeMetadata | undefined)?.lastMergeIndex;
        const offset = operation === "append" ? previousCount : operation === "segment" && Number.isInteger(mergeIndex) ? Math.max(0, mergeIndex! + 1) : 0;
        const moreRowsAvailable = Boolean(view?.metadata.segment);
        if (offset > input.count || (!isNewQuery && offset === input.count && moreRowsAvailable) ||
            (mergeIndex !== undefined && (!Number.isInteger(mergeIndex) || mergeIndex < -1)) ||
            (!input.columns.length && (input.count > 0 || moreRowsAvailable))) {
            this.markIncomplete("Power BI returned an invalid or non-advancing continuation. Refresh the visual to restart the query.", "HOST_SEGMENT_INVALID");
            return true;
        }

        if (!isNewQuery && this.possibleObsoleteContinuation && offset && !this.matchesPrefix(input, offset, operation)) {
            this.status = { ...this.status, ignoredSegments: (this.status.ignoredSegments ?? 0) + 1 };
            if (view) this.seen.add(view);
            return false;
        }

        if (view) this.seen.add(view);
        if (!isNewQuery) this.possibleObsoleteContinuation = false;
        this.awaitingSegment = false;
        const waited = this.fetchStarted === undefined || isNewQuery ? 0 : started - this.fetchStarted;
        if (!isNewQuery && this.fetchStarted !== undefined) {
            this.performance.record("continuationWait", this.fetchStarted, started);
        }
        this.fetchStarted = undefined;
        this.hostHasMore = moreRowsAvailable;
        this.consumeWindow(view, input, offset);
        if (operation === "append" && view?.table) {
            const end = this.buffer.rows.length;
            this.selectionSegments = [{ start: 0, end, offset: 0, table: view.table }];
            this.identitySources = end;
        }
        this.status = {
            loadedRowCount: 0, moreRowsAvailable, segments: (this.status.segments ?? 0) + 1,
            queryRevision: this.revision, fieldCount: this.dictionary.keys.length, ignoredSegments: this.status.ignoredSegments,
            hostWaitMs: (this.status.hostWaitMs ?? 0) + waited,
        };
        this.updatePublication();
        this.performance.record("ingestion", started);
        return true;
    }

    private matchesPrefix(input: ReturnType<typeof dataViewRows>, offset: number, operation: DataOperation): boolean {
        const start = operation === "append" ? 0 : this.buffer.rows.length - offset;
        if (start < 0) return false;
        // Compare the overlap with the accepted prefix when an older request was
        // superseded. Power BI does not expose a request ID for callbacks.
        return this.dictionary.keys.every((key, column) => {
            if (this.dictionary.fields[key].kind === "measure") return true;
            for (let i = 0; i < offset; i++) {
                const before = this.buffer.rows[start + i][key];
                const after = input.value(i, column) ?? null;
                if (!Object.is(before, after) && !(before instanceof Date && after instanceof Date && before.getTime() === after.getTime())) return false;
            }
            return true;
        });
    }

    private consumeWindow(view: powerbi.DataView | undefined, input: ReturnType<typeof dataViewRows>, offset: number): void {
        const start = this.buffer.rows.length;
        const limit = this.policy.maxLoadedRows ?? Infinity;
        const end = Math.min(input.count, offset + Math.max(0, limit - start));
        if (end > offset) appendDashboardRows(input, this.dictionary, this.keys!, this.buffer, offset, true, end);
        this.remainder = view && end < input.count ? { view, input, offset: end } : undefined;
        if (end === offset) return;
        const table = input.kind === "table" ? view?.table : undefined;
        const categories = input.kind === "categorical" ? view?.categorical?.categories : undefined;
        if (table || categories?.some(category => category.identity?.length)) {
            this.selectionSegments.push({ start, end: this.buffer.rows.length, offset, table, categories });
            if (table) this.identitySources += end - offset;
            else {
                for (let i = offset; i < end; i++) if (categories?.some(category => category.identity?.[i])) this.identitySources++;
            }
        }
    }

    private updatePublication(): void {
        const limit = this.policy.maxLoadedRows ?? Infinity;
        const count = Math.min(limit, this.buffer.rows.length);
        const more = this.hostHasMore || Boolean(this.remainder) || count < this.buffer.rows.length;
        const limited = count === limit && more;
        const complete = !more;
        const progressive = this.policy.progressiveRendering;
        const stale = !complete && !progressive && Boolean(this.previousSnapshot);
        const previewOnly = !complete && !progressive && !stale;
        this.status = {
            ...this.status, mode: this.policy.mode, loadedRowCount: count, moreRowsAvailable: more, maxLoadedRows: this.policy.maxLoadedRows,
            completeness: complete ? "complete" : limited ? "limited" : this.awaitingSegment || this.policy.mode === "fullDataset" ? "loading" : "partial",
            canRequestMore: more && !limited && !this.awaitingSegment,
            fetchInProgress: this.awaitingSegment, stale, previewOnly,
        };
        if (stale) {
            this.visible = this.previousSnapshot!;
            return;
        }
        this.previousSnapshot = undefined;
        if (previewOnly) {
            this.publish(Math.min(count, STUDIO_SAMPLE_LIMIT, this.publishedCount || Infinity));
        } else {
            this.publish(count);
        }
        if (complete) this.keys = undefined;
    }

    requestNext(host: Pick<Host, "fetchMoreData">): boolean {
        if (!this.canFetch) return false;
        this.awaitingSegment = true;
        this.fetchStarted = performance.now();
        this.status = { ...this.status, completeness: "loading", fetchInProgress: true, canRequestMore: false };
        const revision = this.revision;
        const segments = this.status.segments;
        try {
            const accepted = host.fetchMoreData(false);
            // A host may synchronously call update (even replace the query).
            if (revision !== this.revision || segments !== this.status.segments || !this.awaitingSegment) return accepted;
            if (accepted) return true;
        } catch {
            if (revision !== this.revision || segments !== this.status.segments) return false;
            this.markIncomplete("Power BI threw while requesting the next segment. Inspect See details / Performance Analyzer for the query failure, then refresh. Check active relationships and query grain when adding columns from related tables.", "HOST_FETCH_FAILED");
            return false;
        }
        this.markIncomplete("Power BI rejected fetchMoreData(false). The host may have reached its data or memory budget, or the query may be unavailable; the API supplies no rejection reason. Inspect See details / Performance Analyzer. Filter at the intended grain, check relationship cardinality and summarization, then refresh to retry. KPIs are paused.", "HOST_FETCH_REJECTED");
        return false;
    }

    markIncomplete(message: string, diagnosticCode: DataLoadStatus["diagnosticCode"] = "HOST_SEGMENT_INVALID"): void {
        this.awaitingSegment = false;
        this.status = { ...this.status, loadedRowCount: Math.min(this.buffer.rows.length, this.policy.maxLoadedRows ?? Infinity), fieldCount: this.dictionary.keys.length, queryRevision: this.revision,
            moreRowsAvailable: false, fetchInProgress: false, canRequestMore: false, completeness: "incomplete", message, diagnosticCode,
            failureSource: diagnosticCode === "RUNTIME_INGESTION_FAILED" ? "hyperpbi" : "powerbi" };
        if (this.previousSnapshot) {
            this.visible = this.previousSnapshot;
            this.status = { ...this.status, stale: true, previewOnly: false };
        } else {
            this.publish(Math.min(this.status.loadedRowCount, this.policy.maxLoadedRows ?? Infinity));
        }
        if (diagnosticCode !== "HOST_TIMEOUT") {
            this.keys = undefined;
            this.remainder = undefined;
        }
    }

    timeout(revision: number): boolean {
        if (revision !== this.revision || !this.awaitingSegment) return false;
        this.markIncomplete("Power BI accepted the request but has not delivered a continuation for 60 seconds. This does not prove a query failure. A late valid response can still finish loading. Inspect See details / Performance Analyzer for host errors, or refresh to restart. KPIs are paused.", "HOST_TIMEOUT");
        this.awaitingSegment = true; // Still one outstanding host request; never issue a duplicate.
        return true;
    }

    /** Presentation updates can deliver metadata before a replacement Data update. */
    syncMetadata(view: powerbi.DataView | undefined): boolean {
        if (!view) return false;
        const dictionary = buildFieldDictionary(dataViewRows(view).columns, this.dictionary);
        const signature = JSON.stringify(dictionary.fields);
        if (signature === this.fieldSignature) return false;
        const sameBindings = dictionary.keys.length === this.dictionary.keys.length && dictionary.keys.every((key, index) => {
            const before = this.dictionary.fields[key], after = dictionary.fields[key];
            return key === this.dictionary.keys[index] && before && before.queryName === after.queryName && before.dataType === after.dataType && before.kind === after.kind && before.type === after.type;
        });
        if (!sameBindings) this.reset();
        this.dictionary = dictionary;
        this.fieldSignature = signature;
        this.buffer = { ...this.buffer, fields: dictionary.fields };
        this.visible = { ...this.visible, fields: dictionary.fields };
        if (this.previousSnapshot) this.previousSnapshot = this.visible;
        if (!sameBindings) {
            this.waitingForReplacement = true;
            this.markIncomplete("Bindings changed; waiting for Power BI to supply the replacement query. All delivered field metadata is synchronized. If rows do not arrive, inspect the host query details and refresh.", "HOST_QUERY_UNAVAILABLE");
        }
        return true;
    }

    private refreshSnapshot(): NormalizedData | undefined {
        return this.previousSnapshot ?? (this.status.completeness === "complete" && this.visible.rows.length ? this.visible : undefined);
    }

    beginRefresh(): void {
        const dictionary = this.dictionary, signature = this.fieldSignature;
        const previous = this.refreshSnapshot();
        const supersededRequest = this.awaitingSegment || this.possibleObsoleteContinuation;
        this.reset();
        this.possibleObsoleteContinuation = supersededRequest;
        this.dictionary = dictionary;
        this.fieldSignature = signature;
        this.buffer = { fields: dictionary.fields, rows: [], rowKeys: [] };
        this.previousSnapshot = previous;
        this.visible = previous ?? finalizeDashboardData(this.buffer);
        this.waitingForReplacement = true;
        this.status = { ...this.status, completeness: "loading", fetchInProgress: true, stale: Boolean(previous), previewOnly: !previous, queryRevision: this.revision };
    }

    getSelectionId(host: Host, index: number): SelectionId | undefined {
        if (this.status.stale || index >= this.status.loadedRowCount) return undefined;
        const cached = this.identities.get(index);
        if (cached) return cached;
        let low = 0, high = this.selectionSegments.length - 1;
        while (low <= high) {
            const middle = (low + high) >>> 1;
            const segment = this.selectionSegments[middle];
            if (index < segment.start) high = middle - 1;
            else if (index >= segment.end) low = middle + 1;
            else {
                const rowIndex = index - segment.start + segment.offset;
                try {
                    let builder = host.createSelectionIdBuilder();
                    if (segment.table) builder = builder.withTable(segment.table, rowIndex);
                    else {
                        const categories = segment.categories?.filter(category => category.identity?.[rowIndex]) ?? [];
                        if (!categories.length) return undefined;
                        for (const category of categories) builder = builder.withCategory(category, rowIndex);
                    }
                    const identity = builder.createSelectionId();
                    if (this.identities.size === 256) this.identities.delete(this.identities.keys().next().value!);
                    this.identities.set(index, identity);
                    return identity;
                } catch {
                    return undefined;
                }
            }
        }
        return undefined;
    }

    reset(): void {
        this.revision++;
        this.waitingForReplacement = false;
        this.previousSnapshot = undefined;
        this.remainder = undefined;
        this.publishedCount = 0;
        this.hostHasMore = false;
        this.possibleObsoleteContinuation = false;
        this.fetchStarted = undefined;
        this.fieldSignature = "";
        this.awaitingSegment = false;
        this.dictionary = buildFieldDictionary([]);
        this.keys = undefined;
        this.kind = undefined;
        this.status = { loadedRowCount: 0, moreRowsAvailable: false, completeness: "complete", segments: 0 };
        // Keep weak references across query replacements to reject known stale
        // callbacks without retaining their data or selection identities.
        this.identities.clear();
        this.selectionSegments = [];
        this.identitySources = 0;
        this.buffer = { fields: this.dictionary.fields, rows: [], rowKeys: [] };
        this.visible = finalizeDashboardData(this.buffer);
    }

    private publish(count: number): void {
        if (this.publishedCount === count && this.visible.rows.length === count && this.visible.fields === this.buffer.fields) return;
        this.publishedCount = count;
        const finished = !this.hostHasMore && !this.remainder && count === this.buffer.rows.length;
        this.visible = finalizeDashboardData(finished ? this.buffer : {
            ...this.buffer,
            rows: this.buffer.rows.slice(0, count),
            rowKeys: this.buffer.rowKeys.slice(0, count),
        });
    }
}
