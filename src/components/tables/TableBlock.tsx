import { useEffect, useMemo, useRef, useState } from "preact/hooks";
import { indexRows } from "../../data/rowIndex";
import { useVirtualRowViewport } from "./useVirtualRowViewport";
import { tableVirtualRange, TABLE_OVERSCAN_ROWS, TABLE_ROW_HEIGHT } from "./tableVirtualRange";
export { tableVirtualRange, TABLE_OVERSCAN_ROWS, TABLE_ROW_HEIGHT } from "./tableVirtualRange";
import { sortRows } from "../../data/sorting";
import { DataRow } from "../../data/normalizeData";
import { TableColumn, TableComponent } from "../../schema/hyperpbiSchema";
import { useRenderContext } from "../../render/RenderContext";
import { formatValue } from "../../utils/formatValue";
import { Card } from "../layout/LayoutBlocks";
import { EmptyState } from "../system/EmptyState";
import { SlotRenderer } from "../custom/slotRenderer";
import { clearComponentInteraction, executeComponentInteraction } from "../../interactions/componentInteraction";
import { createInteractionPayload, payloadValueIsEmpty } from "../../interactions/interactionPayload";
import { dynamicEventKey } from "../../fragments/fragmentTypes";
import { resolveInteractionPolicy } from "../../interactions/interactionPolicy";
import { downloadTableExport, rowsForTableExport, tableExportColumns } from "./tableExport";

function columnDefinition(column: string | TableColumn): TableColumn {
    return typeof column === "string" ? { field: column } : column;
}

/** A final memory guard; the authored/format-pane data limit remains authoritative. */
export const MAX_RENDERED_TABLE_ROWS = 500_000;
export const MAX_NON_VIRTUAL_TABLE_ROWS = 5_000;
export const TABLE_VIRTUALIZATION_THRESHOLD = 100;
export function buildTableSearchIndex(rows: readonly DataRow[], fields: readonly string[]): string[] {
    return rows.map(row => fields.map(field => String(row[field] ?? "").toLowerCase()).join("\u0000"));
}

export function nextTableSelection(current: number[], index: number, multi: boolean): number[] {
    const selected = current.includes(index);
    return multi
        ? selected ? current.filter(item => item !== index) : [...current, index]
        : selected ? [] : [index];
}

