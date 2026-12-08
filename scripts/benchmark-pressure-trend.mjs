import { build } from "esbuild";
import { chromium } from "@playwright/test";
import { writeFile } from "node:fs/promises";

const [mode = "dynamic", output, snapshot] = process.argv.slice(2);
if (!["static", "dynamic"].includes(mode)) throw new Error("Use static or dynamic benchmark mode.");
const globalName = "pressureTrendBenchmark";
const bundle = snapshot ?? ".tmp/pressure-benchmark-current.js";
if (!snapshot) await build({
    entryPoints: ["tests/browser/pressure-trend-benchmark.ts"], bundle: true, format: "iife", globalName, outfile: bundle,
});
const browser = await chromium.launch({ args: ["--js-flags=--expose-gc"] });
try {
    const page = await browser.newPage();
    page.on("pageerror", error => console.error(error));
    await page.addScriptTag({ path: bundle });
    const run = async rows => page.evaluate(({ globalName, rows, mode }) => {
        globalThis.gc?.();
        return globalThis[globalName].benchmarkPressureTrend(rows, mode === "dynamic");
    }, { globalName, rows, mode });
    await run(10_000);
    const results = {};
    for (const rows of [10_000, 30_000, 100_000, 300_000]) {
        const samples = [];
        for (let attempt = 0; attempt < 5; attempt++) samples.push(await run(rows));
        results[rows] = Object.fromEntries(Object.keys(samples[0]).map(key => {
            const sorted = samples.map(sample => sample[key]).sort((a, b) => a - b);
            return [key, Number(sorted[2].toFixed(2))];
        }));
        console.log(rows, results[rows]);
    }
    if (output) await writeFile(output, JSON.stringify({ mode, browser: browser.version(), results }, null, 2) + "\n");
} finally {
    await browser.close();
}
