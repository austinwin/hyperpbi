import { writeFile } from "node:fs/promises";
import { build } from "esbuild";
import { chromium } from "@playwright/test";

const output = process.argv[2] ?? ".tmp/chart-sampling-benchmarks.json";
const bundle = ".tmp/chart-sampling-benchmark.js";
await build({ entryPoints: ["tests/browser/chart-sampling-benchmark.ts"], bundle: true, format: "iife", globalName: "samplingBenchmark", outfile: bundle });
const browser = await chromium.launch({ args: ["--js-flags=--expose-gc"] });
try {
    const page = await browser.newPage();
    page.on("pageerror", error => console.error(error));
    await page.addScriptTag({ path: bundle });
    const run = (points, facilities, mode) => page.evaluate(({ points, facilities, mode }) => {
        globalThis.gc?.();
        return globalThis.samplingBenchmark.benchmarkChartSampling(points, facilities, mode);
    }, { points, facilities, mode });
    const results = [];
    for (const mode of ["full", "native", "minmax", "lttb"]) await run(10_000, 1, mode);
    for (const points of [10_000, 100_000, 300_000, 1_000_000]) {
        for (const facilities of [1, 52]) {
            for (const mode of ["full", "native", "minmax", "lttb"]) {
                const samples = [];
                for (let index = 0; index < 5; index++) samples.push(await run(points, facilities, mode));
                const timing = key => Number(samples.map(item => item[key]).sort((a, b) => a - b)[2].toFixed(2));
                const { rendered, keepsGap, keepsEndpoints } = samples[0];
                results.push({ points, facilities, mode, rendered, keepsGap, keepsEndpoints,
                    samplingMs: timing("samplingMs"), renderingMs: timing("renderingMs"), zoomMs: timing("zoomMs") });
                console.log(JSON.stringify(results.at(-1)));
            }
        }
    }
    await writeFile(output, JSON.stringify({ browser: browser.version(), results }, null, 2) + "\n");
} finally {
    await browser.close();
}