function cellStyle(column: TableColumn, value: unknown): Record<string, string> | undefined {
    const rule = column.conditional?.find(item => {
        if (item.operator === "=") return value === item.value;
        if (item.operator === "!=") return value !== item.value;
        if (item.operator === ">") return Number(value) > Number(item.value);
        if (item.operator === ">=") return Number(value) >= Number(item.value);
        if (item.operator === "<") return Number(value) < Number(item.value);
        if (item.operator === "<=") return Number(value) <= Number(item.value);
        return item.operator === "contains" && String(value).includes(String(item.value));
    });
    if (!rule) return undefined;
    const safe = (input?: string) => input && /^(#[0-9a-f]{3,8}|rgba?\([\d\s,.%]+\))$/i.test(input) ? input : undefined;
    return { color: safe(rule.color) ?? "inherit", background: safe(rule.background) ?? "transparent" };
}

export function SimpleVirtualTable({ component }: { component: TableComponent }) {
    const context = useRenderContext();
    const { sourceRows, sourceRowKeys, data, settings, state, dispatch, getRowsForComponent, componentRows } = context;
    const id = component.id ?? "table";
    const liveContext = () => ({ ...context, state: context.getLatestContext?.().state ?? context.state });
    const dynamicTrigger = !component.disabled && context.dynamicEventKeys?.has(dynamicEventKey(id, "click"));
    const policy = resolveInteractionPolicy(component, context.config, "dataPoint");
    const sharedField = policy.enabled && policy.stateKey ? policy.field : undefined;
    const sharedValue = policy.stateKey ? state.values[policy.stateKey] : undefined;
    const rows = getRowsForComponent(id);
    const [page, setPage] = useState(1);
    const pendingPage = useRef<{ page: number; query?: number }>();
    const [sort, setSort] = useState<{ field: string; direction: "asc" | "desc" }>();
    const anonymousRowKeysRef = useRef(new WeakMap<object, string>());
    const anonymousRowKeySequenceRef = useRef(0);

    const columns = useMemo<TableColumn[]>(
        () => (component.columns?.length
            ? component.columns.map(columnDefinition)
            : Object.keys(data.fields).map<TableColumn>(field => ({ field })))
            .filter(column => data.fields[column.field] && column.visible !== false),
        [component.columns, data.fields],
    );
    const columnFields = useMemo(() => columns.map(column => column.field), [columns]);
    const configuredMaxRows = Math.min(component.maxRows ?? settings.table.maxRows, settings.table.maxRows, MAX_RENDERED_TABLE_ROWS);
    const needle = (state.tableSearch[id] ?? "").trim().toLowerCase();
    const searchActive = needle.length > 0;
    const selectedSourceRows = state.componentSelectedRows[id] ?? [];
    const selectedRows = useMemo(() => {
        if (context.interactionIndexSpace !== "component" || !context.datasetLineage) return selectedSourceRows;
        if (context.executionMode === "fragment" && context.powerBiSourceRowKeys) {
            const keys = new Set(state.componentSelectedRowKeys[id] ?? []);
            return context.datasetLineage.flatMap((indices, index) => indices.some(sourceIndex => keys.has(context.powerBiSourceRowKeys![sourceIndex])) ? [index] : []);
        }
        const selected = new Set(selectedSourceRows);
        return context.datasetLineage.flatMap((indices, index) => indices.some(sourceIndex => selected.has(sourceIndex)) ? [index] : []);
    }, [selectedSourceRows, context.interactionIndexSpace, context.datasetLineage, context.executionMode, context.powerBiSourceRowKeys, state.componentSelectedRowKeys, id]);
    const highlightedRows = componentRows(id);
    const selectedRowSet = useMemo(() => new Set(selectedRows), [selectedRows]);
    const highlightedRowSet = useMemo(() => new Set(highlightedRows), [highlightedRows]);
    const prepared = useMemo(() => {
        // Test cells as needed; a retained lowercase string per record can
        // duplicate the entire text payload of a wide detail table.
        const matching = searchActive
            ? rows.filter(row => columnFields.some(field => String(row[field] ?? "").toLowerCase().includes(needle)))
            : rows;
        return sort ? sortRows(matching, sort.field, sort.direction) : matching;
    }, [rows, columnFields, needle, searchActive, sort]);
    const pageSize = Math.max(5, component.pageSize ?? 25);
    const paginate = component.pagination ?? settings.table.pagination;
    const virtualizationAllowed = component.virtualization?.enabled !== false && !paginate;
    const maxRows = virtualizationAllowed || paginate ? configuredMaxRows : Math.min(configuredMaxRows, MAX_NON_VIRTUAL_TABLE_ROWS);
    const displayedCount = Math.min(prepared.length, maxRows);
    const pages = Math.max(1, Math.ceil(displayedCount / pageSize));
    const currentPage = Math.min(page, pages);
    const pageOffset = paginate ? (currentPage - 1) * pageSize : 0;
    const pageRows = paginate ? Math.min(pageSize, displayedCount - pageOffset) : displayedCount;
    const rowHeight = Math.max(22, Math.min(80, component.virtualization?.rowHeight ?? (component.density === "compact" ? 27 : TABLE_ROW_HEIGHT)));
    const virtualizationThreshold = Math.max(1, component.virtualization?.threshold ?? TABLE_VIRTUALIZATION_THRESHOLD);
    const overscan = Math.max(1, Math.min(100, component.virtualization?.overscan ?? TABLE_OVERSCAN_ROWS));
    const virtualized = pageRows > MAX_NON_VIRTUAL_TABLE_ROWS ||
        virtualizationAllowed && pageRows > Math.min(virtualizationThreshold, MAX_NON_VIRTUAL_TABLE_ROWS);
    const { viewportRef, onScroll, resetScroll, scrollTop, viewportHeight } = useVirtualRowViewport(virtualized);
    const range = virtualized
        ? tableVirtualRange(pageRows, scrollTop, viewportHeight, rowHeight, overscan)
        : { start: 0, end: pageRows, topSpacer: 0, bottomSpacer: 0 };
    const visible = prepared.slice(pageOffset + range.start, pageOffset + range.end);

    useEffect(() => setPage(current => Math.min(current, pages)), [pages]);
    useEffect(() => {
        const pending = pendingPage.current;
        if (!pending) return;
        if (pending.query !== context.sourceQueryRevision) pendingPage.current = undefined;
        else if (pages >= pending.page) {
            pendingPage.current = undefined;
            setPage(pending.page);
        }
    }, [pages, context.sourceQueryRevision]);
    useEffect(() => { pendingPage.current = undefined; setPage(1); }, [needle, sort?.field, sort?.direction]);
    const morePages = Boolean(context.loadMoreRows && displayedCount < maxRows);
    const nextPage = () => {
        if (currentPage < pages) setPage(currentPage + 1);
        else if (context.loadMoreRows?.()) pendingPage.current = { page: currentPage + 1, query: context.sourceQueryRevision };
    };
    useEffect(resetScroll, [currentPage, needle, sort?.field, sort?.direction]);

    const toggleSort = (field: string) =>
        setSort(current => ({
            field,
            direction: current?.field === field && current.direction === "asc" ? "desc" : "asc",
        }));
    const rowKey = (row: DataRow, fallbackIndex: number, sourceIndex?: number) => {
        if (sourceIndex !== undefined)
            return sourceRowKeys[sourceIndex] ?? `source-row-${sourceIndex}`;
        let key = anonymousRowKeysRef.current.get(row);
        if (!key) {
            key = `table-row-${fallbackIndex}-${++anonymousRowKeySequenceRef.current}`;
            anonymousRowKeysRef.current.set(row, key);
        }
        return key;
    };

    const exportConfig = component.export;
    const exportEnabled = exportConfig?.enabled === true;
    const exportFormats = exportConfig?.formats?.length ? exportConfig.formats : ["csv" as const, "xlsx" as const];
    const exportScope = exportConfig?.scope ?? "selectedOrFiltered";
    const selectedExportIndices = useMemo(() => new Set([...selectedRows, ...highlightedRows]), [selectedRows, highlightedRows]);
    const exportedColumns = useMemo(() => tableExportColumns(columns, Object.fromEntries(Object.entries(data.fields).map(([field, definition]) => [field, definition.displayName]))), [columns, data.fields]);
    const runExport = (format: "csv" | "xlsx") => {
        const exportRows = rowsForTableExport(prepared, sourceRows, selectedExportIndices, exportScope);
        const title = exportConfig?.fileName ?? component.title ?? id;
        downloadTableExport(format, context.sourceReadiness === "partial" ? `${title}-loaded-rows` : title, exportRows, exportedColumns);
    };
    const toolbarVisible = (component.search ?? settings.table.search) || exportEnabled;
    const effectiveExportScope = exportScope === "selectedOrFiltered" ? selectedExportIndices.size ? "selected" : "filtered" : exportScope;

    return <>
        {toolbarVisible && <div class="hp-table-toolbar">
            {(component.search ?? settings.table.search) && <input class="form-control form-control-sm" type="search" placeholder="Search table…" value={state.tableSearch[id] ?? ""} onInput={event => dispatch({ type: "tableSearch", id, value: event.currentTarget.value })} />}
            <div class="hp-table-toolbar-actions">
                {selectedRows.length > 0 && <button type="button" class="btn btn-sm" onClick={() => clearComponentInteraction(policy, id, liveContext())}>{policy.internalMode === "filter" ? "Show all" : "Clear selection"}</button>}
                {exportEnabled && exportFormats.map(format => <button type="button" class="btn btn-sm hp-table-export" onClick={() => runExport(format)} disabled={effectiveExportScope === "selected" && selectedExportIndices.size === 0}>Export {effectiveExportScope} {format.toUpperCase()}</button>)}
            </div>
            <span>{prepared.length.toLocaleString()} rows</span>
        </div>}
        {columns.length > 0 && rows.length > 0 ? <div ref={viewportRef} class={`hp-table-wrap${virtualized ? " hp-table-virtual" : ""}${component.density === "compact" ? " is-compact" : ""}`} style={{ "--hp-table-row-height": `${rowHeight}px` }} onScroll={virtualized ? onScroll : undefined}>
            <table class="table table-sm table-vcenter hp-table" aria-rowcount={displayedCount}>
                <thead><tr>
                    {policy.showSelector && <th aria-label="Selection" />}
                    {columns.map(column => <th key={column.field} style={{ width: column.width ? `${column.width}px` : undefined }} aria-sort={sort?.field === column.field ? sort.direction === "asc" ? "ascending" : "descending" : "none"}>
                        <button type="button" onClick={() => toggleSort(column.field)}>{column.title ?? data.fields[column.field]?.displayName ?? column.field}{sort?.field === column.field ? sort.direction === "asc" ? " ↑" : " ↓" : ""}</button>
                    </th>)}
                </tr></thead>
                <tbody>
                    {range.topSpacer > 0 && <tr key="virtual-top" class="hp-table-spacer" aria-hidden="true"><td colSpan={columns.length + (policy.showSelector ? 1 : 0)} style={{ height: `${range.topSpacer}px` }} /></tr>}
                    {visible.map((row, visibleIndex) => {
                        const preparedIndex = pageOffset + range.start + visibleIndex;
                        const sourceIndex = prepared === sourceRows ? preparedIndex : indexRows(sourceRows).get(row);
                        const index = sourceIndex ?? -1;
                        const selected = sharedField ? !payloadValueIsEmpty(sharedValue) && row[sharedField] === sharedValue : selectedRowSet.has(index);
                        const highlighted = sharedField ? selected : highlightedRowSet.has(index);
                        const activate = (event: MouseEvent | KeyboardEvent) => {
                            const field = policy.field;
                            executeComponentInteraction(policy, createInteractionPayload(component, {
                                rowIndices: index >= 0 ? [index] : [],
                                sourceRowKeys: context.sourceRowKeys,
                                field,
                                value: field ? row[field] : undefined,
                                contextRows: [row],
                            }), liveContext(), { trigger: "click", multiSelect: event.ctrlKey || event.metaKey, event });
                        };
                        return <tr key={rowKey(row, preparedIndex, sourceIndex)} class={highlighted ? "hp-row-selected" : ""} aria-rowindex={preparedIndex + 2}
                            tabIndex={dynamicTrigger || sharedField ? 0 : undefined} onClick={activate}
                            aria-selected={sharedField ? selected : undefined}
                            onKeyDown={dynamicTrigger || sharedField ? event => {
                                if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                                    event.preventDefault();
                                    activate(event);
                                }
                            } : undefined}>
                            {policy.showSelector && <td><input type="checkbox" checked={selected} aria-label="Select row" /></td>}
                            {columns.map(column => <td key={column.field} class={column.hozAlign ? `text-${column.hozAlign}` : ""} style={cellStyle(column, row[column.field])}>{formatValue(row[column.field], column.format ?? data.fields[column.field]?.format)}</td>)}
                        </tr>;
                    })}
                    {range.bottomSpacer > 0 && <tr key="virtual-bottom" class="hp-table-spacer" aria-hidden="true"><td colSpan={columns.length + (policy.showSelector ? 1 : 0)} style={{ height: `${range.bottomSpacer}px` }} /></tr>}
                </tbody>
            </table>
        </div> : component.slots?.empty ? <SlotRenderer component={component} name="empty" /> : <EmptyState title="No table data">Bind fields or clear active filters.</EmptyState>}
        {prepared.length > maxRows && <div class="hp-table-warning">Showing the first {maxRows.toLocaleString()} rows for performance.</div>}
        {paginate && (pages > 1 || morePages) && <div class="hp-pagination"><button type="button" class="btn btn-sm" disabled={page <= 1} onClick={() => { pendingPage.current = undefined; setPage(current => current - 1); }}>Previous</button><span>Page {currentPage} of {pages}{context.sourceReadiness === "partial" ? " loaded" : ""}</span><button type="button" class="btn btn-sm" disabled={currentPage >= pages && !morePages} onClick={nextPage}>{currentPage >= pages && morePages ? "Load next page" : "Next"}</button></div>}
    </>;
}

export function TableBlock({ component }: { component: TableComponent }) {
    return <Card title={component.title}><SimpleVirtualTable component={component} /></Card>;
}
