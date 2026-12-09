import { buildFieldDictionary } from "../data/fieldDictionary";
import type { NormalizedDashboardData } from "../data/normalizeDashboardData";
import type { DataRow, NormalizedField, Primitive } from "../data/normalizeData";
import { readonlyRowFactory } from "../data/readonlyRowView";
import {
    BLOCKSTORE_MAX_PENDING, blockStoreTypes, contentAddress, decodePacketBytes, encodedLength, inflatePacket,
    parseBlockStorePacket, upperHex, utf8, utf8Reader, wireHash,
    type BlockStorePacket, type BlockStoreSchema, type BlockStoreType,
} from "./protocol";

export interface BlockStoreDiagnostics {
    physicalRows: number;
    duplicateChunks: number;
    receivedBlocks: number;
    expectedBlocks: number;
    recoveredRows: number;
    expectedRows: number;
    columns: number;
    compressedBytes: number;
    uncompressedBytes: number;
    transportCharacters: number;
    fetchMs: number;
    decodeMs: number;
    totalMs: number;
    cacheHits: number;
    cacheMisses: number;
    cacheBytes: number;
    peakCacheBytes: number;
    heapBytes?: number;
    integrity: "loading" | "verified" | "failed";
}

type DecodedColumn = { values: Primitive[]; indices?: number[] };
interface MaterializedBlock { rows: DataRow[]; rowKeys: string[] }
interface Block {
    header: Omit<BlockStorePacket, "payload" | "chunk">;
    chunks: Map<number, string>;
    receipts: Map<number, string>;
    characters: number;
    materialized?: MaterializedBlock;
}
interface Partition {
    blocks: Map<number, Block>;
    expected?: { blocks: number; rows: number; hash: string };
    keyValues?: Primitive[];
}
interface ParkedBlock { block: Block; partition: Partition; bytes: Uint8Array }

