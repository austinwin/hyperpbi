import { sha256 } from "@noble/hashes/sha256";

export const BLOCKSTORE_ROLE = "blockStore";
export const BLOCKSTORE_FIELD = "HPBI BlockStore";
export const BLOCKSTORE_WINDOW = 400;
export const BLOCKSTORE_DEFAULT_ROWS = 8_192;
export const BLOCKSTORE_DEFAULT_CELL = 25_000;
export const BLOCKSTORE_MAX_CELL = 32_000;
export const BLOCKSTORE_MAX_JSON = 32 * 1024 * 1024;
export const BLOCKSTORE_MAX_COMPRESSED = BLOCKSTORE_MAX_JSON + 128 * 1024;
export const BLOCKSTORE_MAX_PENDING = 96 * 1024 * 1024;
const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const HEX = "0123456789ABCDEF";
export const utf8 = new TextEncoder();
export const utf8Reader = new TextDecoder("utf-8", { fatal: true });

export const blockStoreTypes = ["text", "boolean", "int64", "float64", "fixed4", "date", "datetime", "datetimezone", "time", "duration", "binary", "null"] as const;
export type BlockStoreType = typeof blockStoreTypes[number];
export type BlockStoreEncoding = "HEX" | "BASE32";
export type BlockStoreMode = "auto" | "standard" | "blockStore";
export type BlockStoreSchema = [table: string, fields: Array<[name: string, type: BlockStoreType]>, partitions: string[]];
// Row arrays never leave the loader until they pass manifest validation.
export type WireValue = string | boolean | null;
export type ColumnVector = [0, WireValue[]] | [1, WireValue[], number[]];

export interface BlockStorePacket {
    dataset: string;
    version: string;
    partition: string;
    block: number;
    chunk: number;
    chunks: number;
    rows: number;
    schemaHash: string;
    payloadHash: string;
    bytes: number;
    encoding: BlockStoreEncoding;
    payload: string;
}

function invalid(detail: string): never {
    throw new Error(detail);
}

function uint(value: string | undefined): number {
    if (!value || !/^\d{1,12}$/.test(value)) invalid("Invalid BlockStore packet number.");
    return Number(value);
}

export function parseBlockStorePacket(cell: unknown): BlockStorePacket {
    if (typeof cell !== "string" || cell.length > BLOCKSTORE_MAX_CELL || !cell.startsWith("HPBIS|1|")) {
        invalid("Invalid BlockStore v1 packet. Check the query, binding, and text-cell length.");
    }
    const [magic, protocol, dataset, version, partition, blockText, chunkText, chunksText, rowsText,
        schemaHash, payloadHash, bytesText, codec, encoding, payload, ...extra] = cell.split("|");
    const block = uint(blockText), chunk = uint(chunkText), chunks = uint(chunksText), rows = uint(rowsText), bytes = uint(bytesText);
    const isKey = (key: string, max: number) => key.length <= max && /^(?:[0-9A-F]{2})+$/.test(key);
    const hash = /^[0-9A-F]{16}$/;
    if (magic !== "HPBIS" || protocol !== "1" || extra.length || typeof payload !== "string" || !payload ||
        !isKey(dataset, 1024) || !isKey(partition, 2048) || !hash.test(version) || !hash.test(schemaHash) || !hash.test(payloadHash) ||
        codec !== "DEFLATE-GZIP" || (encoding !== "HEX" && encoding !== "BASE32") ||
        blockText.length !== 10 || chunkText.length !== 6 || chunk >= chunks || chunks > Math.ceil(BLOCKSTORE_MAX_COMPRESSED * 2 / 1024) + 1 ||
        (block === 0 ? rows !== 0 : rows < 1 || rows > 1_048_576) || bytes < 20 || bytes > BLOCKSTORE_MAX_COMPRESSED ||
        payload.length > encodedLength(bytes, encoding) || !(encoding === "HEX" ? /^[0-9A-F]+$/ : /^[A-Z2-7]+$/).test(payload)) {
        invalid("Malformed BlockStore packet header or payload.");
    }
    return { dataset, version, partition, block, chunk, chunks, rows, schemaHash, payloadHash, bytes, encoding, payload };
}

