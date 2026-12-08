# High-density chart sampling

In Studio, open **Advanced → Runtime settings → Performance**. Save the report to persist changes. New visuals load the full query by default with **Auto** chart sampling and a target of **3,500 points per chart**. Saved loading modes and explicit row caps still apply.

| Setting | Behavior |
| --- | --- |
| Loading mode | Full Dataset continues until the host completes or the cap is reached. Adaptive starts with the first window. On Demand also continues when a paginated record view requests a new page. |
| Maximum loaded rows | Optional total cap. Limits produce a visible incomplete-data status. The native Format visual pane independently controls Power BI's window size. |
| Chart sampling algorithm | Auto applies Min-Max when a line or area chart exceeds its point budget. Min-Max retains bucket extremes. LTTB selects points using largest-triangle-three-buckets geometry and retains each continuous segment's original endpoints and extrema. Disabled sends the original series to ECharts. |
| Target rendered points | Shared across the eligible series in a chart, with approximately the configured target at 900 CSS pixels and proportionally fewer points at smaller widths. Each series receives its own allocation. Required gaps, endpoints, extrema and selected points can exceed the target. |
| Resample on zoom | Uses the exact original points in the visible time range to spend more of the budget on that range. A small overview keeps the original domain and the zoom slider context. Resize still adjusts the budget when zoom resampling is off. |

```json
{
  "version": "1.0",
  "dataLoading": { "mode": "fullDataset" },
  "chartSampling": {
    "algorithm": "auto",
    "targetPoints": 3500,
    "resampleOnZoom": true
  },
  "renderer": { "profilePerformance": true }
}
```

Sampling uses the adapter's rendered point data for `lineChart`, `areaChart`, and dynamic `advancedChart.seriesBy` line and area charts on supported Cartesian axes. It retains each point's original coordinates and row binding. Tooltip values describe the original points shown at the indicated timestamp. Zoom range interactions continue to use the full series lineage. Stacked charts, brush-enabled charts, Y-axis or non-Cartesian zoom controls, static advanced charts, and series with an authored ECharts sampling option retain their existing rendering behavior. Bar and scatter charts also retain their existing behavior.

The visual applies sampling after filters, datasets, expressions and aggregations are resolved. Tables, KPIs, exports and report filters use the full data delivered by Power BI. The point setting changes the graphics budget. It has no effect on Power BI query requests.

Enable **Profile dashboard performance** to see input and rendered point counts, reduction, sampling time, cache status and ECharts rendering time for eligible charts. **Host continuation loading** measures elapsed time awaiting follow-up host callbacks for the current query. The first DAX query and model capacity require native Power BI measurements.

## Native ECharts evaluation

ECharts 6.1 provides native `minmax` and `lttb` line sampling. It chooses downsampling independently per series from the pixel extent and device pixel ratio. The native benchmark used Min-Max on the same packed data as the managed benchmark. At one million points across 52 series, it rendered **71,448** points and omitted the fixture's missing-data gap and an endpoint in the first series. The managed renderer shares a budget across series, selects original indices and keeps a marker for each gap. The existing ECharts native setting remains available through authored chart options. [Apache ECharts line options](https://apache.googlesource.com/echarts-doc/+/refs/heads/master/en/option/series/line.md)

Power BI continues with incremental `fetchMoreData(false)`. The native format pane configures rows per table window through `dataReductionCustomization`. The API exposes window size and continuation, while the bound semantic model fields and measures set the query grain. Native Desktop capacity depends on the model, host and memory. [Power BI data loading](powerbi-data-loading.md) · [Microsoft fetch and reduction customization](https://learn.microsoft.com/en-us/power-bi/developer/visuals/fetch-more-data#customized-data-reduction)

## Benchmark

Headless Chromium 149.0.7827.55 on Apple M1 Max, at 900 × 400 CSS pixels and device pixel ratio 1. Each case uses real ECharts canvas rendering with packed timestamps and pressure readings. The figures are the medians of five runs after warm-up. The 1.9.0 baseline submits every point to the same engine. Allocation and sampling time are reported separately from the ECharts update.

| Points | Series | Full ECharts update (ms) | Min-Max sampling + ECharts (ms) | Min-Max rendered | LTTB sampling + ECharts (ms) | LTTB rendered | Zoom full → Min-Max (ms) |
| ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 10,000 | 1 | 8.4 | 1.0 + 5.4 | 3,497 | 1.7 + 5.5 | 3,498 | 2.6 → 3.2 |
| 10,000 | 52 | 14.9 | 0.8 + 12.3 | 3,380 | 0.8 + 12.2 | 3,396 | 7.1 → 8.9 |
| 100,000 | 1 | 23.5 | 1.2 + 5.3 | 3,497 | 0.9 + 5.3 | 3,498 | 4.3 → 4.3 |
| 100,000 | 52 | 32.5 | 0.8 + 12.2 | 3,380 | 0.9 + 12.2 | 3,396 | 8.4 → 9.7 |
| 300,000 | 1 | 46.8 | 1.4 + 5.2 | 3,497 | 1.7 + 5.2 | 3,499 | 9.7 → 4.9 |
| 300,000 | 52 | 55.9 | 1.4 + 12.0 | 3,380 | 1.7 + 12.0 | 3,448 | 13.0 → 10.5 |
| 1,000,000 | 1 | 133.4 | 3.7 + 5.2 | 3,497 | 4.6 + 5.5 | 3,498 | 29.5 → 7.2 |
| 1,000,000 | 52 | 136.4 | 3.6 + 12.0 | 3,380 | 4.6 + 12.0 | 3,448 | 30.3 → 12.1 |

Zoom includes applying a new range and, for managed sampling, allocating and drawing the additional detail. Small charts can spend more time resampling a zoom than the full renderer spends moving its existing viewport. The million-point test creates chart-ready data in Chromium. It does not measure native Power BI retrieval time or guarantee one million Power BI model rows can reach a given visual.

Run the benchmark with Chromium installed.

```sh
node scripts/benchmark-chart-sampling.mjs .tmp/chart-sampling-benchmarks.json
```