function parse(value: string): unknown { return JSON.parse(value); }
function check(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}
const natural = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const integerText = /^-?(?:0|[1-9]\d{0,18})$/;
const finiteText = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/;
const dateText = /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])$/;
const dateTimeText = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{7}$/;
const dateTimeZoneText = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{7}[+-]\d{2}:\d{2}$/;
const timeText = /^(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{7}$/;
const durationText = /^-?(?:\d+\.)?\d{2}:[0-5]\d:[0-5]\d(?:\.\d{1,7})?$/;
const binaryText = /^[0-9A-F]*$/;

function decodeValue(value: unknown, type: BlockStoreType): Primitive {
    if (value === null || (type === "boolean" && typeof value === "boolean")) return value;
    check(typeof value === "string", "BlockStore value does not match its schema.");
    if (type === "text") return value;
    if (type === "int64") {
        check(integerText.test(value), "Invalid BlockStore whole number.");
        const absolute = value[0] === "-" ? value.slice(1) : value;
        check(absolute.length < 19 || absolute <= (value[0] === "-" ? "9223372036854775808" : "9223372036854775807"), "BlockStore whole number exceeds Int64.");
        const numeric = Number(value);
        return Number.isSafeInteger(numeric) ? numeric : value;
    }
    if (type === "float64") {
        if (value === "NaN") return NaN;
        if (value === "Infinity") return Infinity;
        if (value === "-Infinity") return -Infinity;
        const numeric = Number(value);
        check(finiteText.test(value) && Number.isFinite(numeric), "Invalid BlockStore floating-point number.");
        return numeric;
    }
    const pattern = type === "fixed4" ? /^-?\d{1,15}\.\d{4}$/ : type === "date" ? dateText :
        type === "datetime" ? dateTimeText : type === "datetimezone" ? dateTimeZoneText :
        type === "time" ? timeText : type === "duration" ? durationText : type === "binary" ? binaryText : undefined;
    check(pattern?.test(value) && (type !== "binary" || value.length % 2 === 0), "BlockStore value does not match its declared scalar type.");
    return value;
}

function readSchema(value: string, dataset: string): BlockStoreSchema {
    const data = parse(value);
    check(Array.isArray(data) && data.length === 3 && typeof data[0] === "string" &&
        upperHex(utf8.encode(data[0])) === dataset && Array.isArray(data[1]) && data[1].length &&
        Array.isArray(data[2]), "Invalid BlockStore schema.");
    const names = new Set<string>();
    for (const field of data[1]) {
        check(Array.isArray(field) && field.length === 2 && typeof field[0] === "string" && !names.has(field[0]) &&
            blockStoreTypes.some(type => type === field[1]), "Invalid or repeated BlockStore schema column.");
        names.add(field[0]);
    }
    const partitionNames = new Set<unknown>();
    for (const name of data[2]) {
        check(typeof name === "string" && names.has(name) && !partitionNames.has(name), "Invalid BlockStore partition column.");
        partitionNames.add(name);
    }
    return data as BlockStoreSchema;
}

function logicalDictionary([table, columns]: BlockStoreSchema) {
    const dictionary = buildFieldDictionary(columns.map(([name, type]) => ({
        displayName: name, queryName: `'${table.replaceAll("'", "''")}'[${name.replaceAll("]", "]]")}]`,
        type: {
            numeric: type === "float64" || type === "int64",
            dateTime: type === "date" || type === "datetime" || type === "datetimezone",
            bool: type === "boolean", text: type === "text" || type === "fixed4" || type === "time" || type === "duration" || type === "binary",
        },
    })));
    dictionary.keys.forEach((key, i) => {
        const field = dictionary.fields[key];
        field.origin = "blockstore-column";
        field.blockStoreType = columns[i][1];
        if (columns[i][1] === "date") field.dataType = "date";
    });
    return dictionary;
}

function decodeColumns(json: Uint8Array, schema: BlockStoreSchema, rowCount: number): DecodedColumn[] {
    const input = parse(utf8Reader.decode(json));
    check(Array.isArray(input) && input.length === schema[1].length, "BlockStore column count differs from the schema.");
    return input.map((column: unknown, i): DecodedColumn => {
        check(Array.isArray(column) && (column[0] === 0 || column[0] === 1) && column.length === column[0] + 2 &&
            Array.isArray(column[1]), "Invalid BlockStore column vector.");
        // Transform in place to avoid a second large array during publication.
        const values: unknown[] = column[1];
        const type = schema[1][i][1];
        if (column[0] === 0) {
            check(values.length === rowCount, "BlockStore column length differs from its row count.");
            if (type === "text") {
                check(values.every(value => value === null || typeof value === "string"), "Invalid BlockStore text value.");
            } else {
                for (let j = 0; j < values.length; j++) values[j] = decodeValue(values[j], type);
            }
            return { values: values as Primitive[] };
        }
        const indices: unknown = column[2];
        check(type === "text" && values.length > 0 && values.length <= rowCount && Array.isArray(indices) &&
            indices.length === rowCount && values.every(value => value === null || typeof value === "string") &&
            new Set(values).size === values.length &&
            indices.every(index => natural(index) && index < values.length), "Invalid BlockStore dictionary or dictionary index.");
        return { values: values as Primitive[], indices };
    });
}

function valueAt(column: DecodedColumn, index: number): Primitive {
    return column.values[column.indices ? column.indices[index] : index];
}

const CACHE_BUDGET = 48 * 1024 * 1024;
const CACHE_ENTRIES = 256;
class DecodedCache {
    private readonly entries = new Map<string, { value: DecodedColumn[]; bytes: number }>();
    bytes = 0;

    get(key: string): DecodedColumn[] | undefined {
        const entry = this.entries.get(key);
        if (entry) {
            this.entries.delete(key);
            this.entries.set(key, entry);
        }
        return entry?.value;
    }

    put(key: string, value: DecodedColumn[], bytes: number): void {
        // Conservative estimate for strings and array slots. Engine overhead varies.
        const cost = bytes * 2 + value.reduce((total, col) => total + 96 + 8 * (col.values.length + (col.indices?.length ?? 0)), 0);
        if (cost > CACHE_BUDGET) return;
        while (this.bytes + cost > CACHE_BUDGET || this.entries.size >= CACHE_ENTRIES) {
            const oldest = this.entries.keys().next().value!;
            this.bytes -= this.entries.get(oldest)!.bytes;
            this.entries.delete(oldest);
        }
        this.entries.set(key, { value, bytes: cost });
        this.bytes += cost;
    }

    clear(): void { this.entries.clear(); this.bytes = 0; }
}

const later = () => new Promise<void>(resolve => setTimeout(resolve, 0));

/** One host query, one cache scope. The host must authorize every transport row. */
export class BlockStoreSession {
    private readonly started = performance.now();
    private readonly controller = new AbortController();
    private readonly cache = new DecodedCache();
    private readonly stats: BlockStoreDiagnostics = {
        physicalRows: 0, duplicateChunks: 0, receivedBlocks: 0, expectedBlocks: 0, recoveredRows: 0,
        expectedRows: 0, columns: 0, compressedBytes: 0, uncompressedBytes: 0,
        transportCharacters: 0, fetchMs: 0, decodeMs: 0, totalMs: 0, cacheHits: 0, cacheMisses: 0,
        cacheBytes: 0, peakCacheBytes: 0, integrity: "loading",
    };
    private readonly partitions = new Map<string, Partition>();
    private readonly beforeSchema: ParkedBlock[] = [];
    private stamp?: Pick<BlockStorePacket, "dataset" | "version" | "schemaHash" | "encoding">;
    private schemaText?: string;
    private schema?: BlockStoreSchema;
    private dictionary?: ReturnType<typeof logicalDictionary>;
    private partitionPositions: number[] = [];
    private pendingCharacters = 0;
    private parkedBytes = 0;
    private finishedAt?: number;

    get fields(): Record<string, NormalizedField> { return this.dictionary?.fields ?? {}; }
    get signal(): AbortSignal { return this.controller.signal; }
    get diagnostics(): BlockStoreDiagnostics {
        const heap = (performance as Performance & { memory?: { usedJSHeapSize?: number } }).memory?.usedJSHeapSize;
        return { ...this.stats, cacheBytes: this.cache.bytes, heapBytes: heap, totalMs: (this.finishedAt ?? performance.now()) - this.started };
    }

    recordFetch(ms: number): void { this.stats.fetchMs += ms; }

    async receive(cells: Iterable<unknown>): Promise<void> {
        const start = performance.now();
        try {
            for (const cell of cells) {
                this.signal.throwIfAborted();
                await this.receivePacket(parseBlockStorePacket(cell), (cell as string).length);
            }
        } finally {
            this.stats.decodeMs += performance.now() - start;
        }
    }

    private async receivePacket(packet: BlockStorePacket, characters: number): Promise<void> {
        const { payload, chunk, ...header } = packet;
        this.stamp ??= header;
        const { dataset, version, schemaHash, encoding } = this.stamp;
        check(dataset === packet.dataset && version === packet.version && schemaHash === packet.schemaHash &&
            encoding === packet.encoding, "Power BI returned mixed BlockStore datasets, versions, schemas, or encodings.");
        let partition = this.partitions.get(packet.partition);
        if (!partition) {
            partition = { blocks: new Map() };
            this.partitions.set(packet.partition, partition);
        }
        if (partition.expected) check(packet.block <= partition.expected.blocks, "Unexpected BlockStore block ID.");
        let block = partition.blocks.get(packet.block);
        if (!block) {
            block = { header, chunks: new Map(), receipts: new Map(), characters: 0 };
            partition.blocks.set(packet.block, block);
        }
        const first = block.header;
        check(first.chunks === header.chunks && first.rows === header.rows &&
            first.payloadHash === header.payloadHash && first.bytes === header.bytes, "Conflicting BlockStore chunk headers.");
        const receipt = contentAddress(utf8.encode(payload));
        this.signal.throwIfAborted();
        const previous = block.receipts.get(chunk);
        if (previous !== undefined) {
            check(previous === receipt, "Conflicting duplicate BlockStore chunk.");
            this.stats.duplicateChunks++;
            return;
        }
        block.receipts.set(chunk, receipt);
        block.chunks.set(chunk, payload);
        block.characters += payload.length;
        this.pendingCharacters += payload.length;
        this.stats.physicalRows++;
        this.stats.transportCharacters += characters;
        check(block.characters <= encodedLength(header.bytes, header.encoding), "BlockStore chunks exceed the declared payload length.");
        check(this.pendingCharacters * 2 + this.parkedBytes <= BLOCKSTORE_MAX_PENDING,
            "BlockStore pending chunks exceed the memory guard. Sort by HPBI BlockStore and use smaller blocks or partitions.");
        if (block.chunks.size !== header.chunks) return;
        const ordered = Array.from({ length: header.chunks }, (_, index) => block.chunks.get(index)!);
        const bytes = decodePacketBytes(ordered, packet, block.characters);
        block.chunks.clear();
        this.pendingCharacters -= block.characters;
        if (packet.block === 0) {
            await this.readManifest(partition, block, bytes);
        } else if (this.schema) {
            await this.readBlock(partition, block, bytes);
        } else {
            this.parkedBytes += bytes.length;
            this.beforeSchema.push({ partition, block, bytes });
        }
    }

    private async readManifest(partition: Partition, block: Block, bytes: Uint8Array): Promise<void> {
        const json = await inflatePacket(bytes, block.header, this.signal);
        this.countBytes(bytes.length, json.length);
        const value = parse(utf8Reader.decode(json));
        check(Array.isArray(value) && value.length === 4 && typeof value[0] === "string" &&
            natural(value[1]) && natural(value[2]) && typeof value[3] === "string" && /^[0-9A-F]{16}$/.test(value[3]) &&
            ((value[1] === 0) === (value[2] === 0)) && value[1] <= value[2], "Invalid BlockStore partition manifest.");
        const [schemaText, blocks, rows, hash] = value as [string, number, number, string];
        check(wireHash(utf8.encode(schemaText)) === block.header.schemaHash, "BlockStore schema checksum mismatch.");
        partition.expected = { blocks, rows, hash };
        this.stats.expectedBlocks += blocks;
        this.stats.expectedRows += rows;
        for (const id of partition.blocks.keys()) check(id <= blocks, "Unexpected BlockStore block ID.");
        if (this.schema) {
            check(schemaText === this.schemaText, "BlockStore manifests contain different schemas.");
            return;
        }
        this.schema = readSchema(schemaText, block.header.dataset);
        this.schemaText = schemaText;
        this.dictionary = logicalDictionary(this.schema);
        this.partitionPositions = this.schema[2].map(name => this.schema![1].findIndex(([field]) => field === name));
        this.stats.columns = this.schema[1].length;
        for (const parked of this.beforeSchema) {
            this.parkedBytes -= parked.bytes.length;
            await this.readBlock(parked.partition, parked.block, parked.bytes);
        }
        this.beforeSchema.length = 0;
    }

    private partitionValues(key: string): Primitive[] {
        const bytes = new Uint8Array(key.length / 2);
        for (let index = 0; index < bytes.length; index++) bytes[index] = Number.parseInt(key.slice(2 * index, 2 * index + 2), 16);
        const values = parse(utf8Reader.decode(bytes));
        check(Array.isArray(values) && values.length === this.partitionPositions.length, "Invalid BlockStore partition key.");
        return this.partitionPositions.map((column, position) => decodeValue(values[position], this.schema![1][column][1]));
    }

    private async readBlock(partition: Partition, block: Block, bytes: Uint8Array): Promise<void> {
        const { header } = block;
        const address = contentAddress(bytes);
        this.signal.throwIfAborted();
        const cacheKey = `${header.partition}:${header.payloadHash}:${header.rows}:${address}`;
        let columns = this.cache.get(cacheKey);
        let jsonSize: number;
        if (columns) {
            this.stats.cacheHits++;
            jsonSize = new DataView(bytes.buffer, bytes.byteOffset + bytes.length - 4, 4).getUint32(0, true);
        } else {
            this.stats.cacheMisses++;
            const json = await inflatePacket(bytes, header, this.signal);
            jsonSize = json.length;
            columns = decodeColumns(json, this.schema!, header.rows);
            this.cache.put(cacheKey, columns, jsonSize);
            this.stats.peakCacheBytes = Math.max(this.stats.peakCacheBytes, this.cache.bytes);
        }
        const keys = this.dictionary!.keys;
        const rows: DataRow[] = [];
        const rowKeys: string[] = [];
        const prefix = `bs:${header.dataset}:${header.partition}:${header.block}:${address}:`;
        const template = Object.fromEntries(keys.map(key => [key, null]));
        const packed = keys.length >= 20 ? readonlyRowFactory(keys, (row: number, _key, i) => valueAt(columns[i], row)) : undefined;
        partition.keyValues ??= this.partitionValues(header.partition);
        for (let index = 0; index < header.rows; index++) {
            for (let p = 0; p < this.partitionPositions.length; p++) {
                check(Object.is(valueAt(columns[this.partitionPositions[p]], index), partition.keyValues[p]), "BlockStore block contains records outside its declared partition.");
            }
            if (packed) {
                rows.push(packed(index));
            } else {
                const row: DataRow = { ...template };
                for (let i = 0; i < keys.length; i++) {
                    row[keys[i]] = valueAt(columns[i], index);
                }
                rows.push(row);
            }
            rowKeys.push(prefix + index);
            if ((index & 16383) === 16383) {
                await later();
                this.signal.throwIfAborted();
            }
        }
        block.materialized = { rows, rowKeys };
        this.stats.receivedBlocks++;
        this.stats.recoveredRows += rows.length;
        this.countBytes(bytes.length, jsonSize);
    }

    private countBytes(compressed: number, uncompressed: number): void {
        this.stats.compressedBytes += compressed;
        this.stats.uncompressedBytes += uncompressed;
    }

    async finish(): Promise<NormalizedDashboardData> {
        check(this.schema && this.dictionary, "Power BI returned no complete BlockStore manifest for the selected partitions.");
        const started = performance.now();
        const rows: DataRow[] = [];
        const rowKeys: string[] = [];
        for (const partitionKey of [...this.partitions.keys()].sort()) {
            const partition = this.partitions.get(partitionKey)!;
            const expected = partition.expected;
            partition.keyValues ??= this.partitionValues(partitionKey);
            check(expected && partition.blocks.size === expected.blocks + 1, "BlockStore partition is missing its manifest or one or more blocks.");
            let rowCount = 0;
            const descriptors: string[] = [];
            for (let id = 1; id <= expected.blocks; id++) {
                const block = partition.blocks.get(id);
                check(block?.materialized, "BlockStore block is missing one or more chunks.");
                rowCount += block.materialized.rows.length;
                descriptors.push(`${block.header.rows}:${block.header.payloadHash}`);
            }
            check(rowCount === expected.rows && wireHash(utf8.encode(descriptors.join(","))) === expected.hash,
                "BlockStore partition does not match its manifest.");
            // Release block staging while building the dashboard's ordered arrays.
            for (let id = 1; id <= expected.blocks; id++) {
                const block = partition.blocks.get(id)!;
                for (const row of block.materialized!.rows) rows.push(row);
                for (const key of block.materialized!.rowKeys) rowKeys.push(key);
                partition.blocks.delete(id);
                if (id % 32 === 0) {
                    await later();
                    this.signal.throwIfAborted();
                }
            }
            this.partitions.delete(partitionKey);
        }
        this.stats.integrity = "verified";
        this.stats.decodeMs += performance.now() - started;
        this.finishedAt = performance.now();
        this.cache.clear();
        return { fields: this.dictionary.fields, rows, rowKeys };
    }

    cancel(failed = false): void {
        this.controller.abort();
        this.partitions.clear();
        this.beforeSchema.length = 0;
        this.cache.clear();
        if (failed) this.stats.integrity = "failed";
        this.finishedAt = performance.now();
    }
}
