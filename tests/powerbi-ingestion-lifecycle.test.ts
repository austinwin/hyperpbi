// @vitest-environment node
import type powerbi from "powerbi-visuals-api";
import { describe, expect, it, vi } from "vitest";
import { IncrementalData } from "../src/powerbi/IncrementalData";
import { parseDataView } from "../src/data/parseDataView";
import { buildFieldDictionary } from "../src/data/fieldDictionary";
import { aggregateValue } from "../src/data/aggregations";
import { defaultConfig, defaultConfigJson } from "../src/config/hyperpbiConfig";
import { evaluateAuthoringData, prepareRuntimeData, validateAuthoringData } from "../src/editor/prepareAuthoringData";

const fields = (count: number): powerbi.DataViewMetadataColumn[] => Array.from({ length: count }, (_, index) => ({
    displayName: `Field ${index}`, queryName: `${index % 2 ? "Equipment" : "Orders"}.Field${index}`, index,
    roles: { values: true }, isMeasure: index % 3 === 1, type: { numeric: true },
}));
const view = (columns = fields(19), start = 0, count = 2, more = false, overlap?: number): powerbi.DataView => ({
    metadata: { columns, segment: more ? {} : undefined },
    table: { columns, rows: Array.from({ length: count }, (_, row) => columns.map((_, column) => start + row + column)),
        ...{ lastMergeIndex: overlap } },
});
const fetch = { fetchMoreData: () => true };

