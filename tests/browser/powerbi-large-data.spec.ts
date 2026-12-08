import { mkdir, readdir, writeFile } from "node:fs/promises";
import { expect, test, type Page } from "@playwright/test";
import { readZipEntries } from "../../scripts/package-profile-utils.mjs";
import { defaultConfig } from "../../src/config/hyperpbiConfig";

interface Workload {
    total: number;
    requests: number;
    selections: number;
    builderCalls: number;
    mode: number;
    rowRotation: number;
    peakHeap: number;
    windowMs: number;
    completeMs?: number;
    runtimeWindows: number[];
    fixtureWindows: number[];
    hostWaitWindows: number[];
    queryStart: number;
    configuration: string;
    refresh(rows: number, specification: string, rejectAfter?: number, omitEditMode?: boolean): void;
    edit(studio: boolean): void;
    destroy(): void;
    hostUpdate(options: unknown): void;
    retry(): void;
    hold: boolean;
}
declare global { interface Window { hpWorkload: Workload } }

const legacyConfiguration = JSON.stringify({ version: "1.0" });
const benchmark = process.env.HYPERPBI_BENCHMARK === "1";
test.use({ actionTimeout: 10_000, launchOptions: { args: ["--enable-precise-memory-info"] } });
test.skip(!benchmark && process.env.HYPERPBI_TEST_PACKAGES !== "1", "Build the Core PBIVIZ before running this host test.");

const tabsSpecification = JSON.stringify({
    version: "2.0",
    title: "Work order analytics",
    calculations: {
        fields: [{ key: "weighted_cost", type: "number", expression: { op: "*", args: [{ field: "orders_amount" }, { value: 2 }] } }],
        metrics: [{ key: "full_count", aggregation: "count" }],
    },
    data: {
        datasets: {
            districts: { source: "powerbi", groupBy: ["orders_district"], metrics: { totals: { op: "sum", field: "weighted_cost" } } },
        },
    },
    toolbar: [{ id: "filter", type: "searchBox", placeholder: "Filter work orders" }],
    components: [
        { id: "total", type: "metricGrid", metrics: [{ title: "Records", metric: "full_count", format: "integer" }] },
        {
            type: "tabs", id: "mainTabs", tabs: [
                { id: "analysis", title: "Analysis", children: [{ type: "barChart", id: "districts", dataset: "districts", category: "orders_district", measure: "totals", height: 180 }] },
                { id: "records", title: "Records", children: [{
                    type: "table", id: "records", title: "Records", columns: ["orders_workorder", "orders_status", "weighted_cost"],
                    pagination: false, search: true, interaction: { enabled: true, trigger: "click", internalMode: "highlight", internalScope: "self", externalMode: "selection", showSelector: true },
                }] },
                { id: "map", title: "Map", children: [{
                    type: "map", id: "locations", height: 250, basemap: { type: "none", visible: true },
                    layers: [{
                        id: "orders", name: "Work orders", performance: { maxFeatures: 200 },
                        source: { type: "powerbi", bindings: { latitude: "orders_northing", longitude: "orders_easting" } },
                        renderer: { type: "simple", symbol: { shape: "circle", radius: 3 } },
                    }],
                }] },
            ],
        },
    ],
});

