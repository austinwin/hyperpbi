import type { DataLoadStatus } from "../../data/normalizeData";

export interface DataLoadControls {
    onLoadMore?: () => boolean;
    onLoadAll?: () => boolean;
    onRetry?: () => void;
}

export function DataLoadActions({ status, onLoadMore, onLoadAll }: DataLoadControls & { status?: DataLoadStatus }) {
    if (!status?.canRequestMore) return null;
    return <>
        {onLoadMore && <button type="button" onClick={onLoadMore}>Load More</button>}
        {onLoadAll && <button type="button" onClick={onLoadAll}>Load All</button>}
    </>;
}

export function dataLoadDescription(status: DataLoadStatus): string {
    if (status.completeness === "incomplete") return "Incomplete data";
    if (status.completeness === "limited") return "Row limit reached · partial data";
    if (status.fetchInProgress || status.completeness === "loading") return "Loading data from Power BI";
    if (status.completeness === "partial") return "Partial data";
    return "Complete";
}

export function DataLoadNotice({ status, showProgress = true, onRetry, onLoadMore, onLoadAll }: DataLoadControls & { status?: DataLoadStatus; showProgress?: boolean }) {
    if (!status || status.completeness === "complete" || !status.completeness) return null;
    const failed = status.completeness === "incomplete";
    const busy = status.completeness === "loading";
    const actions = status.canRequestMore && (onLoadMore || onLoadAll);
    if (busy && !showProgress && !status.stale && !actions && status.previewOnly) return null;
    const description = busy && !showProgress ? "Partial data" : dataLoadDescription(status);
    return <div class={`hp-data-load-notice${failed ? " hp-data-load-warning" : ""}`} role={failed ? "alert" : "status"}>
        {busy && showProgress && <span class="hp-data-load-indicator" aria-hidden="true" />}
        <strong>{description} <span class="hp-data-load-count">· {status.loadedRowCount.toLocaleString()} rows received</span></strong>
        {status.stale && <span>{busy ? "Updating · showing previous results" : "Showing previous results · stale"}</span>}
        {status.message && <span>{status.message}</span>}
        {status.diagnosticCode && <code>{status.failureSource === "hyperpbi" ? "HyperPBI runtime" : "Power BI host"}: {status.diagnosticCode} · {status.fieldCount ?? 0} fields</code>}
        <DataLoadActions status={status} onLoadMore={onLoadMore} onLoadAll={onLoadAll} />
        {failed && onRetry && <button type="button" onClick={onRetry}>Retry data query</button>}
    </div>;
}
