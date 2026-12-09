import type powerbi from "powerbi-visuals-api";
import { BLOCKSTORE_ROLE, type BlockStoreMode } from "../blockstore/protocol";
import { BlockStoreSession } from "../blockstore/session";
import type { HyperPbiConfig } from "../config/hyperpbiConfig";
import type { DataLoadStatus, NormalizedData } from "../data/normalizeData";
import { finalizeDashboardData } from "../data/parseDataView";
import { RuntimePerformance } from "../data/runtimePerformance";
import type { DataOperation } from "./IncrementalData";

type Host = powerbi.extensibility.visual.IVisualHost;

function binding(view: powerbi.DataView | undefined): powerbi.DataViewMetadataColumn | undefined {
    return view?.metadata.columns?.find(column => column.roles?.[BLOCKSTORE_ROLE]) ??
        view?.table?.columns?.find(column => column.roles?.[BLOCKSTORE_ROLE]);
}

function bindingKey(column: powerbi.DataViewMetadataColumn): string {
    return column.queryName ?? column.displayName;
}

export function hasBlockStoreBinding(view: powerbi.DataView | undefined): boolean {
    return Boolean(binding(view));
}

const emptyData = () => finalizeDashboardData({ fields: {}, rows: [], rowKeys: [] });

/** Separate transport pipeline. Only fully verified logical records reach the dashboard. */
export class BlockStoreData {
    readonly performance = new RuntimePerformance();
    readonly selectionCount = 0;
    private visible = emptyData();
    private status: DataLoadStatus = { loadedRowCount: 0, moreRowsAvailable: false, completeness: "loading" };
    private session?: BlockStoreSession;
    private mode: BlockStoreMode = "auto";
    private revision = 0;
    private awaiting = false;
    private decoding = false;
    private more = false;
    private waitingForReplacement = false;
    private obsoleteRequest = false;
    private obsoleteTimer?: ReturnType<typeof setTimeout>;
    private received = 0;
    private segments = 0;
    private fetchStarted = 0;
    private activeBinding?: string;

    constructor(private readonly notify: () => void) {}

    get generation(): number { return this.revision; }
    get fetchPending(): boolean { return this.awaiting || this.obsoleteRequest; }
    get canFetch(): boolean {
        return this.more && !this.fetchPending && !this.decoding && !this.waitingForReplacement &&
            this.status.completeness === "loading";
    }
    get data(): NormalizedData { return { ...this.visible, loadStatus: this.status, performance: this.performance }; }
    getSelectionId(_host: Host, _index: number): undefined { return undefined; }

    configure(config: HyperPbiConfig): boolean {
        this.mode = config.blockStore?.mode ?? "auto";
        return false;
    }

    syncMetadata(view: powerbi.DataView | undefined): boolean {
        const column = binding(view);
        if (!column || !this.activeBinding || bindingKey(column) === this.activeBinding) return false;
        this.beginRefresh();
        this.activeBinding = bindingKey(column);
        return true;
    }

    accept(view: powerbi.DataView | undefined, operation: DataOperation): boolean {
        const column = binding(view);
        if (operation !== "replace" && !column) return false;
        if (operation !== "replace" && this.obsoleteRequest) {
            this.obsoleteRequest = false;
            clearTimeout(this.obsoleteTimer);
            this.obsoleteTimer = undefined;
            return true;
        }
        if (operation === "replace") {
            const pending = this.fetchPending;
            this.reset(pending);
            this.waitingForReplacement = false;
            this.session = new BlockStoreSession();
            this.activeBinding = column && bindingKey(column);
        } else if (!this.awaiting || this.waitingForReplacement || this.decoding || bindingKey(column!) !== this.activeBinding) {
            return false;
        }
        const session = this.session;
        if (!session) return false;
        if (this.mode === "standard") {
            this.markIncomplete("Remove the BlockStore field and use Values for Standard Mode, or select automatic detection.");
            return true;
        }
        const table = view?.table;
        const physical = table?.columns?.[0];
        if (!table || table.columns?.length !== 1 || !column || !physical ||
            column.isMeasure || physical.isMeasure ||
            (column.queryName && physical.queryName ? column.queryName !== physical.queryName : column.displayName !== physical.displayName)) {
            this.markIncomplete("Bind HPBI BlockStore as an unsummarized column in BlockStore and leave Values empty.");
            return true;
        }
        if (this.awaiting) session.recordFetch(performance.now() - this.fetchStarted);
        this.awaiting = false;
        this.more = Boolean(view?.metadata.segment);
        const merge = (table as powerbi.DataViewTable & { lastMergeIndex?: number }).lastMergeIndex ?? -1;
        const rows = table.rows ?? [];
        const offset = operation === "append" ? this.received : operation === "segment" ? merge + 1 : 0;
        if (!Number.isInteger(offset) || offset < 0 || offset > rows.length ||
            (operation !== "replace" && offset === rows.length && this.more)) {
            this.markIncomplete("Power BI returned an invalid or non-advancing BlockStore continuation.", "HOST_SEGMENT_INVALID");
            return true;
        }
        this.received += rows.length - offset;
        this.segments++;
        this.decoding = true;
        this.updateStatus();
        // Retain the host's current window only until its packets have been read.
        function* cells() {
            for (let index = offset; index < rows.length; index++) yield rows[index][0];
        }
        void this.decode(session, cells());
        return true;
    }