async function mountVisual(page: Page, width: number, { directory = "dist", hostLatency = 0, profile = "core", configuration = legacyConfiguration, tableMaxRows = 5_000 } = {}) {
    const archive = (await readdir(directory)).find(name => name.endsWith(`-${profile}.pbiviz`));
    if (!archive) throw new Error(`Build the ${profile} PBIVIZ first.`);
    const entries = await readZipEntries(`${directory}/${archive}`);
    const manifest = JSON.parse([...entries].find(([path]) => path.endsWith(".pbiviz.json"))![1].toString("utf8"));
    const windowRows: number = manifest.capabilities.dataViewMappings[0].table.rows.dataReductionAlgorithm.window.count;
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.setContent('<div id="visual" style="width:1260px;height:810px"></div>');
    await page.addStyleTag({ content: manifest.content.css });
    await page.evaluate(() => Object.assign(window, { powerbi: {} }));
    await page.addScriptTag({ content: manifest.content.js });
    await page.evaluate(({ guid, width, configuration, windowRows, hostLatency, tableMaxRows }) => {
        const browser = window as unknown as { powerbi: { visuals: { plugins: Record<string, {
            create(options: unknown): { update(options: unknown): void; destroy(): void };
        }> } } };
        const element = document.querySelector<HTMLElement>("#visual")!;
        const layout = JSON.stringify({ advanced: true, bottomOpen: true, bottomHeight: 240, editorPercent: 40 });
        const names = ["WorkOrder", "Status", "District", "Amount", "Northing", "Easting"];
        const statuses = ["Open", "Ready", "Closed", "Scheduled", "Paused", "Pending", "Review"];
        const districts = Array.from({ length: 37 }, (_, index) => `District ${index + 1}`);
        const columns = Array.from({ length: width }, (_, index) => {
            const name = names[index] ?? `Field${index + 1}`;
            const numeric = index >= 3;
            return { displayName: name, queryName: `Orders.${name}`, index, roles: { values: true }, isMeasure: numeric, type: numeric ? { numeric: true } : { text: true } };
        });
        const viewport = { width: 1260, height: 810 };
        let dataStart = 0, revision = -1, activeSpecification = "", reject = Infinity, requestId = 0, queryStart = 0;
        const state: Workload = {
            total: 0, requests: 0, selections: 0, builderCalls: 0, mode: 0, rowRotation: 0, peakHeap: 0, windowMs: 0, configuration, hold: false, runtimeWindows: [], fixtureWindows: [], hostWaitWindows: [], queryStart: 0,
            refresh(rows, specification, rejectAfter, omitEditMode) {
                state.queryStart = queryStart = performance.now();
                requestId++;
                revision++;
                dataStart = 0;
                state.total = rows;
                state.requests = 0;
                state.windowMs = 0;
                state.runtimeWindows = []; state.fixtureWindows = []; state.hostWaitWindows = [];
                state.completeMs = undefined;
                reject = rejectAfter ?? Infinity;
                activeSpecification = specification;
                send(false, omitEditMode);
            },
            edit(studio) {
                state.mode = studio ? 1 : 0;
                visual.update({ type: 8, editMode: state.mode, viewport, dataViews: [{ metadata: metadata(false) }] });
            },
            destroy() { requestId++; visual.destroy(); },
            hostUpdate(options) { visual.update(options); },
            retry() { state.refresh(state.total, activeSpecification); },
        };
        const metadata = (more: boolean) => ({
            columns: state.total === 0 ? [] : columns,
            segment: more ? {} : undefined,
            objects: { dataLimit: { maxRows: tableMaxRows }, hyperpbiState: { specification: activeSpecification, configuration: state.configuration, studioLayout: layout } },
        });
        const makeRow = (index: number) => columns.map((_, field) => {
            if (field === 0) return `WO-${String(index).padStart(6, "0")}`;
            if (field === 1) return statuses[index % statuses.length];
            if (field === 2) return districts[index % districts.length];
            if (field === 3) return (index % 1_000) + revision;
            if (field === 4) return 29.5 + index % 500 / 1_000;
            if (field === 5) return -95.5 + index % 650 / 1_000;
            return (index + field) % 1_000_000;
        });
        const send = (append: boolean, omitEditMode = false) => {
            const start = performance.now();
            const end = Math.min(dataStart + windowRows, state.total);
            const overlap = append && dataStart > 0 ? 1 : 0;
            const offset = dataStart - overlap;
            const modelIndex = (index: number) => (offset + index + state.rowRotation) % state.total;
            const rows = Array.from({ length: end - offset }, (_, index) => makeRow(modelIndex(index)));
            const identity = rows.map((_row, index) => ({ stableKey: modelIndex(index) }));
            dataStart = end;
            const runtimeStart = performance.now();
            state.fixtureWindows.push(runtimeStart - start);
            visual.update({
                type: 2, viewport, editMode: omitEditMode ? undefined : state.mode, operationKind: append ? 2 : 0,
                dataViews: [{ metadata: metadata(end < state.total), table: { columns: state.total === 0 ? [] : columns, rows, identity, lastMergeIndex: overlap ? 0 : undefined } }],
            });
            state.runtimeWindows.push(performance.now() - runtimeStart);
            state.windowMs = Math.max(state.windowMs, performance.now() - start);
            if (end === state.total) state.completeMs = performance.now() - queryStart;
            const memory = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory;
            state.peakHeap = Math.max(state.peakHeap, memory?.usedJSHeapSize ?? 0);
        };
        const visual = browser.powerbi.visuals.plugins[guid].create({
            element,
            host: {
                hostCapabilities: { allowInteractions: true },
                persistProperties: ({ merge: [{ properties }] }: { merge: { properties: { configuration: string } }[] }) => {
                    state.configuration = properties.configuration;
                },
                switchFocusModeState: (enabled: boolean) => { state.mode = enabled ? 1 : 0; },
                refreshHostData: () => state.retry(),
                createSelectionManager: () => ({
                    clear: async () => [],
                    select: async (ids: unknown[]) => { state.selections += ids.length; return ids; },
                }),
                createSelectionIdBuilder: () => ({
                    withTable: (table: { identity: Array<{ stableKey: number }> }, index: number) => {
                        state.builderCalls++;
                        const key = table.identity[index].stableKey;
                        return { createSelectionId: () => ({ getKey: () => String(key), hasIdentity: () => true }) };
                    },
                }),
                fetchMoreData: (accumulated: boolean) => {
                    if (accumulated !== false) throw new Error("Visual requested accumulated segments.");
                    if (++state.requests > reject) return false;
                    if (state.hold) return true;
                    const current = requestId;
                    const requestStart = performance.now();
                    setTimeout(() => {
                        if (requestId !== current) return;
                        state.hostWaitWindows.push(performance.now() - requestStart);
                        send(true);
                    }, hostLatency);
                    return true;
                },
            },
        });
        window.hpWorkload = state;
    }, { guid: manifest.visual.guid, width, configuration, windowRows, hostLatency, tableMaxRows });
    return { windowRows, version: manifest.visual.version as string };
}

async function refresh(page: Page, rows: number, specification = tabsSpecification, rejectAfter?: number) {
    await page.evaluate(({ rows, specification, rejectAfter }) =>
        window.hpWorkload.refresh(rows, specification, rejectAfter), { rows, specification, rejectAfter });
}

const countText = (count: number) => count.toLocaleString("en-US");
const cases = benchmark
    ? [...[10_000, 50_000, 100_000, 250_000, 500_000].flatMap(rows => [25, 50].map(fields => [rows, fields])), [35_813, 21], [54_990, 21]]
    : [[10_000, 8], [35_813, 19], [100_003, 50]];

