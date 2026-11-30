# Power BI data loading

Open HyperPBI Studio and choose **Advanced → Runtime settings → Data Loading**. Studio applies loading changes to the active query. **Save & return** persists them with the report. The dashboard specification stays at version 2.0 and Runtime Configuration stays at version 1.0.

| Mode | Power BI continuation behavior |
| --- | --- |
| **Adaptive** | Receives the initial window and waits. **Load More** requests one window. **Load All** continues through the current query. New reports use this mode. |
| **On Demand** | Supports the same explicit actions. **Load next page** on a native paginated host table requests one window when the current page is the last available page. If active filters exclude the new rows, the table stays on its current page. |
| **Full Dataset** | Automatically requests successive windows until Power BI finishes, a configured row limit is reached, or the host stops delivering. Existing saved reports with no loading policy keep this mode. |

**Maximum loaded rows** is optional. Leave it blank for the full host-supported capacity. A limit can fall inside a Power BI window. HyperPBI publishes only the allowed prefix and can resume from the already delivered window after an increase. Lowering a limit hides the surplus immediately. Rows already normalized stay available for reuse until the query changes.

Complete means Power BI supplied the final window for the current visual query, including its report filters and query grain.

**Progressive rendering** defaults to on for Adaptive and On Demand and off for Full Dataset. Layout and navigation remain usable while a query loads. Eligible record views can show loaded rows with a scope label. Sorting, searching and exporting those records operate on the loaded rows. Data-bound aggregates, Power BI-backed logical transforms and components that need calculated fields wait for a complete query result. Independent datasets can render while Power BI is loading. Power BI-provided measure cells keep their original values and query grain. HyperPBI continues to honor author-defined aggregations on complete results, so use model measures at the intended grain for non-additive totals.

With progressive rendering off, the runtime can hold a prior complete result for a same-binding refresh and label it as updating or stale. Stale row selections are never sent to Power BI. For a fresh partial result, highlights follow stable row keys and can return when the matching rows arrive. Studio continues to expose field metadata and a row preview. A new binding replaces the prior view. **Show data loading indicator** controls the transient spinner. Limits, incomplete results and stale data always carry a status.

## Runtime Configuration fields

The GUI writes `dataLoading.mode` as `adaptive`, `onDemand`, or `fullDataset`. `dataLoading.maxLoadedRows` accepts a positive integer and is omitted for unlimited loading. `dataLoading.progressiveRendering` overrides the mode default. `renderer.showDataLoadProgress` retains its existing setting and now appears in the Data Loading section.

## Host capacity and diagnostics

Both editions request Power BI's 30,000-row window and continue with `fetchMoreData(false)`. Power BI documents a total data-view row ceiling of 1,048,576 and a 100 MB budget for accumulated segments. Effective capacity depends on the model, query, host and available memory. A rejected request supplies no reason. [Microsoft fetch API](https://learn.microsoft.com/en-us/power-bi/developer/visuals/fetch-more-data)

The runtime keeps one continuation in flight. Each replacement resets continuation intent, buffered rows and selection lineage. Late or duplicate callbacks with identifiable old bindings or conflicting overlap are ignored. The host API has no public continuation request ID. HyperPBI relies on host routing when a same-binding callback carries no distinguishing overlap. A timed-out request remains outstanding and a valid late delivery can still recover. Retry starts a replacement query.

Enable **Profile dashboard performance** to see ingestion, calculation, filtering and render timings. `continuationWait` measures elapsed wall time from the supported host call to the continuation callback, before visual ingestion begins. It includes host work and scheduling overhead. Power BI Performance Analyzer is the native source for DAX/query timings.