    private async decode(session: BlockStoreSession, cells: Iterable<unknown>): Promise<void> {
        try {
            await session.receive(cells);
            if (session !== this.session || session.signal.aborted) return;
            if (!this.more) {
                const data = await session.finish();
                if (session !== this.session || session.signal.aborted) return;
                this.visible = finalizeDashboardData(data);
            } else if (this.visible.fields !== session.fields) {
                this.visible = finalizeDashboardData({ fields: session.fields, rows: [], rowKeys: [] });
            }
            this.decoding = false;
            this.updateStatus(this.more ? "loading" : "complete");
        } catch (error) {
            if (session !== this.session || session.signal.aborted) return;
            // Malformed JSON errors can contain raw packet data in some JS engines.
            const message = error instanceof SyntaxError || !(error instanceof Error) || !/^(BlockStore|Invalid BlockStore|Malformed BlockStore|Power BI)/.test(error.message)
                ? "BlockStore payload could not be decoded or failed integrity validation." : error.message;
            this.markIncomplete(message);
        }
        this.notify();
    }

    private updateStatus(completeness: DataLoadStatus["completeness"] = "loading"): void {
        const blockStore = this.session?.diagnostics;
        this.status = {
            mode: "fullDataset", completeness, loadedRowCount: blockStore?.recoveredRows ?? 0,
            moreRowsAvailable: this.more, fetchInProgress: this.awaiting || this.decoding || this.obsoleteRequest,
            previewOnly: completeness !== "complete", canRequestMore: false, segments: this.segments,
            queryRevision: this.revision, fieldCount: blockStore?.columns, hostWaitMs: blockStore?.fetchMs,
            blockStore,
        };
    }

    requestNext(host: Pick<Host, "fetchMoreData">): boolean {
        if (!this.canFetch) return false;
        const revision = this.revision;
        const segments = this.segments;
        this.awaiting = true;
        this.fetchStarted = performance.now();
        this.updateStatus();
        try {
            const accepted = host.fetchMoreData(false);
            if (revision !== this.revision || segments !== this.segments || accepted) return accepted;
            this.markIncomplete("Power BI declined the next BlockStore window. Check query limits, transport row size, and partition filters.", "HOST_FETCH_REJECTED");
        } catch {
            if (revision === this.revision && segments === this.segments) {
                this.markIncomplete("Power BI could not fetch the next BlockStore window.", "HOST_FETCH_FAILED");
            }
        }
        return false;
    }

    timeout(revision: number): boolean {
        if (revision !== this.revision || !this.awaiting) return false;
        this.obsoleteRequest = true;
        this.markIncomplete("Power BI did not deliver a BlockStore continuation within 60 seconds. Refresh the visual to restart.", "HOST_TIMEOUT");
        return true;
    }

    markIncomplete(message: string, diagnosticCode: DataLoadStatus["diagnosticCode"] = "BLOCKSTORE_INVALID"): void {
        this.session?.cancel(true);
        this.visible = emptyData();
        this.awaiting = this.decoding = this.more = false;
        this.updateStatus("incomplete");
        this.status = { ...this.status, message, diagnosticCode, fetchInProgress: false,
            failureSource: diagnosticCode === "BLOCKSTORE_INVALID" || diagnosticCode === "RUNTIME_INGESTION_FAILED" ? "hyperpbi" : "powerbi" };
    }

    beginRefresh(): void {
        this.reset(this.fetchPending);
        this.waitingForReplacement = true;
        this.updateStatus();
    }

    reset(pending = false): void {
        this.session?.cancel();
        this.session = undefined;
        this.visible = emptyData();
        this.revision++;
        this.received = this.segments = 0;
        this.activeBinding = undefined;
        this.awaiting = this.decoding = this.more = false;
        clearTimeout(this.obsoleteTimer);
        this.obsoleteRequest = pending;
        // The API exposes no query/request token. Drain the previous request
        // before asking for a continuation that could be confused with it.
        if (pending) this.obsoleteTimer = setTimeout(() => {
            if (!this.obsoleteRequest || this.status.completeness !== "loading" || !this.more) return;
            this.markIncomplete("Power BI did not settle an earlier BlockStore request. Reopen the report or visual before loading this partition selection.", "HOST_TIMEOUT");
            this.notify();
        }, 60_000);
        this.updateStatus();
    }
}
