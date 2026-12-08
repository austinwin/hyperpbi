import type powerbi from "powerbi-visuals-api";
import { readonlyRowFactory } from "./readonlyRowView";
import { buildFieldDictionary } from "./fieldDictionary";
import { DataRow, NormalizedField, Primitive } from "./normalizeData";

export interface NormalizedDashboardData { fields: Record<string, NormalizedField>; rows: DataRow[]; rowKeys: string[]; schemaFromField?: string; }

function normalizeValue(value: powerbi.PrimitiveValue | undefined): Primitive {
    if (value == null) return null;
    if (value instanceof Date) return value;
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
    return String(value);
}

export function dataViewRows(dataView?: powerbi.DataView) {
    const table = dataView?.table;
    if (table) {
        const rows = table.rows ?? [];
        const physical = table.columns ?? [];
        const { columns, positions } = reconcileColumns(dataView?.metadata.columns ?? [], physical);
        return { kind: "table", columns, positions, missingColumns: positions.some(position => position < 0), count: rows.length, rows,
            value: (row: number, column: number) => positions[column] < 0 ? undefined : rows[row]?.[positions[column]] } as const;
    }
    const categorical = dataView?.categorical;
    const categories = categorical?.categories ?? [];
    const measures = Array.from(categorical?.values ?? []);
    const physical = [...categories, ...measures].map(item => item.source);
    const { columns, positions } = reconcileColumns(dataView?.metadata.columns ?? [], physical);
    const values = [...categories, ...measures].map(item => item.values);
    return { kind: "categorical", columns, positions, missingColumns: positions.some(position => position < 0), count: values.reduce((count, column) => Math.max(count, column.length), 0), value: (row: number, column: number) => values[positions[column]]?.[row] } as const;
}

/** Metadata is available before row delivery, and is not necessarily in the
 * physical table order. Never use a metadata ordinal as a cell ordinal. */
function reconcileColumns(metadata: powerbi.DataViewMetadataColumn[], physical: powerbi.DataViewMetadataColumn[]) {
    const columns = metadata.length ? metadata.map(column => ({ ...column })) : physical.map(column => ({ ...column }));
    const used = new Set<number>();
    const positions = columns.map(column => {
        const position = physical.findIndex((candidate, index) => !used.has(index) && (
            column.queryName ? candidate.queryName === column.queryName
                : candidate.queryName === undefined && (column.index !== undefined && candidate.index !== undefined
                    ? column.index === candidate.index : column.displayName === candidate.displayName)
        ));
        if (position >= 0) {
            used.add(position);
            Object.assign(column, { ...physical[position], ...column });
        }
        return position;
    });
    // Some hosts omit a physical column from metadata. It is still real metadata.
    physical.forEach((column, index) => {
        if (!used.has(index)) { columns.push(column); positions.push(index); }
    });
    return { columns, positions };
}

type FieldDictionary = ReturnType<typeof buildFieldDictionary>;

/** The host's opaque selection identity stays separate from the compact,
 * content-based key used by the dashboard. Duplicate records keep their own
 * ordinal across segments. Measures do not affect a dimension group's key. */
export class DashboardRowKeys {
    private readonly fields: string[];
    private readonly positions: number[];
    private readonly values: Array<Exclude<Primitive, Date>>;
    private readonly dateStrings = new Map<number, string>();
    private readonly occurrences = new Map<string, number>();

    constructor(dictionary: FieldDictionary) {
        const dimensions = dictionary.keys.filter(key => !["measure", "schema"].includes(dictionary.fields[key].type));
        const available = dictionary.keys.filter(key => dictionary.fields[key].type !== "schema");
        this.fields = dimensions.length ? dimensions : available;
        const positions = new Map(dictionary.keys.map((key, index) => [key, index]));
        this.positions = this.fields.map(key => positions.get(key)!);
        this.values = Array.from({ length: this.fields.length }, () => null);
    }

    next(row: DataRow): string {
        for (let index = 0; index < this.fields.length; index++) this.values[index] = this.keyValue(row[this.fields[index]]);
        return this.fingerprint();
    }

    nextTableRow(row: powerbi.DataViewTableRow, positions: readonly number[]): string {
        for (let index = 0; index < this.positions.length; index++) this.values[index] = this.keyValue(normalizeValue(row[positions[this.positions[index]]]));
        return this.fingerprint();
    }

    private keyValue(value: Primitive): Exclude<Primitive, Date> {
        if (!(value instanceof Date)) return value;
        const timestamp = value.getTime();
        if (!Number.isFinite(timestamp)) return null;
        let iso = this.dateStrings.get(timestamp);
        if (iso === undefined) {
            iso = value.toISOString();
            if (this.dateStrings.size === 2048) this.dateStrings.clear();
            this.dateStrings.set(timestamp, iso);
        }
        return iso;
    }

    private fingerprint(): string {
        const encoded = JSON.stringify(this.values);
        // Two independently seeded 53-bit fingerprints keep large text and
        // repeated field names out of retained keys. Ordinals never drop rows.
        let a = 0xdeadbeef, b = 0x41c6ce57, c = 0x6a09e667, d = 0xbb67ae85;
        for (let i = 0; i < encoded.length; i++) {
            const value = encoded.charCodeAt(i);
            a = Math.imul(a ^ value, 2654435761);
            b = Math.imul(b ^ value, 1597334677);
            c = Math.imul(c ^ value, 2246822507);
            d = Math.imul(d ^ value, 3266489909);
        }
        const base = `${((a ^ (b >>> 13)) >>> 0).toString(36)}.${((b ^ (a >>> 16)) >>> 0).toString(36)}.${((c ^ (d >>> 15)) >>> 0).toString(36)}.${((d ^ (c >>> 12)) >>> 0).toString(36)}`;
        const occurrence = this.occurrences.get(base) ?? 0;
        this.occurrences.set(base, occurrence + 1);
        return `${base}:${occurrence}`;
    }
}

export function appendDashboardRows(
    input: ReturnType<typeof dataViewRows>,
    dictionary: FieldDictionary,
    keys: DashboardRowKeys,
    output: NormalizedDashboardData,
    offset: number,
    useHostRows = false,
    end = input.count,
): void {
    const fields = dictionary.keys;
    const template = Object.fromEntries(fields.map(key => [key, null]));
    const schemaKey = fields.find(key => dictionary.fields[key].type === "schema");
    const packed = useHostRows && input.kind === "table" && fields.length >= 20
        ? readonlyRowFactory(fields, (values: powerbi.DataViewTableRow, _field, column) => normalizeValue(values[input.positions[column]]))
        : undefined;
    for (let index = offset; index < end; index++) {
        let row: DataRow;
        if (packed && input.kind === "table") {
            row = packed(input.rows[index]);
        } else {
            row = { ...template };
            for (let column = 0; column < fields.length; column++) row[fields[column]] = normalizeValue(input.value(index, column));
        }
        output.rows.push(row);
        output.rowKeys.push(packed && input.kind === "table" ? keys.nextTableRow(input.rows[index], input.positions) : keys.next(row));
        if (schemaKey && !output.schemaFromField && row[schemaKey]) output.schemaFromField = String(row[schemaKey]);
    }
}

export function normalizeDashboardData(dataView?: powerbi.DataView): NormalizedDashboardData {
    const input = dataViewRows(dataView);
    const dictionary = buildFieldDictionary(input.columns);
    const data: NormalizedDashboardData = { fields: dictionary.fields, rows: [], rowKeys: [] };
    appendDashboardRows(input, dictionary, new DashboardRowKeys(dictionary), data, 0);
    return data;
}
