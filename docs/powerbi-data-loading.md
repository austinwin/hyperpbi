# Power BI data loading

The loading policies on this page apply to the **Values** field well in Standard Mode. [BlockStore High-Capacity Mode](blockstore.md) uses a dedicated field well and validates the received partitions before publishing logical records.

Open HyperPBI Studio and choose **Advanced → Runtime settings → Performance**. Studio applies loading changes to the active query. **Save & return** persists them with the report. The dashboard specification stays at version 2.0 and Runtime Configuration stays at version 1.0.

| Mode | Power BI continuation behavior |
| --- | --- |
| **Adaptive** | Receives the initial window and waits. **Load More** requests one window. **Load All** continues through the current query. |
| **On Demand** | Supports the same explicit actions. **Load next page** on a native paginated host table requests one window when the current page is the last available page. If active filters exclude the new rows, the table stays on its current page. |
| **Full Dataset** | Automatically requests successive windows until Power BI finishes, a configured row limit is reached, or the host stops delivering. This is the default for new reports and saved reports without a loading policy. Explicit saved modes still apply. |

**Maximum loaded rows** is optional. Choose 10,000, 30,000, 50,000 or 100,000 in Studio, enter a custom cap, or choose Unlimited. A cap can fall inside a Power BI window. HyperPBI publishes only the allowed prefix and can resume from the already delivered window after an increase. Lowering a cap hides the surplus immediately. Rows already normalized stay available for reuse until the query changes.

In the native Power BI **Format visual → Power BI query window** card, set **Rows per query window** between 15 and 30,000. The default is 30,000. A smaller window can be useful on wide models. Use 10,000 for a 10K initial query or keep the 30K default for larger queries. For 50K and 100K total caps, choose Full Dataset to continue automatically or use Load All when ready. The query window changes host retrieval. Presentation edits use the current query and its buffered rows. [Power BI data reduction customization](https://learn.microsoft.com/en-us/power-bi/developer/visuals/fetch-more-data#customized-data-reduction)

Complete means Power BI supplied the final window for the current visual query, including its report filters and query grain.

**Progressive rendering** defaults to on for Adaptive and On Demand and off for Full Dataset. Layout and navigation remain usable while a query loads. Eligible records and raw dynamic-series charts show a **Loaded rows only** label. Sorting, searching and exporting those records operate on the loaded rows. Data-bound aggregates, Power BI-backed logical transforms and components that need calculated fields wait for a complete query result. Independent datasets can render while Power BI is loading.

With progressive rendering off, the runtime can hold a prior complete result for a same-binding refresh and label it as updating or stale. Stale row selections are never sent to Power BI. For a fresh partial result, highlights follow stable row keys and can return when the matching rows arrive. Studio continues to expose field metadata and a row preview. A new binding replaces the prior view. **Show data loading indicator** controls the transient spinner. Limits, incomplete results and stale data always carry a status.

## Runtime Configuration fields

The GUI writes `dataLoading.mode` as `adaptive`, `onDemand`, or `fullDataset`. `dataLoading.maxLoadedRows` accepts a positive integer and is omitted for unlimited loading. `dataLoading.progressiveRendering` overrides the mode default. `renderer.showDataLoadProgress` retains its existing setting and appears in the Performance section.

## Host capacity and diagnostics

Both editions continue with `fetchMoreData(false)`. Power BI documents a total data-view row ceiling of 1,048,576 and a 100 MB budget for accumulated segments. Effective capacity depends on the model, query, host and available memory. The machine and query may reach a limit below the documented ceiling. [Microsoft fetch API](https://learn.microsoft.com/en-us/power-bi/developer/visuals/fetch-more-data)

Report/page/visual filters, slicers and cross-filtered Power BI data views can reduce rows before ingestion. HyperPBI also supports outbound model-column filters through `applyJsonFilter`. This API sets filter predicates. Query grouping and measure granularity are defined by the bound model fields, relationships and measures. To ingest pre-aggregated data, bind measures and dimensions at the intended grain or use a model aggregation table. Resolution controls in the SCADA example operate over the delivered data and leave the host query grain as configured. [Microsoft Visual Filters API](https://learn.microsoft.com/en-us/power-bi/developer/visuals/filter-api) · [Power BI data view mappings](https://learn.microsoft.com/en-us/power-bi/developer/visuals/dataview-mappings)

The runtime keeps one continuation in flight. Each replacement resets continuation intent, buffered rows and selection lineage. Late or duplicate callbacks with identifiable old bindings or conflicting overlap are ignored. The host API has no public continuation request ID. HyperPBI relies on host routing when a same-binding callback carries no distinguishing overlap. A timed-out request remains outstanding and a valid late delivery can still recover. Retry starts a replacement query.

Chart sampling is configured alongside loading in the Performance section and runs after ingestion and analytics. [Chart sampling settings and benchmarks](high-density-chart-sampling.md)

Enable **Profile dashboard performance** to see ingestion, calculations, logical datasets, filtering, chart option generation, ECharts updates, and resize timings. `continuationWait` measures elapsed wall time from the host call to the continuation callback, before visual ingestion begins. It includes host work and scheduling overhead. Power BI Performance Analyzer measures native DAX and query timings.
