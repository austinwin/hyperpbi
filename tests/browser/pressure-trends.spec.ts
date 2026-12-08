import { expect, test } from "@playwright/test";
import type {} from "./pressure-trends-harness";

test("native scroll legend keeps selections and drops obsolete series after report filtering", async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 460 });
    await page.goto("/tests/browser/pressure-trends.html");
    const host = page.locator(".hp-chart-canvas");
    await expect(host).toHaveCount(1);
    const chart = () => page.evaluate(() => window.pressureTrends.option());
    await expect.poll(async () => (await chart()).legend[0].data.length).toBe(52);
    const initial = await chart();
    expect(initial.height).toBeGreaterThan(340);
    expect(initial.yAxis[0].min).toBe(0);
    expect(initial.series[0].showSymbol).toBe(false);
    expect(await page.evaluate(() => window.pressureTrends.datasetEvaluations())).toBe(0);
    await host.locator("svg text").filter({ hasText: /^Facility 01$/ }).click();
    await expect.poll(async () => (await chart()).legend[0].selected["Facility 01"]).toBe(false);
    await host.locator("svg text").filter({ hasText: /^Facility 01$/ }).click();
    await expect.poll(async () => (await chart()).legend[0].selected["Facility 01"]).toBe(true);
    await host.locator("svg text").filter({ hasText: /^Facility 01$/ }).click();
    await page.evaluate(() => window.pressureTrends.scroll(15));
    await expect.poll(async () => (await chart()).legend[0].scrollDataIndex).toBe(15);
    await page.setViewportSize({ width: 490, height: 520 });
    await expect.poll(async () => (await chart()).width).toBeLessThan(initial.width);
    expect((await chart()).id).toBe(initial.id);
    expect((await chart()).legend[0].selected["Facility 01"]).toBe(false);
    await page.evaluate(() => window.pressureTrends.setCategories(["Facility 01", "Facility 02", "New Intake"]));
    await expect.poll(async () => (await chart()).legend[0].data).toEqual(["Facility 01", "Facility 02", "New Intake"]);
    const filtered = await chart();
    expect(filtered.series.map(series => series.name)).toEqual(filtered.legend[0].data);
    expect(filtered.legend[0].selected).toEqual({ "Facility 01": false, "Facility 02": true, "New Intake": true });
    expect(filtered.id).toBe(initial.id);

    await page.evaluate(() => window.pressureTrends.showTip(2, 1));
    await expect(host.getByText(/New Intake: 3/)).toBeVisible();
    await expect(host.getByText(/Jan 1, 2026/)).toBeVisible();
    await expect(host.getByText(/Facility 02:/)).toHaveCount(0);
    await expect(host.getByText(/Facility 01:/)).toHaveCount(0);

    await page.evaluate(() => window.pressureTrends.setCategories([]));
    await expect(page.getByText("No data for this chart")).toBeVisible();
    await expect.poll(async () => (await chart()).series).toEqual([]);
    expect((await chart()).legend[0].data).toEqual([]);
    await page.evaluate(() => window.pressureTrends.setCategories(["Facility 01", "New Intake"]));
    await expect.poll(async () => (await chart()).legend[0].selected["Facility 01"]).toBe(false);
    expect((await chart()).id).toBe(initial.id);
    await page.setViewportSize({ width: 1320, height: 520 });
    await expect.poll(() => page.evaluate(() => window.pressureTrends.datasetEvaluations())).toBe(1);
});

test("vertical legend uses native single selection across host updates", async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 455 });
    await page.goto("/tests/browser/pressure-trends.html?mode=single");
    const chart = () => page.evaluate(() => window.pressureTrends.option());
    await expect.poll(async () => (await chart()).legend[0].orient).toBe("vertical");
    await page.locator(".hp-chart-canvas svg text").filter({ hasText: /^Facility 02$/ }).click();
    await expect.poll(async () => (await chart()).legend[0].selected["Facility 02"]).toBe(true);
    expect(Object.values((await chart()).legend[0].selected).filter(Boolean)).toHaveLength(1);
    await page.evaluate(() => window.pressureTrends.setCategories(["Facility 01", "New Intake"]));
    await expect.poll(async () => (await chart()).legend[0].selected).toEqual({ "Facility 01": true, "New Intake": false });
    await page.evaluate(() => window.pressureTrends.setCategories(["New Intake", "Facility 02"]));
    await expect.poll(async () => (await chart()).legend[0].selected).toEqual({ "New Intake": false, "Facility 02": true });
});

