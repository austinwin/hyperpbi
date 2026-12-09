import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { arch, cpus, platform, release, totalmem } from "node:os";
import { build } from "esbuild";

const root = ".verification/blockstore";
const entry = `${root}/benchmark.mjs`;
mkdirSync(root, { recursive: true });
await build({ entryPoints: ["scripts/benchmark-blockstore.ts"], bundle: true, platform: "node", format: "esm", outfile: entry });
const sizes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [100000, 300000, 1000000, 1600000, 5000000];
const results = [];
for (const dataset of ["orders", "scada"]) {
    for (const rows of sizes) {
        for (const mode of ["standard", "blockStore"]) {
            const output = `${root}/${dataset}-${rows}-${mode}.json`;
            const run = spawnSync(process.execPath, ["--max-old-space-size=8192", entry, dataset, String(rows), mode, output], { stdio: "inherit" });
            if (run.error || run.status !== 0) throw new Error(`Benchmark process failed: ${dataset}/${rows}/${mode} (${run.error ?? run.signal ?? run.status}).`);
            results.push(JSON.parse(readFileSync(output, "utf8")));
        }
    }
}
writeFileSync(`${root}/results.json`, JSON.stringify({
    host: { platform: platform(), release: release(), arch: arch(), cpu: cpus()[0].model, memoryBytes: totalmem(), node: process.version },
    results,
}, null, 2) + "\n");