const lifecycleSpec = JSON.stringify({ version: "2.0", calculations: { metrics: [{ key: "n", aggregation: "count" }] }, components: [{ id: "count", type: "metricGrid", metrics: [{ title: "Records", metric: "n" }] }] });
async function deliverLifecycle(page: Page, { fields = 19, count = 2, more = false, operation = 0, metadataOnly = false, studio = true } = {}) {
    await page.evaluate(({ fields, count, more, operation, metadataOnly, studio, specification, configuration }) => {
        const columns = Array.from({ length: fields }, (_, index) => ({ displayName: `Field ${index}`, queryName: `${index % 2 ? "Equipment" : "Orders"}.Field${index}`, index, roles: { values: true }, isMeasure: index % 3 === 1, type: { numeric: true } }));
        window.hpWorkload.hostUpdate({ type: metadataOnly ? 8 : 2, editMode: studio ? 1 : 0, viewport: { width: 1260, height: 810 }, operationKind: metadataOnly ? undefined : operation, dataViews: [{ metadata: { columns, segment: more ? {} : undefined, objects: { hyperpbiState: { specification, configuration } } }, ...(metadataOnly ? {} : { table: { columns, rows: Array.from({ length: count }, (_, row) => columns.map((_, column) => row + column)) } }) }] });
    }, { fields, count, more, operation, metadataOnly, studio, specification: lifecycleSpec, configuration: legacyConfiguration });
}

for (const profile of ["core", "maps"]) test(`packaged ${profile} query lifecycle synchronizes metadata, ignores stale segments and preserves Studio drafts`, async ({ page }) => {
    const errors: string[] = []; page.on("pageerror", error => errors.push(error.message));
    await mountVisual(page, 8, { profile });
    await page.evaluate(() => { window.hpWorkload.hold = true; });
    await refresh(page, 100_003, lifecycleSpec);
    await expect.poll(() => page.evaluate(() => window.hpWorkload.requests)).toBe(1);
    await deliverLifecycle(page, { metadataOnly: true });
    await expect(page.locator(".hp-studio-data-status")).toContainText("19 fields");
    await expect(page.getByRole("alert")).toContainText("HOST_QUERY_UNAVAILABLE");
    await deliverLifecycle(page, { more: true });
    await expect(page.locator(".hp-studio-data-status")).toContainText("19 fields");
    const editor = page.locator(".hp-ai-import textarea");
    await editor.fill(lifecycleSpec.replace("Records", "Draft records"));
    await page.getByRole("button", { name: "Validate response & preview" }).click();
    await expect(page.locator(".hp-import-message")).toContainText("synchronized with the working JSON");
    await expect.poll(() => page.evaluate(() => window.hpWorkload.requests)).toBe(2);
    await deliverLifecycle(page, { fields: 8, operation: 2 });
    await expect(page.locator(".hp-studio-data-status")).toContainText("19 fields");
    await expect(editor).toHaveValue(/Draft records/);
    await deliverLifecycle(page, { operation: 2 });
    await expect(page.locator(".hp-studio-data-status")).toContainText("4 rows");
    for (let index = 0; index < 3; index++) {
        await deliverLifecycle(page, { metadataOnly: true, studio: false });
        await expect(page.locator(".hp-studio")).toHaveCount(0);
        await deliverLifecycle(page, { metadataOnly: true });
        await expect(page.locator(".hp-studio-data-status")).toContainText("19 fields");
    }
    await deliverLifecycle(page, { fields: 50, metadataOnly: true });
    await expect(page.locator(".hp-studio-data-status")).toContainText("50 fields");
    await deliverLifecycle(page, { fields: 8, metadataOnly: true });
    await expect(page.locator(".hp-studio-data-status")).toContainText("8 fields");
    await page.evaluate(() => window.hpWorkload.destroy());
    expect(errors).toEqual([]);
});

test("packaged timeout blocks KPIs, accepts a late continuation and retries a rejected host query", async ({ page }) => {
    await mountVisual(page, 19);
    await page.clock.install();
    await page.evaluate(() => { window.hpWorkload.hold = true; });
    await refresh(page, 100_003, lifecycleSpec);
    await page.clock.runFor(20);
    await expect.poll(() => page.evaluate(() => window.hpWorkload.requests)).toBe(1);
    await page.clock.fastForward(60_001);
    await expect(page.getByRole("alert")).toContainText("HOST_TIMEOUT");
    await expect(page.locator(".hp-metric-value")).toHaveCount(0);
    // Matching original host fields for this continuation.
    await page.evaluate(() => {
        const names = ["WorkOrder", "Status", "District", "Amount", "Northing", "Easting"];
        const columns = Array.from({ length: 19 }, (_, index) => ({ displayName: names[index] ?? `Field${index + 1}`, queryName: `Orders.${names[index] ?? `Field${index + 1}`}`, index, roles: { values: true }, isMeasure: index >= 3, type: index >= 3 ? { numeric: true } : { text: true } }));
        window.hpWorkload.hostUpdate({ type: 2, operationKind: 2, viewport: { width: 1260, height: 810 }, dataViews: [{ metadata: { columns }, table: { columns, rows: [["LAST", "Open", "District 1", ...Array.from({ length: 16 }, () => 1)]] } }] });
    });
    await expect(page.locator('[data-hp-id="count"] .hp-metric-value')).toHaveText("30,001");
    await refresh(page, 100_003, lifecycleSpec, 0);
    await page.clock.runFor(20);
    await expect(page.getByRole("alert")).toContainText("HOST_FETCH_REJECTED");
    await expect(page.getByRole("alert")).toContainText("Showing previous results");
    await expect(page.locator(".hp-metric-value")).toHaveText("30,001");
    await page.getByRole("button", { name: "Retry data query" }).click();
    await page.clock.runFor(20);
    await page.evaluate(() => { window.hpWorkload.hold = false; window.hpWorkload.refresh(31_003, JSON.stringify({version:"2.0",calculations:{metrics:[{key:"n",aggregation:"count"}]},components:[{id:"count",type:"metricGrid",metrics:[{title:"Records",metric:"n"}]}]})); });
    await page.clock.runFor(30);
    await expect(page.locator('[data-hp-id="count"] .hp-metric-value')).toHaveText("31,003");
    await page.evaluate(() => window.hpWorkload.destroy());
});

