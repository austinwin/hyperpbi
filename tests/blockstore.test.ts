// @vitest-environment node
import { readFileSync } from "node:fs";
import type powerbi from "powerbi-visuals-api";
import { deflateRawSync, inflateRawSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { BlockStoreSession } from "../src/blockstore/session";
import { BlockStoreData } from "../src/powerbi/BlockStoreData";
import {
    BLOCKSTORE_MAX_JSON, decodePacketBytes, inflatePacket, parseBlockStorePacket, upperHex, wireHash,
    type BlockStoreSchema, type ColumnVector,
} from "../src/blockstore/protocol";
import { defaultBlockStoreOptions, fxHPBIPack, generateBlockStoreQuery } from "../src/blockstore/powerQuery";
import { parseConfig } from "../src/config/hyperpbiConfig";
import { aggregateValue } from "../src/data/aggregations";
import { base32, fixtureBlock, packetize } from "./support/blockstore-fixture";

const schema: BlockStoreSchema = ["Orders", [
    ["District", "text"], ["Label", "text"], ["ID", "int64"], ["Cost", "fixed4"], ["Reading", "float64"], ["Day", "date"],
    ["Time", "datetimezone"], ["Open", "boolean"], ["Raw", "binary"], ["Duration", "duration"],
], ["District"]];
const edgeColumns: ColumnVector[] = [
    [1, ["A"], [0, 0, 0, 0]],
    [0, ["Việt 👩🏽‍🔧 aA", "Việt 👩🏽‍🔧 aA", "", null]],
    [0, ["9223372036854775807", "9223372036854775807", "-9223372036854775808", "47"]],
    [0, ["922337203685477.5807", "922337203685477.5807", "-922337203685477.5808", "0.0100"]],
    [0, ["1.0000000000000002", "1.0000000000000002", "5e-324", "-0"]],
    [0, ["2024-02-29", "2024-02-29", "2025-01-02", null]],
    [0, ["2025-01-02T10:11:12.1234567+05:30", "2025-01-02T10:11:12.1234567+05:30", "2025-01-02T05:00:00.0000000Z".replace("Z", "+00:00"), null]],
    [0, [true, true, false, null]],
    [0, ["AA00", "AA00", "", null]],
    [0, ["2.05:55:20", "2.05:55:20", "-00:01:00.0000001", null]],
];
const edges = fixtureBlock(edgeColumns, 4);
const alternate = fixtureBlock(edgeColumns.map((column, i) => i === 0 ? [1, ["B"], [0, 0, 0, 0]] : column), 4);
const column: powerbi.DataViewMetadataColumn = { displayName: "HPBI BlockStore", roles: { blockStore: true }, type: { text: true } };
function dataView(cells: string[], more = false, lastMergeIndex = -1): powerbi.DataView {
    return {
        metadata: { columns: [column], segment: more ? {} : undefined },
        table: { columns: [column], rows: cells.map(value => [value]), ...{ lastMergeIndex } },
    };
}
const change = (packet: string, index: number, value: string) => {
    const parts = packet.split("|");
    parts[index] = value;
    return parts.join("|");
};

describe("BlockStore columnar transport", () => {
    it.each(["HEX", "BASE32"] as const)("recovers every scalar, duplicate and stable row key from reordered %s chunks", async encoding => {
        const partitions = [{ key: ["A"], blocks: [edges, edges] }, { key: ["B"], blocks: [alternate] }];
        const { packets } = packetize(schema, partitions, encoding, 250);
        const loader = new BlockStoreSession();
        const reversed = [...packets].reverse();
        for (const packet of [...reversed, reversed[0]]) await loader.receive([packet]);
        const data = await loader.finish();
        expect(data.rows).toHaveLength(12);
        expect(data.rows[0]).toEqual(data.rows[1]);
        expect(data.rows[0]).toEqual(data.rows[4]);
        expect(new Set(data.rowKeys).size).toBe(12);
        expect(data.rows[0]).toEqual({
            orders_district: "A", orders_label: "Việt 👩🏽‍🔧 aA", orders_id: "9223372036854775807",
            orders_cost: "922337203685477.5807", orders_reading: 1.0000000000000002,
            orders_day: "2024-02-29", orders_time: "2025-01-02T10:11:12.1234567+05:30",
            orders_open: true, orders_raw: "AA00", orders_duration: "2.05:55:20",
        });
        expect(data.rows[2]).toMatchObject({ orders_label: "", orders_id: "-9223372036854775808", orders_reading: Number.MIN_VALUE });
        expect(data.rows[3]).toMatchObject({ orders_id: 47, orders_label: null, orders_reading: -0, orders_cost: "0.0100" });
        expect(data.fields.orders_id.blockStoreType).toBe("int64");
        expect(data.fields.orders_day.dataType).toBe("date");
        expect(data.rows.filter(row => row.orders_label === "")).toHaveLength(3);
        expect(aggregateValue(data.rows.filter(row => row.orders_district === "B"), "orders_reading", "sum")).toBe(2.0000000000000004);
        expect(loader.diagnostics).toMatchObject({ receivedBlocks: 3, recoveredRows: 12, cacheHits: 1, cacheMisses: 2,
            duplicateChunks: 1, integrity: "verified", cacheBytes: 0 });
        expect(loader.diagnostics.peakCacheBytes).toBeGreaterThan(0);
    });

    it("accepts only the complete partitions supplied by the native query", async () => {
        const { packets } = packetize(schema, [{ key: ["A"], blocks: [edges] }, { key: ["B"], blocks: [alternate] }], "HEX", 250);
        const key = Buffer.from('["B"]').toString("hex").toUpperCase();
        const loader = new BlockStoreSession();
        await loader.receive(packets.filter(packet => parseBlockStorePacket(packet).partition === key));
        const result = await loader.finish();
        expect(result.rows.map(row => row.orders_district)).toEqual(["B", "B", "B", "B"]);
    });

    it("fails closed for mixed scopes, incomplete partitions, chunk collisions and version changes", async () => {
        const { packets } = packetize(schema, [{ key: ["A"], blocks: [edges] }], "HEX", 280);
        const wrongScope = packetize(schema, [{ key: ["B"], blocks: [edges] }], "HEX", 280).packets;
        const invalidScope = new BlockStoreSession();
        await expect(invalidScope.receive(wrongScope)).rejects.toThrow("outside its declared partition");
        const missing = new BlockStoreSession();
        await missing.receive(packets.slice(0, -1));
        await expect(missing.finish()).rejects.toThrow(/missing one or more chunks|missing its manifest/);
        const conflict = new BlockStoreSession();
        await expect(conflict.receive([packets[0], packets[0].slice(0, -1) + (packets[0].endsWith("A") ? "B" : "A")])).rejects.toThrow("Conflicting duplicate");
        const mixed = new BlockStoreSession();
        await expect(mixed.receive([packets[0], wrongScope[0]])).rejects.toThrow("mixed BlockStore datasets");
        const second = new BlockStoreSession();
        await second.receive(packets);
        await second.finish();
        expect(second.diagnostics).toMatchObject({ cacheHits: 0, cacheMisses: 1 });
    });

    it("handles a manifested empty source and rejects an unmanifested empty view", async () => {
        const { packets } = packetize(schema, [{ key: [null], blocks: [] }], "HEX", 500);
        const loader = new BlockStoreSession();
        await loader.receive(packets);
        expect(await loader.finish()).toMatchObject({ rows: [], rowKeys: [] });
        await expect(new BlockStoreSession().finish()).rejects.toThrow("no complete BlockStore manifest");
    });

    it("rejects a corrupt Deflate stream, invalid encoding and decompression beyond the guard", async () => {
        const { packets } = packetize(schema, [{ key: ["A"], blocks: [edges] }], "HEX", 25000);
        const block = packets[1].split("|");
        const chars = block[14];
        const broken = change(packets[1], 14, chars.slice(0, 32) + "FF" + chars.slice(34));
        await expect(new BlockStoreSession().receive([packets[0], broken])).rejects.toThrow();
        expect(() => parseBlockStorePacket(change(packets[1], 14, "Abcd"))).toThrow("Malformed");
        expect(() => decodePacketBytes(["MYB"], { bytes: 1, encoding: "BASE32" }, 3)).toThrow("length");
        expect(() => decodePacketBytes(["MZ"], { bytes: 1, encoding: "BASE32" }, 2)).toThrow("padding");
        const oversized = new Uint8Array(24);
        new DataView(oversized.buffer).setUint32(20, BLOCKSTORE_MAX_JSON + 1, true);
        await expect(inflatePacket(oversized, { payloadHash: upperHex(oversized.subarray(-8)) }, new AbortController().signal)).rejects.toThrow("decompression size");
    });

    it("decodes Microsoft's published Power Query Deflate bytes with the BlockStore GZip framing", async () => {
        // https://learn.microsoft.com/en-us/powerquery-m/binary-decompress
        const deflate = Uint8Array.of(115, 103, 200, 7, 194, 20, 134, 36, 134, 74, 134, 84, 6, 0);
        const expected = Buffer.from("Goodbye", "utf16le");
        expect(inflateRawSync(deflate)).toEqual(expected);
        expect(inflateRawSync(deflateRawSync(expected))).toEqual(expected);
        const payloadHash = wireHash(expected);
        const framed = Buffer.concat([Buffer.from([31, 139, 8, 0, 0, 0, 0, 0, 0, 255]), deflate, Buffer.from(payloadHash, "hex")]);
        const wire = base32(framed);
        const reconstructed = decodePacketBytes([wire.slice(0, 7), wire.slice(7)], { bytes: framed.length, encoding: "BASE32" }, wire.length);
        expect(Buffer.from(await inflatePacket(reconstructed, { payloadHash }, new AbortController().signal))).toEqual(expected);
    });
});

describe("BlockStore Power BI lifecycle", () => {
    it("uses incremental windows and publishes logical rows only after manifest validation", async () => {
        const { packets } = packetize(schema, [{ key: ["A"], blocks: [edges, edges] }], "HEX", 300);
        const loader = new BlockStoreData(() => {});
        const host = { fetchMoreData: vi.fn(() => true) };
        expect(loader.accept(dataView(packets.slice(0, 2), true), "replace")).toBe(true);
        await vi.waitFor(() => expect(loader.canFetch).toBe(true));
        expect(loader.data.rows).toHaveLength(0);
        expect(loader.requestNext(host)).toBe(true);
        expect(loader.requestNext(host)).toBe(false);
        expect(host.fetchMoreData).toHaveBeenCalledWith(false);
        expect(loader.accept(dataView(packets.slice(1), false, 0), "segment")).toBe(true);
        await vi.waitFor(() => expect(loader.data.loadStatus?.completeness).toBe("complete"));
        expect(loader.data.rows).toHaveLength(8);
        expect(loader.selectionCount).toBe(0);
    });

    it("cancels an older decode and drains an outstanding callback before fetching a new partition", async () => {
        const a = packetize(schema, [{ key: ["A"], blocks: [edges] }], "HEX", 280).packets;
        const b = packetize(schema, [{ key: ["B"], blocks: [alternate] }], "HEX", 280).packets;
        const loader = new BlockStoreData(() => {});
        const host = { fetchMoreData: () => true };
        loader.accept(dataView(a, false), "replace");
        loader.accept(dataView(a.slice(0, 1), true), "replace");
        await vi.waitFor(() => expect(loader.canFetch).toBe(true));
        loader.requestNext(host);
        loader.accept(dataView(b.slice(0, 1), true), "replace");
        expect(loader.data.rows).toHaveLength(0);
        expect(loader.canFetch).toBe(false);
        expect(loader.accept(dataView(a.slice(1)), "segment")).toBe(true);
        await vi.waitFor(() => expect(loader.canFetch).toBe(true));
        loader.requestNext(host);
        loader.accept(dataView(b.slice(1)), "segment");
        await vi.waitFor(() => expect(loader.data.loadStatus?.completeness).toBe("complete"));
        expect(loader.data.rows.map(row => row.orders_district)).toEqual(["B", "B", "B", "B"]);
        expect(loader.data.loadStatus?.blockStore?.cacheHits).toBe(0);
    });

    it("does not treat host rejection or a truncated terminal view as complete", async () => {
        const { packets } = packetize(schema, [{ key: ["A"], blocks: [edges] }], "HEX", 280);
        const loader = new BlockStoreData(() => {});
        loader.accept(dataView(packets.slice(0, 1), true), "replace");
        await vi.waitFor(() => expect(loader.canFetch).toBe(true));
        expect(loader.requestNext({ fetchMoreData: () => false })).toBe(false);
        expect(loader.data.loadStatus).toMatchObject({ completeness: "incomplete", diagnosticCode: "HOST_FETCH_REJECTED" });
        loader.accept(dataView(packets.slice(0, -1)), "replace");
        await vi.waitFor(() => expect(loader.data.loadStatus).toMatchObject({ completeness: "incomplete", diagnosticCode: "BLOCKSTORE_INVALID" }));
        expect(loader.data.rows).toEqual([]);
    });

    it("clears recovered rows when Power BI sends a different binding before its Data update", async () => {
        const { packets } = packetize(schema, [{ key: ["A"], blocks: [edges] }], "HEX", 25000);
        const loader = new BlockStoreData(() => {});
        const first = dataView(packets);
        first.table!.columns = [{ displayName: column.displayName }];
        loader.accept(first, "replace");
        await vi.waitFor(() => expect(loader.data.rows).toHaveLength(4));
        expect(loader.syncMetadata({ metadata: { columns: [{ ...column, queryName: "Other.Transport" }] } })).toBe(true);
        expect(loader.data.rows).toEqual([]);
        expect(loader.data.loadStatus?.completeness).toBe("loading");
    });

    it("keeps Standard config implicit and escapes M query names and options", () => {
        expect(readFileSync(new URL("../docs/blockstore/fxHPBIPack.pq", import.meta.url), "utf8")).toBe(fxHPBIPack + "\n");
        expect(parseConfig('{"version":"1.0"}').config?.blockStore).toBeUndefined();
        expect(parseConfig('{"blockStore":{"mode":"unknown","diagnostics":"true"}}').errors).toHaveLength(2);
        const generated = generateBlockStoreQuery({
            ...defaultBlockStoreOptions, source: 'Name "#(lf)"', partitions: ["α", "X\nY"],
        });
        expect(generated).toContain('#"Name ""#(#)(lf)"""');
        expect(generated).toContain('Partitions = {"α", "X#(000a)Y"}');
    });
});
