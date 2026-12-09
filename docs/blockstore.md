# Set up BlockStore in Power BI

The default **Automatic** transport uses Standard Mode when a visual has Values fields. A visual with the dedicated BlockStore role opts into BlockStore automatically. You can explicitly require **BlockStore Mode** or **Standard Mode** in Studio Runtime settings. Use one field well per visual.

## Pack a source query

1. Prepare the source in Power Query. Set explicit scalar types and sort the source by a stable key if logical row order or stable block IDs matter. Keep exact numbers beyond Power Query's numeric representation as text.
2. In HyperPBI Studio open **Advanced → Runtime settings → BlockStore Generator**. Enter the exact source query name. The defaults use 8,192 logical rows per block, uppercase hexadecimal, and at most 25,000 ASCII characters per cell. Base32 uses fewer characters and performs more work during M refresh. Enter one exact partition column name per line when the model needs native filters or security partitions.
3. In Power Query add a blank query called `fxHPBIPack`. Paste the function from Studio into its Advanced Editor. The standalone [fxHPBIPack.pq](https://github.com/austinwin/hyperpbi/blob/main/docs/blockstore/fxHPBIPack.pq) is the same function.
4. Add another blank query and paste the generated invocation into its Advanced Editor. Enable load on this transport table and refresh. The source query can have load disabled if the report uses it only for packing. The packer runs during refresh and uses an imported table.
5. In HyperPBI remove Values fields and bind the transport table's **HPBI BlockStore** column to the **BlockStore** field well as a plain grouping column. Keep **HPBI Partition** and the optional `Partition · …` columns in the semantic model for filters and relationships. If the host applies a saved window setting, set **Format → Power BI query window → Rows per query window** to **400**. Use a smaller setting on hosts that reject a large physical window. Favor ascending packet order when setting the transport sort.
6. HyperPBI reconstructs the logical columns. Open the Field Manifest and use the same specification, tools, calculations, and internal filtering features as a normal logical data source. Set **Show BlockStore diagnostics** in Runtime settings to monitor recovery.

This example packs a query named `Work Orders` with two native partition columns.

```powerquery
fxHPBIPack(#"Work Orders", "Work Orders", [
    BlockRows = 8192,
    Encoding = "HEX",
    Partitions = {"District", "SecurityGroup"},
    CellLimit = 25000
])
```

Use the original model table name as the function's second argument when field bindings need to match an existing dashboard. For example, `fxHPBIPack(#"Staged Work Orders", "Work Orders")` generates logical keys from `Work Orders`. Power BI measures are query results and must be materialized as typed source columns or recreated in the dashboard when needed.

## Filtering and row-level security

- HyperPBI filters, selection, cross-filtering between components, and calculations work on decoded logical data. Filters are evaluated in the visual after Power BI has already delivered the data.
- Native slicers and interactions can filter the transport table through relationships or directly on its partition columns. Every row in a partition carries the same `HPBI Partition` key, including its manifest. Relate a partition dimension to this key and filter the whole partition. A slicer on an unrelated original record column has no effect. Whole partitions can disappear from the host result by design. A selection that returns zero physical rows has no manifest to validate and appears as unverified.
- Original logical rows have no native Power BI selection identities. Outbound row selection, native row filters, and cross-highlighting are unavailable in BlockStore. Native interactions that filter whole partitions can still deliver a new query.
- Pack only rows that always share the same authorized audience into the same partition. Apply row-level security to the imported transport table through a tested relationship on the canonical `HPBI Partition` key or an equivalent whole-partition model rule. Validate the actual partition keys each role can read. The optional human-readable partition columns are convenient slicer labels. Use the uppercase canonical key for security relationships because the Power BI model can fold text case and normalize blanks.
- Ensure separate Power BI model permissions on any original source table that remains loaded. Compressed payloads are recoverable by anybody who can read the transport rows. Source-table RLS does not automatically flow to a separately imported transport table. HyperPBI filters and protocol checks cannot grant, revoke, or enforce the user's model permissions. Power BI RLS applies to viewers according to workspace roles and report access. [Microsoft Power BI RLS](https://learn.microsoft.com/en-us/fabric/security/service-admin-row-level-security)

Test the model with **View as** in Desktop, then test it with a Viewer account in the Service before sharing. Check positive and negative access to every partition scope, include similar-looking case and blank keys, and confirm that manifests and all chunks travel together. When replacing a native query during an outstanding fetch, HyperPBI discards the earlier callback before continuing. If the host retires that request without a callback, reopen the visual or report to start a fresh query.

## Numeric and temporal fidelity

- Whole numbers outside JavaScript's safe integer range and Fixed Decimal values are recovered as exact text. Float64 values use a round-trip string and become JavaScript numbers. ISO dates and timestamps remain lossless strings so offsets and seven fractional digits survive.
- Existing HyperPBI numeric expressions and charts use JavaScript numbers. Numeric conversion of exact text can round. Keep exact financial or identifier fields as text for display, equality, and export, or supply a separate safely representable analytics column. Calendar operations may resolve to millisecond precision. NaN and infinities are represented as JavaScript numbers and have the usual limitations in numeric calculations and JSON exports.
- Source errors, untyped or nested columns, oversized single rows, unsupported or damaged packets, and incomplete received partitions fail with errors. Correct the source types or reduce the block size or column set and refresh.

## Host constraints and validation

Microsoft documents 30,000 physical rows per query window, 1,048,576 rows per data view, and a 100 MB fetch limit in aggregation mode. Its guidance also describes `fetchMoreData` refusal at a byte limit. BlockStore uses incremental mode and cannot query arbitrary blocks or control how Power BI accounts for transfer memory. Microsoft documents a practical text limit of approximately 32,000 characters. The default packet length is 25,000, including its header. [Fetch more data](https://learn.microsoft.com/en-us/power-bi/developer/visuals/fetch-more-data) · [Power BI text type](https://learn.microsoft.com/en-us/power-bi/transform-model/desktop-data-types#text-type)

The standalone and packaged Chromium results are in the [benchmark report](blockstore-benchmark.md). Native Desktop and Service refresh, two-role RLS, query-window override behavior, and maximum practical capacity still need confirmation in those hosts.