describe("Power BI field and query lifecycle", () => {
    it("keeps the no-Values landing page and external-source dashboard path available", () => {
        const ingestion = new IncrementalData(); ingestion.accept(undefined, "replace");
        expect(ingestion.data.loadStatus?.completeness).toBe("complete");
        expect(ingestion.data.rows).toEqual([]);
    });
    it.each([8, 19, 25, 50])("synchronizes %i fields before any rows, including related-table measures", count => {
        const ingestion = new IncrementalData();
        ingestion.accept({ metadata: { columns: fields(count) } }, "replace");
        expect(Object.keys(ingestion.data.fields)).toHaveLength(count);
        expect(ingestion.data.loadStatus).toMatchObject({ completeness: "incomplete", diagnosticCode: "HOST_QUERY_UNAVAILABLE", fieldCount: count });
        expect(ingestion.data.rows).toHaveLength(0);
        expect(ingestion.canFetch).toBe(false);
        ingestion.accept(view(fields(count)), "replace");
        expect(ingestion.data.loadStatus?.completeness).toBe("complete");
        expect(ingestion.data.fields.equipment_field1.kind).toBe("measure");
        expect(ingestion.data.rows[1].equipment_field1).toBe(2);
    });

    it("reports a 19 versus 8 metadata/result mismatch without losing metadata or inventing row values", () => {
        const input = view(fields(8)); input.metadata.columns = fields(19);
        expect(Object.keys(parseDataView(input).fields)).toHaveLength(19);
        const ingestion = new IncrementalData(); ingestion.accept(input, "replace");
        expect(Object.keys(ingestion.data.fields)).toHaveLength(19);
        expect(ingestion.data.rows).toHaveLength(0);
        expect(ingestion.data.loadStatus?.diagnosticCode).toBe("HOST_METADATA_MISMATCH");
    });

    it.each([8, 50])("maps shuffled physical cells to %i metadata fields", count => {
        const columns = fields(count), input = view(columns);
        input.table!.columns = [...columns].reverse(); input.table!.rows = input.table!.rows!.map(row => [...row].reverse());
        const ingestion = new IncrementalData(); ingestion.accept(input, "replace");
        expect(ingestion.data.rows[1].orders_field0).toBe(1);
        expect(ingestion.data.rows[1].equipment_field1).toBe(2);
    });

    it("handles additions, removals, reorder, rename, format and type updates while loading", () => {
        const ingestion = new IncrementalData(); ingestion.accept(view(fields(8), 0, 2, true), "replace");
        ingestion.requestNext(fetch);
        const oldRevision = ingestion.generation;
        expect(ingestion.syncMetadata({ metadata: { columns: fields(19) } })).toBe(true);
        expect(ingestion.generation).toBeGreaterThan(oldRevision);
        expect(Object.keys(ingestion.data.fields)).toHaveLength(19);
        expect(ingestion.data.rows).toHaveLength(0);
        expect(ingestion.accept(view(fields(8)), "segment")).toBe(false);
        ingestion.accept(view(fields(19), 0, 2, true), "replace"); ingestion.requestNext(fetch);
        const formatted = fields(19).map(column => ({ ...column, displayName: `Renamed ${column.index}`, format: "0.00" }));
        const revision = ingestion.generation;
        ingestion.syncMetadata({ metadata: { columns: formatted } });
        expect(ingestion.generation).toBe(revision);
        expect(ingestion.fetchPending).toBe(true);
        expect(ingestion.data.fields.orders_field0.displayName).toBe("Renamed 0");
        expect(ingestion.data.rows).toHaveLength(2);
        const reordered = formatted.slice(0, 8).reverse();
        ingestion.syncMetadata({ metadata: { columns: reordered } });
        expect(Object.keys(ingestion.data.fields)).toHaveLength(8);
        ingestion.accept(view(reordered), "replace");
        expect(Object.keys(ingestion.data.fields)[0]).toBe("equipment_field7");
        const changedType = reordered.map(column => ({ ...column, type: { text: true } }));
        ingestion.syncMetadata({ metadata: { columns: changedType } });
        expect(ingestion.data.rows).toHaveLength(0);
        expect(ingestion.data.fields.orders_field0.dataType).toBe("text");
    });

    it("preserves colliding keys across reorder, field addition and removal", () => {
        const raw = { displayName: "Amount", queryName: "Sales.Amount", type: { numeric: true } };
        const sum = { ...raw, queryName: "Sum(Sales.Amount)" };
        const first = buildFieldDictionary([raw, sum]);
        const reverse = buildFieldDictionary([sum, raw]);
        expect(reverse.keys).toEqual([...first.keys].reverse());
        expect(buildFieldDictionary([sum], first).keys).toEqual(["sales_amount_sum"]);
        expect(buildFieldDictionary([sum, raw], first).keys).toEqual(["sales_amount_sum", "sales_amount"]);
    });

    it.each([[30_001, 8], [100_003, 50]])("loads %i rows × %i fields without loss or repeated normalization", (total, count) => {
        const ingestion = new IncrementalData(), columns = fields(count);
        for (let start = 0; start < total; start += 30_000) {
            if (start) expect(ingestion.requestNext(fetch)).toBe(true);
            const overlap = start ? 1 : 0;
            ingestion.accept(view(columns, start - overlap, Math.min(30_000, total - start) + overlap, start + 30_000 < total, start ? 0 : undefined), start ? "segment" : "replace");
            if (start + 30_000 < total) expect(ingestion.data.rows.length).toBeLessThanOrEqual(5_000);
        }
        expect(ingestion.data.loadStatus).toMatchObject({ completeness: "complete", loadedRowCount: total });
        expect(ingestion.data.rows).toHaveLength(total);
        expect(ingestion.data.rows.at(-1)?.orders_field0).toBe(total - 1);
        expect(new Set(ingestion.data.rowKeys).size).toBe(total);
        expect(aggregateValue(ingestion.data.rows, "orders_field0", "sum")).toBe(total * (total - 1) / 2);
    });

    it("supports accumulated Append callbacks without duplicating the old prefix", () => {
        const ingestion = new IncrementalData(); ingestion.accept(view(fields(8), 0, 3, true), "replace");
        const first = ingestion.data;
        ingestion.requestNext(fetch); ingestion.accept(view(fields(8), 0, 6, true), "append");
        ingestion.requestNext(fetch); ingestion.accept(view(fields(8), 0, 9), "append");
        expect(ingestion.data.rows.map(row => row.orders_field0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
        expect(ingestion.data.rowKeys.slice(0, 3)).toEqual(first.rowKeys);
        expect(first.rows).toHaveLength(3);
    });

    it("ignores known duplicate and stale schema callbacks without cancelling the active query", () => {
        const ingestion = new IncrementalData(), old = view(fields(8), 0, 2, true);
        ingestion.accept(old, "replace"); ingestion.requestNext(fetch);
        ingestion.accept(view(fields(19), 10, 2, true), "replace"); ingestion.requestNext(fetch);
        expect(ingestion.accept(old, "segment")).toBe(false);
        expect(ingestion.accept(view(fields(8), 2, 2), "segment")).toBe(false);
        expect(ingestion.fetchPending).toBe(true);
        expect(Object.keys(ingestion.data.fields)).toHaveLength(19);
        ingestion.accept(view(fields(19), 12), "segment");
        expect(ingestion.data.rows.map(row => row.orders_field0)).toEqual([10, 11, 12, 13]);
        expect(ingestion.data.loadStatus?.completeness).toBe("complete");
    });

    it("handles timeout, late recovery, stale timers and retry without duplicate fetches", () => {
        const ingestion = new IncrementalData(); ingestion.accept(view(fields(8), 0, 2, true), "replace");
        ingestion.requestNext(fetch); const revision = ingestion.generation;
        expect(ingestion.timeout(revision)).toBe(true);
        expect(ingestion.canFetch).toBe(false);
        expect(ingestion.data.loadStatus?.diagnosticCode).toBe("HOST_TIMEOUT");
        ingestion.accept(view(fields(8), 2, 2), "segment");
        expect(ingestion.data.rows).toHaveLength(4);
        expect(ingestion.data.loadStatus?.completeness).toBe("complete");
        ingestion.beginRefresh();
        expect(ingestion.accept(view(fields(8)), "segment")).toBe(false);
        ingestion.accept(view(fields(8), 20, 2, true), "replace"); ingestion.requestNext(fetch);
        expect(ingestion.timeout(revision)).toBe(false);
        expect(ingestion.fetchPending).toBe(true);
        ingestion.accept(view(fields(8), 22), "segment");
        expect(ingestion.data.rows.map(row => row.orders_field0)).toEqual([20, 21, 22, 23]);
    });

    it.each(["reject", "throw"])("distinguishes host %s failures and recovers on replacement", failure => {
        const ingestion = new IncrementalData(); ingestion.accept(view(fields(8), 0, 2, true), "replace");
        ingestion.requestNext({ fetchMoreData: () => { if (failure === "throw") throw new Error("model query failed"); return false; } });
        expect(ingestion.data.loadStatus).toMatchObject({ failureSource: "powerbi", diagnosticCode: failure === "throw" ? "HOST_FETCH_FAILED" : "HOST_FETCH_REJECTED", completeness: "incomplete" });
        ingestion.accept(undefined, "replace");
        expect(ingestion.data.loadStatus?.completeness).toBe("incomplete");
        ingestion.accept(view(), "replace");
        expect(ingestion.data.loadStatus?.completeness).toBe("complete");
    });

    it("survives synchronous callbacks and ignores a rejected request superseded by a new query", () => {
        const ingestion = new IncrementalData(); ingestion.accept(view(fields(8), 0, 2, true), "replace");
        ingestion.requestNext({ fetchMoreData: () => { ingestion.accept(view(fields(19), 10), "replace"); return false; } });
        expect(ingestion.data.loadStatus?.completeness).toBe("complete");
        expect(Object.keys(ingestion.data.fields)).toHaveLength(19);
    });

    it("identifies runtime normalization failures separately and detects malformed continuations", () => {
        const ingestion = new IncrementalData(), broken = view();
        broken.table!.rows = new Proxy([], { get() { throw new Error("bad runtime input"); } });
        ingestion.accept(broken, "replace");
        expect(ingestion.data.loadStatus).toMatchObject({ failureSource: "hyperpbi", diagnosticCode: "RUNTIME_INGESTION_FAILED" });
        ingestion.accept(view(fields(8), 0, 2, true), "replace"); ingestion.requestNext(fetch);
        ingestion.accept(view(fields(8), 2, 1, true, 9), "segment");
        expect(ingestion.data.loadStatus?.diagnosticCode).toBe("HOST_SEGMENT_INVALID");
    });

    it.each(["loading", "incomplete"] as const)("validates metadata without evaluating %s KPI or dataset values", completeness => {
        const ingestion = new IncrementalData(); ingestion.accept(view(fields(8)), "replace");
        const data = { ...ingestion.data, loadStatus: { loadedRowCount: 2, moreRowsAvailable: false, completeness } };
        const read = vi.fn(() => { throw new Error("must not evaluate partial rows"); });
        data.rows = new Proxy(data.rows, { get: read });
        const text = JSON.stringify({ version: "2.0", calculations: { metrics: [{ key: "count", aggregation: "count" }] }, components: [{ id: "text", type: "text", text: "Ready" }] });
        const base = validateAuthoringData(text, defaultConfigJson, data);
        expect(base.errors).toEqual([]);
        expect(evaluateAuthoringData(base, data).configuredData).toBe(data);
        expect(prepareRuntimeData(data, base.specification!, defaultConfig).data).toBe(data);
        expect(read).not.toHaveBeenCalled();
    });
});

describe("Power BI loading policy", () => {
    const adaptive = { version: "1.0", dataLoading: { mode: "adaptive" } } as const;

    it("publishes immutable prefixes and keeps native selections on the original segment", () => {
        const ingestion = new IncrementalData();
        ingestion.configure(adaptive);
        const columns = fields(8);
        ingestion.accept(view(columns, 0, 3, true), "replace");
        const initial = ingestion.data;
        expect(initial.loadStatus).toMatchObject({ loadedRowCount: 3, completeness: "partial", canRequestMore: true });
        expect(ingestion.requestNext(fetch)).toBe(true);
        expect(ingestion.data.rows).toBe(initial.rows);
        const continuation = view(columns, 2, 4, true, 0);
        ingestion.accept(continuation, "segment");
        expect(initial.rows).toHaveLength(3);
        expect(ingestion.data.rows.map(row => row.orders_field0)).toEqual([0, 1, 2, 3, 4, 5]);
        const withTable = vi.fn(() => ({ createSelectionId: () => ({}) }));
        const host = { createSelectionIdBuilder: () => ({ withTable }) } as unknown as powerbi.extensibility.visual.IVisualHost;
        ingestion.getSelectionId(host, 3);
        expect(withTable).toHaveBeenCalledWith(continuation.table, 1);
        expect(ingestion.data.performance?.snapshot().phases.continuationWait?.calls).toBe(1);
    });

    it("resumes inside the delivered window after raising the cap and handles a capped final window", () => {
        const ingestion = new IncrementalData(), columns = fields(8);
        const setLimit = (maxLoadedRows?: number) => ingestion.configure({ ...adaptive, dataLoading: { mode: "adaptive", maxLoadedRows } });
        setLimit(2);
        ingestion.accept(view(columns, 0, 6, true), "replace");
        const keys = ingestion.data.rowKeys;
        expect(ingestion.data.loadStatus).toMatchObject({ loadedRowCount: 2, completeness: "limited", moreRowsAvailable: true, canRequestMore: false });
        setLimit(7);
        expect(ingestion.data.rows).toHaveLength(6);
        expect(ingestion.requestNext(fetch)).toBe(true);
        ingestion.accept(view(columns, 5, 3, false, 0), "segment");
        expect(ingestion.data.loadStatus).toMatchObject({ loadedRowCount: 7, completeness: "limited" });
        setLimit(1);
        expect(ingestion.data.rows).toHaveLength(1);
        setLimit();
        expect(ingestion.data.loadStatus).toMatchObject({ loadedRowCount: 8, completeness: "complete", moreRowsAvailable: false });
        expect(ingestion.data.rowKeys.slice(0, 2)).toEqual(keys);
        expect(ingestion.data.rows.map(row => row.orders_field0)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it("keeps an earlier complete result during refresh and prevents stale selections", () => {
        const ingestion = new IncrementalData(), columns = fields(8);
        ingestion.accept(view(columns, 0, 3), "replace");
        const previous = ingestion.data;
        ingestion.accept(view(columns, 10, 2, true), "replace");
        expect(ingestion.data.rows).toBe(previous.rows);
        expect(ingestion.data.loadStatus).toMatchObject({ stale: true, loadedRowCount: 2, completeness: "loading" });
        expect(ingestion.selectionCount).toBe(0);
        expect(ingestion.requestNext({ fetchMoreData: () => false })).toBe(false);
        expect(ingestion.data.rows).toBe(previous.rows);
        expect(ingestion.data.loadStatus).toMatchObject({ stale: true, completeness: "incomplete" });
        ingestion.beginRefresh();
        expect(ingestion.data.rows).toBe(previous.rows);
        ingestion.accept(view(columns, 20, 1), "replace");
        expect(ingestion.data.loadStatus).toMatchObject({ stale: false, completeness: "complete" });
        expect(ingestion.data.rows[0].orders_field0).toBe(20);
    });

    it("ignores conflicting same-binding overlap after superseding a request", () => {
        const ingestion = new IncrementalData(), columns = fields(8);
        ingestion.configure(adaptive);
        ingestion.accept(view(columns, 0, 3, true), "replace");
        ingestion.requestNext(fetch);
        ingestion.accept(view(columns, 10, 2, true), "replace");
        ingestion.requestNext(fetch);
        expect(ingestion.accept(view(columns, 2, 3, false, 0), "segment")).toBe(false);
        expect(ingestion.fetchPending).toBe(true);
        expect(ingestion.accept(view(columns, 11, 3, false, 0), "segment")).toBe(true);
        expect(ingestion.data.rows.map(row => row.orders_field0)).toEqual([10, 11, 12, 13]);
    });
});