test("the complete SCADA example keeps the modes and resolutions on one row and evaluates only the visible chart", async ({ page }) => {
    await page.setViewportSize({ width: 1110, height: 620 });
    await page.goto("/tests/browser/pressure-trends.html?mode=sample");
    const tab = page.getByRole("tab", { name: "Facility Trend" });
    const hour = page.getByRole("button", { name: "1H", exact: true });
    await expect(hour).toBeVisible();
    const tabBox = (await tab.boundingBox())!;
    const buttonBox = (await hour.boundingBox())!;
    expect(buttonBox.x).toBeGreaterThan(tabBox.x + tabBox.width);
    expect(Math.abs(buttonBox.y - tabBox.y)).toBeLessThan(25);
    const chart = () => page.evaluate(() => window.pressureTrends.option());
    await expect(page.locator("[data-hp-id=system_1h] .hp-chart-canvas[_echarts_instance_]")).toBeVisible();
    await expect.poll(async () => (await chart()).series.map(item => item.name)).toEqual(["System average"]);
    expect(await page.evaluate(() => window.pressureTrends.datasetEvaluations())).toBe(1);
    await tab.click();
    await expect(page.locator("[data-hp-id=facility_1h] .hp-chart-canvas[_echarts_instance_]")).toBeVisible();
    await expect.poll(async () => (await chart()).series.length).toBe(6);
    expect(await page.evaluate(() => window.pressureTrends.datasetEvaluations())).toBe(1);

    for (const [label, format] of [["1D", "{MMM} {d}"], ["1W", "{MMM} {d}"], ["1M", "{MMM} {yyyy}"]]) {
        await page.getByRole("button", { name: label, exact: true }).click();
        await expect(page.locator(`[data-hp-id=facility_${label.toLowerCase()}] .hp-chart-canvas[_echarts_instance_]`)).toBeVisible();
        const option = await chart();
        expect(option.series).toHaveLength(6);
        expect(option.xAxis[0].axisLabel.formatter).toBe(format);
        expect(option.height).toBeGreaterThan(480);
    }
    expect(await page.evaluate(() => window.pressureTrends.datasetEvaluations())).toBe(4);
    await page.setViewportSize({ width: 340, height: 515 });
    await expect(hour).toBeVisible();
    await expect.poll(() => page.locator(".hyperpbi-root").evaluate(root => root.scrollWidth <= root.clientWidth)).toBe(true);
});

test("packed line data retains the native datetime tooltip and zero values", async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 460 });
    await page.goto("/tests/browser/pressure-trends.html?mode=packed");
    const host = page.locator(".hp-chart-canvas");
    await expect(host).toHaveCount(1);
    await expect.poll(() => page.evaluate(() => window.pressureTrends.option().series.reduce((total, series) =>
        total + (ArrayBuffer.isView(series.data) ? series.data.length / 2 : series.data.length), 0))).toBe(31_200);
    await page.evaluate(() => window.pressureTrends.showTip(0, 0));
    await expect(host.getByText(/Facility 01: 0/)).toBeVisible();
    await expect(host.getByText(/Jan 1, 2026/)).toBeVisible();
});

test("native slider range selects the exact source rows across uneven facility timelines", async ({ page }) => {
    await page.setViewportSize({ width: 650, height: 460 });
    await page.goto("/tests/browser/pressure-trends.html?mode=range");
    await expect(page.locator(".hp-chart-canvas")).toHaveCount(1);
    await page.evaluate(() => window.pressureTrends.setCategories(["North Intake", "West Booster"]));
    await expect.poll(() => page.evaluate(() => window.pressureTrends.option().series.length)).toBe(2);
    await page.evaluate(() => window.pressureTrends.zoom(0, 50));
    await expect.poll(() => page.evaluate(() => window.pressureTrends.picked.at(-1))).toEqual([0, 1, 2, 4, 6]);
});

test("adaptive sampling keeps KPIs, source selections and tooltip values while resampling zoom and resize", async ({ page }) => {
    await page.setViewportSize({ width: 940, height: 650 });
    await page.goto("/tests/browser/pressure-trends.html?mode=sampling");
    const count = page.locator('[data-hp-id="fullCount"] .hp-metric-value');
    await expect(count).toHaveText("31,200");
    const stats = () => page.evaluate(() => {
        const option = window.pressureTrends.option();
        return { id: option.id, width: option.width,
            count: option.series.reduce((total, series) => total + (ArrayBuffer.isView(series.data) ? series.data.length / 2 : series.data.length), 0),
            first: Array.from(option.series[0].data as Float64Array), zoom: option.dataZoom?.[0] };
    });
    await expect.poll(async () => (await stats()).count).toBeLessThanOrEqual(3_500);
    const initial = await stats();
    expect(initial.count).toBeGreaterThan(2_400);
    const peakTime = Date.UTC(2026, 0, 1) + 100 * 3_600_000;
    const position = await page.evaluate(x => window.pressureTrends.pointLocation(0, x, 900), peakTime);
    await page.mouse.click(position.x, position.y);
    await expect.poll(() => page.evaluate(() => window.pressureTrends.picked.at(-1))).toEqual([5_200]);
    await expect(page.getByText(/Facility 01: 900/)).toBeVisible();

    await page.evaluate(() => window.pressureTrends.zoom(40, 45));
    await expect.poll(async () => (await stats()).zoom?.start).toBe(40);
    const zoomed = await stats();
    expect(zoomed.id).toBe(initial.id);
    const start = Date.UTC(2026, 0, 1) + 240 * 3_600_000;
    const end = Date.UTC(2026, 0, 1) + 269 * 3_600_000;
    const inside = (data: number[]) => data.filter((value, index) => index % 2 === 0 && value >= start && value <= end).length;
    expect(inside(zoomed.first)).toBeGreaterThan(inside(initial.first));
    await page.evaluate(() => window.pressureTrends.zoom(0, 100));
    await expect.poll(async () => (await stats()).zoom?.start).toBe(0);
    await page.setViewportSize({ width: 420, height: 630 });
    await expect.poll(async () => (await stats()).count).toBeLessThan(1_900);
    expect((await stats()).id).toBe(initial.id);
    await expect(count).toHaveText("31,200");
    await page.locator("details.hp-performance summary").click();
    await page.getByRole("button", { name: "Refresh diagnostics" }).click();
    await expect(page.locator(".hp-performance")).toContainText(/31,200 input points.*rendered points.*reduction.*ms sampling.*ms rendering/);
});
