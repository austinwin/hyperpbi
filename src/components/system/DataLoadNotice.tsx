import type { DataLoadStatus } from "../../data/normalizeData";

export function DataLoadNotice({ status, showProgress = true, onRetry }: { status?: DataLoadStatus; showProgress?: boolean; onRetry?: () => void }) {
    if (!status || status.completeness === "complete" || !status.completeness) return null;
    const loaded = status.loadedRowCount.toLocaleString();
    if (status.completeness === "incomplete") {
        return <div class="hp-data-load-notice hp-data-load-warning" role="alert">
            <strong>Incomplete data · {loaded} rows received.</strong> {status.message}
            <span> Dashboard analytics are paused until Power BI supplies a complete result.</span>
            {status.diagnosticCode && <code>{status.failureSource === "hyperpbi" ? "HyperPBI runtime" : "Power BI host"}: {status.diagnosticCode} · {status.fieldCount ?? 0} fields</code>}
            {onRetry && <button type="button" onClick={onRetry}>Retry data query</button>}
        </div>;
    }
    if (!showProgress) return null;
    return <div class="hp-data-load-notice" role="status">
        <span class="hp-data-load-indicator" aria-hidden="true" />
        <span>Loading data from Power BI <span class="hp-data-load-count">· {loaded} rows received</span></span>
    </div>;
}
