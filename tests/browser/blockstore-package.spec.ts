import { readdir } from "node:fs/promises";
import { expect, test } from "@playwright/test";
import { readZipEntries } from "../../scripts/package-profile-utils.mjs";
import { fixtureBlock, packetize } from "../support/blockstore-fixture";
import type { BlockStoreSchema } from "../../src/blockstore/protocol";

test.use({ actionTimeout: 8_000 });
test.skip(process.env.HYPERPBI_TEST_PACKAGES !== "1", "Build the Core PBIVIZ before running the packaged host test.");

test("packaged BlockStore recovers large logical queries, handles partition changes, and generates M in Studio", async ({ page }) => {
    const archive = (await readdir("dist")).find(file => file.endsWith("-core.pbiviz"))!;
    const entries = await readZipEntries(`dist/${archive}`);
    const manifest = JSON.parse([...entries].find(([file]) => file.endsWith(".pbiviz.json"))![1].toString("utf8"));
    expect(manifest.capabilities.dataViewMappings[0].table.rows.dataReductionAlgorithm.window.count).toBe(30_000);
    expect(manifest.capabilities.dataViewMappings[1].table.rows.dataReductionAlgorithm.window.count).toBe(400);
    const schema: BlockStoreSchema = ["Orders", [["Region", "text"], ["Label", "text"]], ["Region"]];
    const makePartition = (region: string, blocks: number) => ({
        key: [region],
        blocks: Array.from({ length: blocks }, (_, i) => fixtureBlock([
            [1, [region], Array<number>(8192).fill(0)],
            [0, Array.from({ length: 8192 }, (_, j) => `Việt · WO-${i * 8192 + j}`)],
        ], 8192)),
    });
    const { packets } = packetize(schema, [makePartition("A", 6), makePartition("B", 2)], "BASE32", 25000);
    const partition = Buffer.from('["B"]').toString("hex").toUpperCase();
    const selected = packets.filter(packet => packet.split("|")[4] === partition);
    const configuration = JSON.stringify({ version: "1.0", blockStore: { diagnostics: true }, dataLoading: { mode: "onDemand", maxLoadedRows: 10 } });
    const specification = JSON.stringify({
        version: "2.0",
        calculations: { metrics: [{ key: "record_count", aggregation: "count" }] },
        toolbar: [{ id: "search", type: "searchBox", placeholder: "Filter work orders" }],
        components: [{ id: "count", type: "metricGrid", metrics: [{ title: "Records", metric: "record_count", format: "integer" }] }],
    });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await page.setViewportSize({ width: 1280, height: 840 });
    await page.setContent('<div id="visual" style="width:1260px;height:810px"></div>');
    await page.addStyleTag({ content: manifest.content.css });
    await page.evaluate(() => Object.assign(window, { powerbi: {} }));
    await page.addScriptTag({ content: manifest.content.js });
    await page.evaluate(({ guid, packets, selected, configuration, specification }) => {
        const browser = window as unknown as { powerbi: { visuals: { plugins: Record<string, {
            create(options: unknown): { update(options: unknown): void; destroy(): void };
        }> } }; hpBlockStore?: { requests: number; deliver(): void; partition(): void; edit(): void; corrupt(): void } };
        const dataColumns = [{ displayName: "HPBI BlockStore", queryName: "Transport.HPBI BlockStore",
            roles: { blockStore: true }, type: { text: true } }];
        const viewport = { width: 1260, height: 810 };
        const metadata = (more: boolean) => ({ columns: dataColumns, segment: more ? {} : undefined,
            objects: { hyperpbiState: { configuration, specification } } });
        const send = (cells: string[], more = false, operationKind = 0) => visual.update({
            type: 2, operationKind, editMode: 0, viewport,
            dataViews: [{ metadata: metadata(more), table: { columns: dataColumns, rows: cells.map(value => [value]) } }],
        });
        const state = {
            requests: 0,
            deliver: () => send(packets.slice(2), false, 2),
            partition: () => send(selected),
            edit: () => visual.update({ type: 8, editMode: 1, viewport, dataViews: [{ metadata: metadata(false) }] }),
            corrupt: () => send(selected.slice(0, -1)),
        };
        const visual = browser.powerbi.visuals.plugins[guid].create({
            element: document.querySelector("#visual"),
            host: {
                hostCapabilities: { allowInteractions: true },
                createSelectionManager: () => ({ clear: async () => [], select: async () => [] }),
                createSelectionIdBuilder: () => { throw new Error("BlockStore must not create host row identities"); },
                applyJsonFilter: () => { throw new Error("BlockStore must not send model row filters"); },
                persistProperties: () => {},
                fetchMoreData: (aggregate: boolean) => {
                    if (aggregate) throw new Error("BlockStore requested aggregate windows");
                    ++state.requests;
                    return true;
                },
            },
        });
        browser.hpBlockStore = state;
        send(packets.slice(0, 2), true);
    }, { guid: manifest.visual.guid, packets, selected, configuration, specification });
    const command = async (method: string) => page.evaluate(key => {
        const state = (window as unknown as { hpBlockStore: Record<string, () => void> }).hpBlockStore;
        state[key]();
    }, method);
    await expect.poll(() => page.evaluate(() => (window as unknown as { hpBlockStore: { requests: number } }).hpBlockStore.requests)).toBe(1);
    await expect(page.getByText("Loading data from Power BI")).toBeVisible();
    await expect(page.locator('[data-hp-id="count"].hp-component')).toHaveCount(0);
    await command("deliver");
    await expect(page.locator('[data-hp-id="count"].hp-component')).toContainText("65,536");
    await expect(page.locator(".hp-blockstore-diagnostics summary")).toBeVisible();
    await command("partition");
    await expect(page.locator('[data-hp-id="count"].hp-component')).toContainText("16,384");
    await command("corrupt");
    await expect(page.getByRole("alert")).toContainText("BLOCKSTORE_INVALID");
    await expect(page.locator('[data-hp-id="count"].hp-component')).toHaveCount(0);
    await command("partition");
    await expect(page.locator('[data-hp-id="count"].hp-component')).toContainText("16,384");
    await command("edit");
    await page.getByRole("button", { name: /^Advanced(?: controls)?$/ }).click();
    await page.getByRole("button", { name: "Advanced", exact: true }).click();
    await page.getByRole("menuitem", { name: /Runtime settings/ }).click();
    await page.getByText("BlockStore Generator", { exact: true }).click();
    await page.getByLabel("Source Power Query name").fill("Work Orders");
    await page.getByLabel("Partition columns (one exact name per line)").fill("Region");
    await page.getByLabel("Text encoding").selectOption("BASE32");
    await page.getByRole("button", { name: "Generate Power Query" }).click();
    await expect(page.getByLabel("Transport table query")).toHaveValue(/fxHPBIPack\(#"Work Orders".+Encoding = "BASE32", Partitions = \{"Region"\}/);
    await expect(page.getByLabel("Reusable fxHPBIPack function")).toHaveValue(/Compression\.GZip/);
    expect(errors).toEqual([]);
});