for (const [rows, fields] of cases) {
    test(`Power BI large data · ${rows} rows × ${fields} fields`, async ({ page }, testInfo) => {
        test.setTimeout(240_000);
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        const session = await page.context().newCDPSession(page);
        const heap = async () => {
            // Let queued Preact effects, chart disposal and observer callbacks settle.
            await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
            await session.send("HeapProfiler.collectGarbage");
            return (await session.send("Runtime.getHeapUsage")).usedSize;
        };
        const { windowRows } = await mountVisual(page, fields);
        await refresh(page, rows, "");
        await expect(page.locator(".hp-visual-welcome-field-summary")).toContainText(countText(rows));
        await expect(page.locator(".hp-data-load-notice")).toHaveCount(0);
        expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(Math.ceil(rows / windowRows) - 1);
        expect(await page.evaluate(() => window.hpWorkload.builderCalls)).toBe(0);
        const maxWindowMs = await page.evaluate(() => window.hpWorkload.windowMs);
        const retainedIngest = await heap();

        const openStudio = () => page.evaluate(() => window.hpWorkload.edit(true));
        await openStudio();
        await expect(page.locator(".hp-studio")).toBeVisible();
        const previewPage = page.getByRole("spinbutton", { name: "Data preview page" });
        await previewPage.fill(String(Math.ceil(rows / 25)));
        await previewPage.press("Tab");
        await expect(page.getByRole("button", { name: "Next data page" })).toBeDisabled();
        const previewTable = page.locator(".hp-studio-table-wrap");
        // Let the page-change effect reset the scroll position before scrolling the new page.
        await previewTable.evaluate(element => new Promise<void>(resolve =>
            requestAnimationFrame(() => requestAnimationFrame(() => {
                element.scrollTop = element.scrollHeight;
                resolve();
            })),
        ));
        await expect(previewTable).toContainText(`WO-${String(rows - 1).padStart(6, "0")}`);
        expect(await previewTable.locator("tbody tr").count()).toBeLessThanOrEqual(26);
        await page.getByRole("button", { name: "Preview changes", exact: true }).last().click();
        await expect(page.locator('[data-hp-id="record-summary"] .hp-metric-value').first()).toHaveText(countText(rows));
        const initialStudio = await heap();

        const leaveStudio = () => page.evaluate(() => window.hpWorkload.edit(false));
        await leaveStudio();
        const start = Date.now();
        await refresh(page, rows);
        const count = page.locator('[data-hp-id="total"] .hp-metric-value');
        await expect(count).toHaveText(countText(rows), { timeout: 45_000 });
        await expect(page.locator(".hp-data-load-notice")).toHaveCount(0);
        const refreshAndRenderMs = Date.now() - start;
        const chart = page.locator('[data-hp-id="districts"] canvas').first();
        const map = page.locator('[data-hp-id="locations"] .leaflet-container');
        const filter = page.getByPlaceholder("Filter work orders");
        const heaps: number[] = [];
        const timings: number[] = [];
        const cycles = benchmark ? 5 : 2;
        for (let index = 0; index < cycles; index++) {
            const started = Date.now();
            await page.getByRole("tab", { name: "Analysis", exact: true }).click();
            await expect(chart).toBeVisible();
            await filter.fill(`WO-${String(index).padStart(6, "0")}`);
            await expect(count).toHaveText("1", { timeout: 40_000 });
            await filter.fill("");
            await expect(count).toHaveText(countText(rows), { timeout: 40_000 });

            await page.getByRole("tab", { name: "Map", exact: true }).click();
            await expect(map).toBeVisible();
            await expect(chart).toHaveCount(0);
            await page.getByRole("tab", { name: "Records", exact: true }).click();
            await expect(map).toHaveCount(0);
            const row = page.locator('[data-hp-id="records"] tbody tr[aria-rowindex="2"]');
            await row.click();
            await expect(row).toHaveClass(/hp-row-selected/);
            await expect.poll(() => page.evaluate(() => window.hpWorkload.selections)).toBeGreaterThan(index);
            await row.click();

            await openStudio();
            const editor = page.locator(".hp-ai-import textarea");
            await editor.fill(tabsSpecification.replace("Work order analytics", `Work orders ${index}`));
            await page.getByRole("button", { name: "Validate response & preview" }).click();
            await expect(page.locator(".hp-import-message")).toContainText("synchronized with the working JSON");
            await leaveStudio();
            await refresh(page, rows);
            await expect(count).toHaveText(countText(rows), { timeout: 45_000 });
            await expect(page.locator(".hp-data-load-notice")).toHaveCount(0);
            await page.getByRole("tab", { name: "Analysis", exact: true }).click();
            await expect(chart).toBeVisible();
            timings.push(Date.now() - started);
            heaps.push(await heap());
        }
        const peakHeap = await page.evaluate(() => window.hpWorkload.peakHeap);
        const retainedGrowth = heaps.at(-1)! - heaps[1];
        if (heaps.length > 2) expect(retainedGrowth).toBeLessThan(Math.max(24 * 2 ** 20, heaps[1] * 0.12));
        await refresh(page, Math.max(rows, windowRows + 1), "", 0);
        await expect(page.getByRole("alert")).toContainText("Incomplete data");
        await page.evaluate(() => window.hpWorkload.destroy());
        await expect(page.locator("#visual").locator("> *")).toHaveCount(0);
        // The JavaScript modules remain loaded. The previous large row arrays
        // should disappear after teardown and a settled garbage collection.
        await expect.poll(heap, { timeout: 10_000 }).toBeLessThan(24 * 2 ** 20);
        const heapAfterDestroy = await heap();
        expect(errors).toEqual([]);

        const record = { rows, fields, maxWindowMs, retainedIngest, initialStudio, refreshAndRenderMs, timings, heaps, peakHeap, retainedGrowth, heapAfterDestroy };
        if (benchmark) {
            const output = ".verification/powerbi-benchmark";
            await mkdir(output, { recursive: true });
            await writeFile(`${output}/${rows}-${fields}.json`, JSON.stringify(record, null, 2) + "\n");
        }
        await testInfo.attach("performance", { body: JSON.stringify(record), contentType: "application/json" });
        console.log(JSON.stringify(record));
    });
}

