# Changelog

## 1.11.0 — BlockStore High-Capacity Mode

- Add an opt-in BlockStore field well and a separate incremental ingestion path. Keep Standard Mode and its 30,000-row Values mapping.
- Generate the reusable Power Query packer in Studio. Encode typed columnar blocks with Deflate, split them into case-safe transport rows, and verify partition manifests before publishing analytics.
- Add partition-aware filtering, query-scoped decoded caching, stalled and corrupt transfer handling, and optional diagnostics.
- Ship Core and Maps as 1.11.0.0. [Setup](docs/blockstore.md) · [Protocol](docs/blockstore-protocol.md) · [Benchmark](docs/blockstore-benchmark.md)

## 1.10.0 — Adaptive high-density chart sampling

- Default new visuals to Full Dataset. Preserve explicit loading modes and row caps in saved reports.
- Add Auto, Min-Max, LTTB and Disabled to Runtime Settings → Performance, with a shared chart target and zoom resampling.
- Preserve original values, source identities, endpoints and gaps in dense line and area plots. Keep tables, filters, calculations, KPIs and exports on the underlying data.
- Report per-chart sampling, rendered point counts, reduction, renderer timings and host continuation time. Benchmark single and multiple series through one million points.
- Ship Core and Maps as 1.10.0.0. [Sampling documentation](docs/high-density-chart-sampling.md)

## 1.9.0 — Dynamic chart series and native legends

- Add `advancedChart.seriesBy` for slicer-aware line, area, bar and scatter series. Native legends retain selections across data changes and resize, with horizontal pagination and single or multiple selection.
- Configure field bindings, shared styles, category overrides and legend behavior in Visual Inspector. Add tab header controls and state-based visibility. Ship a complete SCADA pressure dashboard with four resolutions.
- Speed up Power BI row keys, defer dataset lineage and chart bindings, and reuse unchanged filtered views. Add chart option, render and resize timings.
- Add the native Power BI query-window setting and Studio presets for total row limits. Mark progressive raw trend charts as loaded rows only.
- Ship Core and Maps as 1.9.0.0. [Chart documentation](docs/advanced-authoring.md) · [Data loading](docs/powerbi-data-loading.md)

## 1.8.0 — On-demand Power BI data windows

- Default new reports to Adaptive and preserve Full Dataset for existing reports. Add On Demand with native table pagination.
- Configure loading mode, optional row limits, progressive rendering and the loading indicator in Studio. Show row counts, completeness and explicit continuation actions.
- Render eligible views as rows arrive, retain marked previous results during refresh and withhold partial totals. Track continuation wait separately from ingestion and rendering.
- Package Core and Maps as 1.8.0.0. [Power BI data loading](docs/powerbi-data-loading.md)

## 1.7.0 — Field synchronization and reliable Power BI ingestion

- Synchronize all delivered field metadata before row completion, map physical result positions explicitly, and preserve collision keys across binding changes.
- Remove the Values field-count ceiling; retain the host-supported 30,000-row window and consume every continuation.
- Isolate query generations, reject known duplicate/stale callbacks, support cumulative Append and overlapping Segment delivery, and yield between requests for Studio input.
- Classify host rejection, query unavailability, metadata mismatches, timeouts and HyperPBI ingestion failures with actionable diagnostics. Restart failed queries through the host; allow late timeout recovery without duplicate requests.
- Pause incomplete dashboard KPIs and row analytics while keeping metadata validation and Studio available. Invalidate stale field-validation results.
- Ship Core and Maps packages as 1.7.0.0; dashboard schema remains 2.0 and saved Runtime Configuration keeps its independent version.

## Power BI build 1.0.6.1 — Mixed dashboard performance

- Route scoped updates through shared row views and component boundaries for tables, charts, controls, text and static SVG.
- Resolve chart selection lineage when needed, reduce chart resize and option work, and break the render callback chain that retained successive datasets.
- Compare mixed dashboards up to 500 components and 100,000 rows, with separate packaged stress cases through 500,000 rows. [Benchmark and limits](docs/mixed-runtime-performance.md)

## 1.0.6 — Reactive dashboard runtime

