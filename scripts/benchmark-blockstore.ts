import { writeFileSync } from "node:fs";
import type powerbi from "powerbi-visuals-api";
import { BlockStoreData } from "../src/powerbi/BlockStoreData";
import { IncrementalData } from "../src/powerbi/IncrementalData";
import { aggregateValue } from "../src/data/aggregations";
import { BLOCKSTORE_DEFAULT_CELL, BLOCKSTORE_DEFAULT_ROWS, BLOCKSTORE_WINDOW, type BlockStoreSchema, type WireValue } from "../src/blockstore/protocol";
import { fixtureBlock, fixtureColumn, packetize, type FixturePartition } from "../tests/support/blockstore-fixture";

const [kind, size, mode, output] = process.argv.slice(2);
const count = Number(size);
if (!["orders", "scada"].includes(kind) || !Number.isSafeInteger(count) || count < 1 ||
    !["standard", "blockStore"].includes(mode) || !output) throw new Error("Invalid benchmark arguments.");
const isScada = kind === "scada";
const schema: BlockStoreSchema = isScada ? ["SCADA", [
    ["EventID", "int64"], ["Site", "text"], ["Tag", "text"], ["Timestamp", "datetime"], ["Pressure", "float64"],
    ["Flow", "float64"], ["Temperature", "float64"], ["Quality", "text"], ["PumpOn", "boolean"], ["Alarm", "text"],
], ["Site"]] : ["Orders", [
    ["WorkOrder", "text"], ["District", "text"], ["Status", "text"], ["Asset", "text"], ["Opened", "date"],
    ["Priority", "int64"], ["Estimate", "float64"], ["Actual", "float64"], ["Closed", "boolean"], ["Description", "text"],
], ["District"]];
const groupCount = 12;
const perGroup = Math.ceil(count / groupCount);
const tags = Array.from({ length: 128 }, (_, i) => `PT-${String(i + 25).padStart(4, "0")}`);
const groups = Array.from({ length: groupCount }, (_, i) => `${isScada ? "Station" : "District"} ${String(i + 1).padStart(2, "0")}`);
const statuses = ["New", "Scheduled", "Active", "Waiting parts", "Inspected", "Closed", "Reopened"];
const descriptions = ["Inspect check valve", "Verify flow calibration", "Replace shaft seal", "Repair access cover", "Test control loop",
    "Review event history", "Clean level transmitter", "Inspect corrosion · khu vực 2", null];
const start = Date.UTC(2025, 0, 1);
const delays = 2;
let setupMs = 0, runtimeMs = 0, rawBytes = 0, payloadCharacters = 0, physicalRows = 0, fetches = 0;
let peakHeap = process.memoryUsage().heapUsed;
const sample = () => { peakHeap = Math.max(peakHeap, process.memoryUsage().heapUsed); };
const host = { fetchMoreData: (aggregate?: boolean) => { if (aggregate !== false) throw new Error("Expected incremental fetch"); fetches++; return true; } };
const timer = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

type SourceRow = Array<string | number | boolean | null>;

function row(i: number): SourceRow {
    const hash = Math.imul(i + 1, 0x9e3779b9) >>> 0;
    const group = groups[Math.floor(i / perGroup)];
    if (isScada) {
        const instant = new Date(start + Math.floor(i / 128) * 5000).toISOString().slice(0, -1) + "0000";
        return [
            i + 1, group, tags[i % 128], instant, (3000 + hash % 3600) / 100,
            i % 71 === 0 ? null : (hash >>> 10) % 65000 / 100, (923 + hash % 3590) / 100, i % 173 === 0 ? "Uncertain" : "Good",
            Math.floor(i / 400) % 7 !== 0, i % 673 === 0 ? "Low pressure" : i % 883 === 0 ? "Comms fault" : "",
        ];
    }
    return [
        `WO-${i + 100000}`, group, statuses[hash % statuses.length], `ASSET-${hash % 32000}`,
        new Date(start + (hash % 730) * 86_400_000).toISOString().slice(0, 10),
        hash % 5 + 1, (2100 + hash % 910_000) / 100, i % 9 === 0 ? null : (1900 + (hash >>> 4) % 925_000) / 100,
        i % 7 < 3, descriptions[(hash >>> 10) % descriptions.length],
    ];
}

const packetField: powerbi.DataViewMetadataColumn = { displayName: "HPBI BlockStore", roles: { blockStore: true }, type: { text: true } };
const columns: powerbi.DataViewMetadataColumn[] = schema[1].map(([name, type]) => ({
    displayName: name, queryName: `${schema[0]}.${name}`, roles: { values: true },
    type: { numeric: type === "int64" || type === "float64", text: type === "text", dateTime: type === "date" || type === "datetime", bool: type === "boolean" },
}));
function view(fields: powerbi.DataViewMetadataColumn[], rows: SourceRow[], more: boolean): powerbi.DataView {
    // Blank model cells are null at runtime. The public SDK omits null from PrimitiveValue.
    return { metadata: { columns: fields, segment: more ? {} : undefined },
        table: { columns: fields, rows: rows as powerbi.DataViewTableRow[] } };
}