test("packaged welcome identifies the build and saved progress can be hidden", async ({ page }, testInfo) => {
    const { version, windowRows } = await mountVisual(page, 21, { hostLatency: 1_500 });
    await page.locator("#visual").evaluate(element => { (element as HTMLElement).style.width = "318px"; });
    await refresh(page, 0, "");
    await expect(page.getByRole("heading", { name: "Connect your report data" })).toBeVisible();
    const build = page.locator(".hp-visual-welcome-build");
    await expect(build).toContainText(`Core · v${version}`);
    await expect(build.locator("time")).toHaveAttribute("datetime", /^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(await page.locator(".hp-visual-welcome").evaluate(element => element.scrollWidth)).toBeLessThanOrEqual(318);
    if (benchmark) await testInfo.attach("welcome-narrow", { body: await page.locator("#visual").screenshot(), contentType: "image/png" });
    await page.locator("#visual").evaluate(element => { (element as HTMLElement).style.width = "1260px"; });

    const total = page.locator('[data-hp-id="total"] .hp-metric-value');
    const notice = page.locator(".hp-data-load-notice");
    await refresh(page, 54_990);
    await expect(notice).toContainText(`${countText(windowRows)} rows received`);
    await expect(total).toHaveCount(0);
    await expect(total).toHaveText("54,990");

    await page.getByRole("tab", { name: "Records", exact: true }).click();
    await refresh(page, 54_990);
    await expect(notice).toBeVisible();
    await expect(page.getByRole("tab", { name: "Records", exact: true })).toHaveAttribute("aria-selected", "true");

    await page.evaluate(() => window.hpWorkload.edit(true));
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    await page.getByRole("menuitem", { name: /Runtime settings/ }).click();
    const checkbox = page.getByRole("checkbox", { name: "Show data loading indicator" });
    await expect(checkbox).toBeChecked();
    await checkbox.uncheck();
    await page.getByRole("button", { name: "Save & return" }).click();
    expect(await page.evaluate(() => JSON.parse(window.hpWorkload.configuration).renderer.showDataLoadProgress)).toBe(false);
    await refresh(page, 54_990);
    await expect(notice).toContainText("showing previous results");
    await expect(notice.locator(".hp-data-load-indicator")).toHaveCount(0);
    await expect(total).toHaveText("54,990");
    await expect(notice).toHaveCount(0);
    await expect(total).toHaveText("54,990");
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(1);

    await refresh(page, 54_990, tabsSpecification, 0);
    await expect(page.getByRole("alert")).toContainText("Incomplete data");
    await expect(total).toHaveText("54,990");
    await expect(page.getByRole("alert")).toContainText("HOST_FETCH_REJECTED");
});

const baselineDirectory = process.env.HYPERPBI_BASELINE_PACKAGE_DIR;
test("compare 54,990-row loading against the previous package", async ({ browser }, testInfo) => {
    test.skip(!baselineDirectory, "Supply the directory with the previous Core PBIVIZ for comparison.");
    const results = [];
    for (const directory of [baselineDirectory!, "dist"]) {
        const page = await browser.newPage();
        const { version, windowRows } = await mountVisual(page, 21, { directory, hostLatency: 30 });
        const timings: number[] = [];
        for (let index = 0; index < 6; index++) {
            await refresh(page, 54_990);
            await expect(page.locator('[data-hp-id="total"] .hp-metric-value')).toHaveText("54,990");
            await expect.poll(() => page.evaluate(() => window.hpWorkload.completeMs ?? 0)).toBeGreaterThan(0);
            expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(Math.ceil(54_990 / windowRows) - 1);
            const elapsed = await page.evaluate(() => window.hpWorkload.completeMs!);
            if (index > 0) timings.push(Math.round(elapsed));
        }
        results.push({ version, windowRows, continuationRequests: Math.ceil(54_990 / windowRows) - 1, timings });
        await page.close();
    }
    const record = { rows: 54_990, fields: 21, simulatedHostLatencyMs: 30, results };
    await testInfo.attach("comparison", { body: JSON.stringify(record), contentType: "application/json" });
    console.log(JSON.stringify(record));
});

test("native edit mode starts before Power BI data and survives updates without an edit mode", async ({ page }) => {
    const baseline = process.env.HYPERPBI_EDIT_BASELINE_PACKAGE_DIR;
    await mountVisual(page, 21, { directory: baseline ?? "dist" });
    await refresh(page, 0, "");
    await page.evaluate(() => window.hpWorkload.edit(true));
    if (baseline) {
        await expect(page.locator(".hp-studio")).toHaveCount(0);
    } else {
        await expect(page.locator(".hp-studio")).toBeVisible();
    }
    await page.evaluate(() => window.hpWorkload.refresh(1_000, "", undefined, true));
    if (baseline) {
        await expect(page.locator(".hp-studio")).toHaveCount(0);
    } else {
        await expect(page.locator(".hp-studio")).toBeVisible();
        await expect(page.getByRole("button", { name: "Preview changes", exact: true }).first()).toBeEnabled();
        await expect(page.locator(".hp-studio-data-status")).toContainText("21 fields");
        const openEditor = async () => {
            await page.getByRole("button", { name: "Advanced", exact: true }).click();
            await page.getByRole("menuitem", { name: /JSON editor/ }).click();
        };
        await openEditor();
        const editor = page.getByLabel("HyperPBI specification JSON", { exact: true });
        const draft = '{"unfinished":';
        await editor.fill(draft);
        await page.evaluate(() => window.hpWorkload.edit(false));
        await expect(page.locator(".hp-studio")).toHaveCount(0);
        await page.evaluate(() => window.hpWorkload.edit(true));
        await openEditor();
        await expect(editor).toHaveText(draft);
    }
});

function progressiveSpecification(pageSize?: number) {
    const spec = JSON.parse(tabsSpecification);
    spec.calculations.fields = [];
    spec.data.datasets.districts.metrics.totals.field = "orders_amount";
    spec.components[1].tabs[1].children[0].columns = ["orders_workorder", "orders_status", "orders_amount"];
    spec.components[1].tabs[1].children[0].pagination = Boolean(pageSize);
    spec.components[1].tabs[1].children[0].pageSize = pageSize;
    spec.components[1].tabs[1].children.push({ type: "text", id: "row-total-text", text: "Total {{metric.full_count}}" });
    spec.state = { activeTab: "records" };
    return JSON.stringify(spec);
}

test("a new Power BI visual loads the full query before the dashboard is saved", async ({ page }) => {
    await mountVisual(page, 21, { configuration: "", hostLatency: 400 });
    await refresh(page, 50_000, "");
    await expect(page.locator(".hp-data-load-notice")).toContainText("30,000 rows received");
    await expect.poll(() => page.evaluate(() => window.hpWorkload.requests)).toBe(1);
    await expect(page.locator(".hp-visual-welcome-field-summary")).toContainText("50,000 rows");
    await expect(page.getByRole("button", { name: "Load More", exact: true })).toHaveCount(0);
});

test("packaged On Demand paginates, changes mode in Studio, and persists the loading policy", async ({ page }) => {
    const configuration = JSON.stringify({ ...defaultConfig, dataLoading: { mode: "onDemand" } });
    const { windowRows } = await mountVisual(page, 21, { configuration, hostLatency: 100, tableMaxRows: 500_000 });
    await refresh(page, 100_000, progressiveSpecification(windowRows));
    await page.getByRole("tab", { name: "Records", exact: true }).click();
    await expect(page.getByRole("cell", { name: "WO-000000", exact: true })).toBeVisible();
    await expect(page.getByText("Awaiting complete data").first()).toBeVisible();
    await expect(page.locator('[data-hp-id="row-total-text"] .hp-text-block')).toContainText("Complete data required");
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(0);

    const selectedCell = page.getByRole("cell", { name: "WO-000001", exact: true });
    const selectedRow = page.getByRole("row").filter({ has: selectedCell });
    await selectedCell.click();
    await expect(selectedRow).toHaveClass(/hp-row-selected/);
    await page.evaluate(() => { window.hpWorkload.rowRotation = 1; });
    await refresh(page, 100_000, progressiveSpecification(windowRows));
    await expect(page.getByRole("cell", { name: "WO-000000", exact: true })).toHaveCount(0);
    await expect(selectedRow).toHaveClass(/hp-row-selected/);
    await expect(page.getByRole("row").filter({ has: page.getByRole("cell", { name: "WO-000002", exact: true }) })).not.toHaveClass(/hp-row-selected/);

    await page.getByRole("button", { name: "Load next page", exact: true }).click();
    await expect(page.locator(".hp-pagination")).toContainText("Page 2 of 2 loaded");
    await expect(page.getByRole("cell", { name: "WO-030001", exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(1);

    await page.evaluate(() => window.hpWorkload.edit(true));
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    await page.getByRole("menuitem", { name: /Runtime settings/ }).click();
    const mode = page.getByLabel("Loading mode");
    await expect(mode).toHaveValue("onDemand");
    await page.getByRole("combobox", { name: "Chart sampling algorithm" }).selectOption("lttb");
    await page.getByLabel("Target rendered points").fill("4200");
    await page.getByLabel("Target rendered points").press("Tab");
    await page.getByLabel("Resample on zoom").uncheck();
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(1);

    const maxRows = page.getByLabel("Maximum loaded rows");
    await maxRows.fill("65000");
    await maxRows.press("Tab");
    await mode.selectOption("fullDataset");
    const loadingSettings = page.locator(".hp-runtime-config-form > section").filter({ has: page.getByRole("heading", { name: "Performance", exact: true }) });
    await expect(loadingSettings.getByRole("status")).toHaveText(/65,000 rows loaded.*Row limit reached/);
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(2);
    await mode.selectOption("adaptive");
    await maxRows.fill("");
    await maxRows.press("Tab");
    await expect(loadingSettings.getByRole("status")).toHaveText(/90,000 rows loaded.*Partial data/);
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(2);
    await page.getByRole("button", { name: "Save & return" }).click();
    expect(await page.evaluate(() => JSON.parse(window.hpWorkload.configuration).dataLoading)).toMatchObject({ mode: "adaptive" });
    expect(await page.evaluate(() => JSON.parse(window.hpWorkload.configuration).chartSampling))
        .toEqual({ algorithm: "lttb", targetPoints: 4200, resampleOnZoom: false });
    await page.getByRole("button", { name: "Load All", exact: true }).click();
    await expect(page.locator('[data-hp-id="total"] .hp-metric-value')).toHaveText("100,000");
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(3);
});

const loadingSizes = process.env.HYPERPBI_LOADING_BENCHMARK === "1" ? [30_000, 50_000, 100_000, 500_000] : [50_000];

for (const rows of loadingSizes) {
    test(`packaged Adaptive loading benchmark · ${rows} rows × 25 fields`, async ({ page }, testInfo) => {
        test.setTimeout(120_000);
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        const cdp = await page.context().newCDPSession(page);
        const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        const heapMiB = async () => {
            await page.evaluate(frame);
            await cdp.send("HeapProfiler.collectGarbage");
            return (await cdp.send("Runtime.getHeapUsage")).usedSize / 2 ** 20;
        };
        const { windowRows } = await mountVisual(page, 25, { configuration: JSON.stringify({ ...defaultConfig, dataLoading: { mode: "adaptive" } }), hostLatency: 30, tableMaxRows: 500_000 });
        const sourceSize = Math.min(windowRows, rows);
        const baseHeap = await heapMiB();
        await refresh(page, rows, progressiveSpecification());
        const notice = page.locator(".hp-data-load-notice");
        const recordTable = page.locator('[data-hp-id="records"] table').first();
        const total = page.locator('[data-hp-id="total"] .hp-metric-value');
        await expect(recordTable).toBeVisible();
        const initialPaint = await page.evaluate(async () => {
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            return performance.now() - window.hpWorkload.queryStart;
        });
        const initialHeap = await heapMiB();
        if (rows > sourceSize) {
            await expect(notice).toContainText("Partial data");
            await expect(total).toHaveCount(0);
        } else await expect(total).toHaveText(countText(rows));
        const initialRequests = await page.evaluate(() => window.hpWorkload.requests);
        expect(initialRequests).toBe(0);

        const eventToFrame = (selector: string, action: "click" | "input", value?: string) => page.evaluate(async ({ selector, action, value }) => {
            const node = document.querySelector<HTMLInputElement>(selector)!;
            const started = performance.now();
            if (action === "click") node.click();
            else {
                node.value = value ?? "";
                node.dispatchEvent(new Event("input", { bubbles: true }));
            }
            await new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
            return performance.now() - started;
        }, { selector, action, value });
        const filterMs = await eventToFrame('input[placeholder="Filter work orders"]', "input", "WO-000001");
        await expect(recordTable).toHaveAttribute("aria-rowcount", "1");
        await eventToFrame('input[placeholder="Filter work orders"]', "input", "");
        const tabMs = await eventToFrame('[role="tab"]:nth-of-type(1)', "click");
        await expect(page.getByRole("tab", { name: "Analysis" })).toHaveAttribute("aria-selected", "true");
        await page.getByRole("tab", { name: "Records" }).click();
        let loadMoreMs: number | undefined;
        const tableBefore = await recordTable.elementHandle();
        const continuationStart = Date.now();
        if (rows > sourceSize) {
            await page.getByRole("button", { name: "Load More", exact: true }).click();
            await expect(recordTable).toHaveAttribute("aria-rowcount", String(Math.min(rows, windowRows * 2)));
            expect(await tableBefore!.evaluate(table => table.isConnected)).toBe(true);
            loadMoreMs = Date.now() - continuationStart;
            expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(1);
        }
        const afterOneHeap = await heapMiB();
        const allStart = Date.now();
        if (rows > windowRows * 2) await page.getByRole("button", { name: "Load All", exact: true }).click();
        await expect(total).toHaveText(countText(rows));
        const loadRemainingMs = rows > windowRows * 2 ? Date.now() - allStart : undefined;
        expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(Math.ceil(rows / windowRows) - 1);
        const finalHeap = await heapMiB();
        const fullFilterMs = await eventToFrame('input[placeholder="Filter work orders"]', "input", "WO-000001");
        await expect(recordTable).toHaveAttribute("aria-rowcount", "1");
        await eventToFrame('input[placeholder="Filter work orders"]', "input", "");
        await expect(total).toHaveText(countText(rows));
        const fullTabMs = await eventToFrame('[role="tab"]:nth-of-type(1)', "click");
        await expect(page.locator('[data-hp-id="districts"] canvas').first()).toBeVisible();
        const { runtimeWindows, fixtureWindows, hostWaitWindows, peakHeap } = await page.evaluate(() => window.hpWorkload);
        const record = { rows, fields: 25, initialRequests, initialPaint, filterMs, tabMs, fullFilterMs, fullTabMs, loadMoreMs, loadRemainingMs, baseHeap, initialHeap, afterOneHeap, finalHeap, peakHeapMiB: peakHeap / 2 ** 20, runtimeWindows, fixtureWindows, hostWaitWindows };
        if (process.env.HYPERPBI_LOADING_BENCHMARK === "1") {
            const output = ".verification/data-loading-benchmark";
            await mkdir(output, { recursive: true });
            await writeFile(`${output}/${rows}.json`, JSON.stringify(record, null, 2) + "\n");
        }
        console.log(JSON.stringify(record));
        await testInfo.attach("data-loading-performance", { body: JSON.stringify(record), contentType: "application/json" });
        expect(errors).toEqual([]);
    });
}

test("packaged dynamic series follow Power BI filter replacements without eager selection identities", async ({ page }) => {
    await mountVisual(page, 4, { configuration: JSON.stringify({ version: "1.0", dataLoading: { mode: "adaptive" } }) });
    const spec = { version: "2.0", components: [{
        type: "advancedChart", id: "packagedPressure", initOptions: { renderer: "svg" },
        seriesBy: { field: "plant", x: "hourDateTime", y: "averagePressure", type: "line" },
        options: { xAxis: { type: "time" }, yAxis: { min: 0 }, legend: { top: 0 } },
        interaction: { enabled: false },
    }] };
    const deliver = (names: string[], partial = false) => page.evaluate(({ names, partial, spec }) => {
        const columns = ["Plant", "Hour Date Time", "Average Pressure"].map((displayName, index) => ({
            displayName, queryName: `Telemetry.${displayName}`, index, roles: { values: true },
            type: index === 0 ? { text: true } : index === 1 ? { dateTime: true } : { numeric: true },
        }));
        const rows = names.flatMap((name, index) => [
            [name, new Date("2026-01-01T00:00:00Z"), index],
            [name, new Date("2026-01-01T01:00:00Z"), 18 + index],
        ]);
        const metadata = { columns, segment: partial ? {} : undefined,
            objects: { hyperpbiState: { specification: JSON.stringify(spec), configuration: window.hpWorkload.configuration } } };
        window.hpWorkload.hostUpdate({ type: 2, editMode: 0, operationKind: 0, dataViews: [{
            metadata, table: { columns, rows },
        }] });
        // Presentation-only update of the active query keeps the partial window.
        window.hpWorkload.hostUpdate({ type: 8, editMode: 0, dataViews: [{ metadata, table: { columns, rows } }] });
    }, { spec, names, partial });
    const chart = page.locator("[data-hp-id=packagedPressure] .hp-chart-canvas");
    await deliver(["North Intake", "West Booster", "East Plant", "South Reservoir"], true);
    await expect(page.getByText("Loaded rows only")).toBeVisible();
    await expect(chart.getByText("West Booster", { exact: true })).toBeVisible();
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(0);
    const instance = await chart.getAttribute("_echarts_instance_");

    await deliver(["North Intake", "New Intake"]);
    await expect(chart.getByText("New Intake", { exact: true })).toBeVisible();
    await expect(chart.getByText("West Booster", { exact: true })).toHaveCount(0);
    await expect(chart).toHaveAttribute("_echarts_instance_", instance!);
    await expect(page.getByText("Loaded rows only")).toHaveCount(0);
    expect(await page.evaluate(() => window.hpWorkload.builderCalls)).toBe(0);
});

test("packaged Auto sampling draws a shared point budget after the full query and preserves exact totals", async ({ page }) => {
    const configuration = JSON.stringify({ ...defaultConfig, renderer: { profilePerformance: true } });
    await mountVisual(page, 6, { configuration, hostLatency: 20 });
    await refresh(page, 50_000, JSON.stringify({
        version: "2.0",
        components: [
            { type: "metricGrid", id: "fullCount", metrics: [{ title: "Records", aggregation: "count" }] },
            {
                type: "advancedChart", id: "dense", title: "Work order trend", height: 300,
                seriesBy: { field: "orders_status", x: "orders_amount", y: "orders_northing", type: "line" },
                options: { xAxis: { type: "value" }, yAxis: { min: 0 } },
                interaction: { enabled: false },
            },
        ],
    }));
    await expect(page.locator('[data-hp-id="fullCount"] .hp-metric-value')).toHaveText("50,000");
    await expect(page.locator('[data-hp-id="dense"] .hp-chart-canvas[_echarts_instance_]')).toBeVisible();
    await page.locator("details.hp-performance summary").click();
    await page.getByRole("button", { name: "Refresh diagnostics" }).click();
    const diagnostics = page.locator(".hp-performance");
    await expect(diagnostics).toContainText(/Host continuation loading \d+\.\d ms/);
    const metric = diagnostics.getByText(/dense · 50,000 input points/);
    await expect(metric).toContainText(/minmax.*ms sampling.*ms rendering/);
    const rendered = Number((await metric.textContent())?.match(/([\d,]+) rendered points/)?.[1].replaceAll(",", ""));
    expect(rendered).toBeGreaterThan(0);
    expect(rendered).toBeLessThanOrEqual(3_500);
    expect(await page.evaluate(() => window.hpWorkload.requests)).toBe(1);
    expect(await page.evaluate(() => window.hpWorkload.builderCalls)).toBe(0);
});
