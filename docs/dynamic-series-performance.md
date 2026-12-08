# Dynamic-series performance

The pressure-trend benchmark runs the Power BI table ingestion and dashboard data pipeline in headless Chromium 149.0.7827.55 on an Apple M1 Max. Each case contains 52 facilities, hourly timestamps and one numeric pressure reading per row. The simulated host delivers 30,000-row incremental windows and the benchmark asserts that ECharts receives every input point. The results use the median of five runs per size after one warm-up.

The baseline uses the 1.8.0 source at `83b92aabf2c50c01f79f785999874e40ee5455e5`. It uses the legacy advanced chart adapter with one static series per facility, a raised display cap and a shared ECharts source. The harness attaches native ECharts filter transforms for the benchmark because the legacy JSON option allowlist excludes the predicate keys. The dynamic case uses ordinary HyperPBI `seriesBy` over the same data.

The ingestion measurement includes metadata reconciliation, normalization, row keys and publication. Dataset stages measure a filter with a derived expression, its cache hit and a separate grouped mean. A separate check requests 100 source selection IDs using the simulated host builder. Field alias and specification preparation stayed below 0.5 ms, and the dataset cache hit and selection probes stayed at or below 0.1 ms. The segment callback is immediate in this benchmark. The packaged browser suite separately exercises delayed delivery, rejected requests and partial-result continuation.

Median milliseconds from 1.8.0 to 1.9.0.

| Rows | Ingestion | Filter and expression | Grouped mean | Chart options | ECharts update | Resize |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 20.9 → 15.3 | 5.8 → 4.6 | 4.3 → 3.6 | 50.6 → 1.7 | 37.0 → 19.1 | 8.9 → 8.8 |
| 30,000 | 57.1 → 36.6 | 17.0 → 11.4 | 11.1 → 10.6 | 166.4 → 5.6 | 68.1 → 19.0 | 10.0 → 10.9 |
| 100,000 | 195.5 → 121.0 | 33.7 → 30.6 | 35.1 → 21.1 | 610.9 → 10.3 | 175.9 → 29.1 | 12.9 → 13.1 |
| 300,000 | 610.7 → 387.5 | 73.7 → 47.3 | 92.1 → 93.2 | 2023.9 → 28.9 | 501.4 → 48.5 | 25.6 → 20.5 |

A separate packing experiment at 300,000 rows measured **129.7 ms** for ECharts setup with ordinary tuples and **47.3 ms** with a `Float64Array`, plus **6.9 ms** for conversion. The shipping adapter packs continuous axes at 30,000 input rows. It uses ECharts' missing-value sentinel for packed gaps and keeps ordinary tuples for smaller or categorical plots. Normalized dashboard rows retain the existing row interface and source-identity semantics. The wider Power BI table ingestion already uses row views backed by host cells, so this change confines the packed representation to ECharts.

Filtering, resizing and switching tabs are covered by the separate SCADA browser checks. Those checks verify that the chart instance survives report updates and resize, that hidden views skip dataset work, and that the native legend and datetime tooltip stay usable. Timings represent visual-side JavaScript in Chromium. Native Power BI DAX, Windows Desktop/WebView2, and remote source latency require host measurements.

## Reproduce

Use a clean build with Chromium installed. Build a browser bundle from the baseline source and the current benchmark fixture, then run the same driver against both revisions.

```sh
mkdir -p .tmp/pressure-baseline/tests/browser
git archive 83b92aa src | tar -x -C .tmp/pressure-baseline
cp tests/browser/pressure-trend-benchmark.ts .tmp/pressure-baseline/tests/browser/
ln -s "$PWD/node_modules" .tmp/pressure-baseline/node_modules
npx esbuild .tmp/pressure-baseline/tests/browser/pressure-trend-benchmark.ts \
  --bundle --format=iife --global-name=pressureTrendBenchmark --outfile=.tmp/pressure-baseline.js
node scripts/benchmark-pressure-trend.mjs static .tmp/pressure-before.json .tmp/pressure-baseline.js
node scripts/benchmark-pressure-trend.mjs dynamic .tmp/pressure-after.json
```