function pack() {
    const partitions: FixturePartition[] = [];
    for (let group = 0, start = 0; start < count; group++, start += perGroup) {
        const blocks: FixturePartition["blocks"] = [];
        const stop = Math.min(start + perGroup, count);
        for (let cursor = start; cursor < stop; cursor += BLOCKSTORE_DEFAULT_ROWS) {
            const end = Math.min(cursor + BLOCKSTORE_DEFAULT_ROWS, stop);
            const vectors: WireValue[][] = schema[1].map(() => []);
            for (let i = cursor; i < end; i++) {
                const values = row(i);
                for (let j = 0; j < values.length; j++) {
                    const value = values[j];
                    vectors[j].push(value == null ? null : typeof value === "boolean" ? value : String(value));
                }
                rawBytes += Buffer.byteLength(JSON.stringify(values), "utf8") + 1;
            }
            blocks.push(fixtureBlock(vectors.map((values, i) => fixtureColumn(values, schema[1][i][1] === "text")), end - cursor));
            sample();
        }
        partitions.push({ key: [groups[group]], blocks });
    }
    return packetize(schema, partitions, "BASE32", BLOCKSTORE_DEFAULT_CELL).packets;
}

const wallStart = performance.now();
let data;
if (mode === "standard") {
    const ingestion = new IncrementalData();
    for (let start = 0; start < count; start += 30_000) {
        if (start) {
            ingestion.requestNext(host);
            await timer(delays);
        }
        const generating = performance.now();
        const end = Math.min(start + 30_000, count);
        const rows = Array.from({ length: end - start }, (_, index) => row(start + index));
        // Compute standalone JSON bytes separately from client ingestion timing.
        for (const record of rows) rawBytes += Buffer.byteLength(JSON.stringify(record), "utf8") + 1;
        setupMs += performance.now() - generating;
        const input = view(columns, rows, end < count);
        const ingesting = performance.now();
        ingestion.accept(input, start === 0 ? "replace" : "segment");
        runtimeMs += performance.now() - ingesting;
        sample();
    }
    data = ingestion.data;
    physicalRows = count;
    payloadCharacters = rawBytes;
} else {
    const packStart = performance.now();
    const packets = pack();
    setupMs = performance.now() - packStart;
    physicalRows = packets.length;
    payloadCharacters = packets.reduce((sum, packet) => sum + packet.length, 0);
    let resolveWindow: () => void;
    const ingestion = new BlockStoreData(() => resolveWindow());
    for (let cursor = 0; cursor < packets.length; cursor += BLOCKSTORE_WINDOW) {
        if (cursor) {
            if (!ingestion.requestNext(host)) throw new Error("BlockStore stopped before all windows arrived");
            await timer(delays);
        }
        const end = Math.min(cursor + BLOCKSTORE_WINDOW, packets.length);
        const input = view([packetField], packets.slice(cursor, end).map(packet => [packet]), end < packets.length);
        const ingesting = performance.now();
        await new Promise<void>(resolve => {
            resolveWindow = resolve;
            ingestion.accept(input, cursor === 0 ? "replace" : "segment");
        });
        runtimeMs += performance.now() - ingesting;
        sample();
    }
    data = ingestion.data;
}
if (data.loadStatus?.completeness !== "complete" || data.rows.length !== count || data.rowKeys.length !== count) {
    throw new Error(`Incomplete benchmark case: ${JSON.stringify(data.loadStatus)}`);
}
const totalMs = performance.now() - wallStart - setupMs;
const groupField = isScada ? "scada_site" : "orders_district";
const measuredField = isScada ? "scada_pressure" : "orders_actual";
const filtering = performance.now();
const filtered = data.rows.filter(row => row[groupField] === groups[0]);
const aggregate = aggregateValue(filtered, measuredField, "sum");
const filterMs = performance.now() - filtering;
if (filtered.length !== perGroup || typeof aggregate !== "number" || !Number.isFinite(aggregate)) throw new Error("Invalid runtime analytics");
for (let index = 0; index < count; index += Math.max(1, Math.floor(count / 1000))) {
    const expected = row(index);
    Object.values(data.rows[index]).forEach((value, i) => {
        if (!Object.is(value, expected[i])) throw new Error(`Round trip differed at ${index} / ${i}`);
    });
}
sample();
const status = data.loadStatus.blockStore;
const summary = {
    dataset: kind, mode, logicalRows: count, columns: columns.length, physicalRows, fetches, hostDelayMs: delays,
    jsonRowBytes: rawBytes, transportAsciiBytes: payloadCharacters, gzipBytes: status?.compressedBytes ?? null,
    columnarBytes: status?.uncompressedBytes ?? null, compressMs: mode === "blockStore" ? setupMs : null,
    clientLoadMs: totalMs, ingestMs: runtimeMs, filterAggregateMs: filterMs, filteredRows: filtered.length,
    filteredSum: aggregate, sampledHeapBytes: peakHeap, peakRssKiB: process.resourceUsage().maxRSS,
};
writeFileSync(output, JSON.stringify(summary));
console.log(`${kind} ${count.toLocaleString()} ${mode}: ${(totalMs / 1000).toFixed(2)} s, ${physicalRows.toLocaleString()} physical rows`);
