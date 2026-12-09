import type { DataLoadStatus } from "../../data/normalizeData";

const number = (value: number) => value.toLocaleString();
const bytes = (value: number) => `${(value / (1024 * 1024)).toLocaleString(undefined, { maximumFractionDigits: 2 })} MiB`;
const ms = (value: number) => `${number(Math.round(value))} ms`;

export function BlockStoreDiagnostics({ status }: { status?: DataLoadStatus }) {
    const data = status?.blockStore;
    if (!data) return null;
    const metrics = [
        ["Integrity", { loading: "Validating", verified: "Verified", failed: "Failed" }[data.integrity]],
        ["Physical rows received", number(data.physicalRows)],
        ["Duplicate chunks", number(data.duplicateChunks)],
        ["Blocks recovered / expected", `${number(data.receivedBlocks)} / ${number(data.expectedBlocks)}`],
        ["Records recovered / expected", `${number(data.recoveredRows)} / ${number(data.expectedRows)}`],
        ["Logical columns", number(data.columns)],
        ["Compressed / uncompressed", `${bytes(data.compressedBytes)} / ${bytes(data.uncompressedBytes)}`],
        ["Compression ratio", data.compressedBytes ? `${(data.uncompressedBytes / data.compressedBytes).toFixed(2)}×` : "Pending"],
        ["Transport characters", number(data.transportCharacters)],
        ["Fetch / decode / total", `${ms(data.fetchMs)} / ${ms(data.decodeMs)} / ${ms(data.totalMs)}`],
        ["Cache hits / misses", `${number(data.cacheHits)} / ${number(data.cacheMisses)}`],
        ["Decoded cache estimate / peak", `${bytes(data.cacheBytes)} / ${bytes(data.peakCacheBytes)}`],
        ["Browser JS heap", data.heapBytes === undefined ? "Unavailable" : bytes(data.heapBytes)],
    ];
    return <details class="hp-blockstore-diagnostics" open={data.integrity !== "verified"}>
        <summary>BlockStore diagnostics</summary>
        <dl>{metrics.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
        {status?.message && <p>{status.message}</p>}
        {data.integrity === "loading" && <p>Expected counts reflect manifests received so far.</p>}
    </details>;
}