- Update affected chart and metric leaves through scoped shared row views while keeping mounted instances. Coalesce segment progress and repeated host filter requests.
- Keep Studio open across native Edit and Data updates, retain drafts, and reuse unchanged preview definitions.
- Add Treemap `nodeClick`, explicit host-context datasets, inclusive calendar-date filters, and opt-in runtime diagnostics. [Architecture and benchmark](docs/runtime-architecture.md)

## 1.0.5 — Faster Power BI loading

- Request 30,000 rows per Power BI window and evaluate saved dashboards once the host finishes sending the query result. Preserve the active dashboard tab and filter state across a segmented refresh.
- Add **Show data loading progress** under **Runtime Configuration → Renderer**. Reports can hide transient progress while keeping incomplete-data warnings.
- Refresh the Power BI welcome and setup screens with package edition, version, and UTC build date.

## 1.0.4 — Large Power BI data views

- Load Power BI data incrementally, preserve every received row and its selection lineage, and display incomplete-data notices when the host stops a fetch.
- Reuse logical datasets and calculations, validate Studio drafts against field metadata, and virtualize data and detail previews.
- Release inactive tab resources, bound map and chart display allocations, and expose ingestion, calculation, dataset, and render diagnostics. [Benchmark and verification notes](docs/powerbi-large-data.md)

## Interactive 3D scenes

- Show data-bound water levels on selectable tanks and add signed pipe flow animation with pause and reduced-motion controls. The groundwater dashboard links its Clearwell gauge to a level KPI and trend and colors running pumps green and stopped pumps red.

- Keep the camera idle during selection and release drag state when the pointer is lifted. Add a Groundwater Supply & Distribution dashboard with local and remote wells, a treatment plant, and three residential service points.

- Add a locally bundled Three.js component and visual Scene editor to Core, Maps, and the Playground.
- Bind scene objects to dataset rows for status, tooltips, visibility, and linked selection. Import bounded, self-contained GLB and glTF files.
- Add the portable Pump Station Monitoring dashboard with scenario controls, synthetic readings, and linked equipment, KPIs, charts, and records.

## Dynamic Content

- Add event-driven dashboard regions and overlays. Map popups use the same request and fragment renderer.
- Bind endpoints to table and map clicks, chart selections, button clicks, and filter state. Keep charts mounted on same-URL refresh and scope overlay state to each dashboard root.
- Publish two editable dashboards that fetch station telemetry, work plans, and workload from MiniUp.

## 2026-11-07 — Remote HyperPBI Fragments

- Add validated fragment transport 1.0 using canonical schema 2.0 components, isolated data/state, scoped IDs/styles and restricted local actions.
- Add canonical none/default/custom/remote GIS popups, a Map Studio endpoint/binding/test-feature workflow, cancellation, bounded JSON, TTL caching, refresh and expansion that retains chart state.
- Unify MiniUp .app/.io host families across browser, remote sources, GIS and Maps WebAccess; preserve network-free Core and require CORS/runtime host permission.
- Add a three-sensor remote analytics demo, public CORS-enabled fixture API, editable gallery projects, website feature links, copyable responses and browser screenshots.
- Replace unused popup renderers with one shared Preact body; convert maintained fixtures and generated AI documentation to the canonical model.
- Add fast/PR/full verification levels, pure Node unit environments, incremental caches, controlled browser workers and separate PR/integration CI. Build website and each package profile once per full checkpoint.
- Publish one canonical Maps artifact and archive capability checks for both domain families. See [implementation and verification](docs/releases/2026-11-remote-fragments.md).

## 2026-11-06

- Add shared visual chart configuration for axes, independent combo series, automatic/fixed ranges, formatting, labels, gradients, annotations, thresholds, zoom and animation.
- Validate declarative ECharts options through an allowlisted, bounded policy. Preserve generated semantic data and field lineage; escape built-in tooltip text.
- Add searchable component creation from metadata, field-aware template binding, property search/reset and immediate Inspector preview.
- Extend compact Map Studio with fit-to-layer, source-aware styling suggestions, inline GeoJSON category generation and native WMS raster authoring. Fix omitted raster options overriding Leaflet defaults.
- Disable authored scripts/event handlers in trusted HTML/SVG while retaining static markup and CSS isolation, following the updated safety requirement.
- Retain the existing component registry, ECharts and Leaflet engines, schema 2.0, report interactions and explicit Core/Maps network profiles. No new component type or runtime AI service is added.
