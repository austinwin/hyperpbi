import { gzipSync } from "node:zlib";
import type { BlockStoreEncoding, BlockStoreSchema, ColumnVector, WireValue } from "../../src/blockstore/protocol";

export function base32(bytes: Uint8Array): string {
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
    let available = 0;
    let buffer = 0;
    let text = "";
    for (const value of bytes) {
        buffer = (buffer << 8) | value;
        available += 8;
        while (available >= 5) {
            available -= 5;
            text += alphabet[(buffer >>> available) & 31];
        }
    }
    if (available) text += alphabet[(buffer << (5 - available)) & 31];
    return text;
}

export function fixtureHash(json: string): string {
    return gzipSync(json).subarray(-8).toString("hex").toUpperCase();
}

export function fixtureColumn(values: WireValue[], text: boolean): ColumnVector {
    if (!text || values.length < 32 || new Set(values.slice(0, 128)).size * 2 > Math.min(128, values.length)) return [0, values];
    const dictionary = [...new Set(values)];
    if (dictionary.length * 4 > values.length) return [0, values];
    const index = new Map(dictionary.map((value, i) => [value, i]));
    return [1, dictionary, values.map(value => index.get(value)!)];
}

type Logical = { rows: number; bytes: Buffer };
export interface FixturePartition {
    key: WireValue[];
    blocks: Logical[];
}

export function fixtureBlock(columns: ColumnVector[], rows: number): Logical {
    const bytes = gzipSync(JSON.stringify(columns));
    return { rows, bytes };
}

export function packetize(schema: BlockStoreSchema, partitions: FixturePartition[], encoding: BlockStoreEncoding, maxCell: number) {
    const schemaText = JSON.stringify(schema);
    const schemaHash = fixtureHash(schemaText);
    const dataset = Buffer.from(schema[0]).toString("hex").toUpperCase();
    const hash = (block: Logical) => block.bytes.subarray(-8).toString("hex").toUpperCase();
    const partitionKey = (partition: FixturePartition) => Buffer.from(JSON.stringify(partition.key)).toString("hex").toUpperCase();
    const descriptors = partitions.map(partition => fixtureHash(partition.blocks.map(block => `${block.rows}:${hash(block)}`).join(",")));
    const version = fixtureHash(JSON.stringify([schemaHash, encoding, maxCell, partitions.map((partition, i) => [partitionKey(partition), descriptors[i]])]));
    const packets = partitions.flatMap((partition, partitionIndex) => {
        const manifest = JSON.stringify([schemaText, partition.blocks.length,
            partition.blocks.reduce((count, block) => count + block.rows, 0), descriptors[partitionIndex]]);
        return [{ rows: 0, bytes: gzipSync(manifest) }, ...partition.blocks].flatMap((block, id) => {
            const shape = (index: number, count: number) => [
                "HPBIS", "1", dataset, version, partitionKey(partition), String(id).padStart(10, "0"),
                String(index).padStart(6, "0"), String(count).padStart(6, "0"), block.rows,
                schemaHash, hash(block), block.bytes.length, "DEFLATE-GZIP", encoding, "",
            ].join("|");
            const size = maxCell - shape(0, 0).length;
            const encoded = encoding === "HEX" ? block.bytes.toString("hex").toUpperCase() : base32(block.bytes);
            const count = Math.ceil(encoded.length / size);
            return Array.from({ length: count }, (_, i) => shape(i, count) + encoded.slice(i * size, (i + 1) * size));
        });
    });
    return { packets, version };
}