export function encodedLength(bytes: number, encoding: BlockStoreEncoding): number {
    return encoding === "HEX" ? bytes * 2 : Math.ceil(bytes * 8 / 5);
}

export function decodePacketBytes(chunks: Iterable<string>, packet: Pick<BlockStorePacket, "bytes" | "encoding">, size: number): Uint8Array {
    if (size !== encodedLength(packet.bytes, packet.encoding)) invalid("BlockStore payload length differs from its header.");
    const bits = packet.encoding === "HEX" ? 4 : 5;
    const lookup = packet.encoding === "HEX" ? hexLookup : base32Lookup;
    const bytes = new Uint8Array(packet.bytes);
    let buffer = 0, available = 0, offset = 0;
    for (const chunk of chunks) {
        for (let i = 0; i < chunk.length; i++) {
            buffer = (buffer << bits) | lookup[chunk.charCodeAt(i)];
            available += bits;
            if (available >= 8) {
                available -= 8;
                bytes[offset++] = buffer >>> available;
            }
        }
    }
    if (offset !== bytes.length || (buffer & ((1 << available) - 1)) !== 0) invalid(`Invalid ${packet.encoding} BlockStore padding.`);
    return bytes;
}

function alphabetLookup(alphabet: string) {
    const lookup = new Uint8Array(128);
    for (let i = 0; i < alphabet.length; i++) lookup[alphabet.charCodeAt(i)] = i;
    return lookup;
}
const hexLookup = alphabetLookup(HEX);
const base32Lookup = alphabetLookup(BASE32);

export function upperHex(bytes: Uint8Array): string {
    let result = "";
    for (const byte of bytes) result += HEX[byte >>> 4] + HEX[byte & 15];
    return result;
}

export function contentAddress(bytes: Uint8Array): string {
    return upperHex(sha256(bytes));
}

const crcTable = Uint32Array.from({ length: 256 }, (_, value) => {
    for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ ((value & 1) ? 0xEDB88320 : 0);
    return value;
});

/** Power Query's native GZip writer emits CRC-32 and byte length as its trailer. */
export function wireHash(bytes: Uint8Array): string {
    let crc = 0xffffffff;
    for (const byte of bytes) crc = crcTable[(crc ^ byte) & 255] ^ (crc >>> 8);
    const result = new DataView(new ArrayBuffer(8));
    result.setUint32(0, crc ^ 0xffffffff, true);
    result.setUint32(4, bytes.length, true);
    return upperHex(new Uint8Array(result.buffer));
}

export async function inflatePacket(bytes: Uint8Array, packet: Pick<BlockStorePacket, "payloadHash">, signal: AbortSignal): Promise<Uint8Array> {
    const trailer = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 8, 8);
    const size = trailer.getUint32(4, true);
    if (upperHex(bytes.subarray(bytes.length - 8)) !== packet.payloadHash || size === 0 || size > BLOCKSTORE_MAX_JSON) {
        invalid("BlockStore checksum or declared decompression size is invalid.");
    }
    signal.throwIfAborted();
    const output = new Uint8Array(size);
    const reader = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip")).getReader();
    const abort = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", abort, { once: true });
    try {
        let position = 0;
        for (;;) {
            const { done, value } = await reader.read();
            signal.throwIfAborted();
            if (done) break;
            if (position + value.length > size) invalid("BlockStore decompression exceeds its declared size.");
            output.set(value, position);
            position += value.length;
        }
        if (position !== size || wireHash(output) !== packet.payloadHash) invalid("BlockStore decompression failed integrity validation.");
        return output;
    } finally {
        signal.removeEventListener("abort", abort);
        await reader.cancel().catch(() => undefined);
        reader.releaseLock();
    }
}
