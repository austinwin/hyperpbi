# BlockStore performance measurements

The standalone benchmark ran the production Standard and BlockStore ingestion adapters followed by a logical filter and sum in the common runtime. Each case used 10 source columns and 12 partitions on an Apple M1 Max with 64 GiB RAM, macOS Darwin 27.2, and Node 24.22.1. Work orders include IDs, status, asset, dates, priorities, costs, missing values, and multilingual descriptions. SCADA includes station and tag, timestamps, three sensor readings, quality, pump state, and alarm text.

Standard loaded 30,000 physical rows per window. BlockStore used 8,192 logical rows per block, 400 physical rows per window, Deflate with a GZip trailer, unpadded uppercase Base32, and a 25,000-character ceiling per cell. The fixture host waited 2 ms per continuation. Each case ran once in a fresh process. Measured client elapsed time includes ingestion, reconstruction, validation, and simulated continuation, excluding source creation and compression. The Standard payload column is a UTF-8 JSON estimate. BlockStore packet MiB counts the actual ASCII cells, including headers. Neither measures the proprietary Power BI transport or model footprint.

| Dataset | Logical rows | Standard load | BlockStore load | BlockStore physical rows | Standard JSON / BlockStore packets | Standard / BlockStore sampled heap | Standalone pack |
|---|---:|---:|---:|---:|---:|---:|---:|
| Work orders | 100,000 | 0.20 s | 0.23 s | 120 | 10.5 / 2.2 MiB | 99 / 89 MiB | 0.44 s |
| Work orders | 300,000 | 0.61 s | 0.60 s | 312 | 31.6 / 6.7 MiB | 247 / 178 MiB | 1.27 s |
| Work orders | 1,000,000 | 2.11 s | 1.87 s | 996 | 105.4 / 22.1 MiB | 757 / 410 MiB | 4.13 s |
| Work orders | 1,600,000 | 3.43 s | 3.08 s | 1,584 | 169.1 / 35.4 MiB | 1,249 / 650 MiB | 6.34 s |
| Work orders | 5,000,000 | 12.08 s | 8.38 s | 4,896 | 530.3 / 110.3 MiB | 3,869 / 2,201 MiB | 20.86 s |
| SCADA | 100,000 | 0.22 s | 0.26 s | 96 | 9.0 / 1.5 MiB | 89 / 62 MiB | 0.41 s |
| SCADA | 300,000 | 0.67 s | 0.70 s | 240 | 27.3 / 4.6 MiB | 236 / 172 MiB | 1.21 s |
| SCADA | 1,000,000 | 2.25 s | 2.26 s | 755 | 91.1 / 15.3 MiB | 793 / 378 MiB | 3.93 s |
| SCADA | 1,600,000 | 3.54 s | 2.94 s | 1,188 | 146.4 / 24.5 MiB | 1,197 / 687 MiB | 6.12 s |
| SCADA | 5,000,000 | 11.64 s | 10.60 s | 3,672 | 459.7 / 76.6 MiB | 3,788 / 1,746 MiB | 18.05 s |

At five million rows Deflate reduced columnar JSON by 5.16× for work orders and 8.56× for SCADA. Filtering to the first partition and summing took 58 ms in both BlockStore runs, versus 71 ms and 84 ms for Standard. The five-million-work-order payload still occupied 110.3 MiB of ASCII cells. Available browser memory, encoded byte size, data cardinality, and host refusal can limit the maximum, even with far fewer physical rows.

Run `npm run benchmark:blockstore` to reproduce all 20 cases. Pass row counts as arguments to run a smaller set. The [raw report](https://github.com/austinwin/hyperpbi/blob/main/docs/blockstore/results.json) includes gzip bytes, transfer characters, pack and filter measurements, window counts, sampled JS heap, and process peak RSS. The pack timings are from the Node fixture producer. Power Query refresh overhead is unmeasured.

## Validation scope

- The packaged Core PBIVIZ was tested in Chromium with 65,536 logical records and a filtered 16,384-record partition. The browser test covers incremental fetch, final-count publication, incomplete transfers, and Studio code generation.
- Microsoft’s Power Query M parser accepted the generated function and invocation. A Microsoft Power Query reference Deflate stream decoded correctly through the JavaScript pipeline when wrapped in the protocol's GZip framing. Node-produced GZip frames were used for the full round-trip and benchmark tests. [Microsoft Deflate reference fixture](https://learn.microsoft.com/en-us/powerquery-m/binary-decompress)
- Power BI Desktop, Power BI Service, native Power Query refresh, and model RLS execution remain unverified. The standalone Standard cases above the published data-view row limit are runtime measurements from the simulated host. These runs do not establish that a specific native host could transfer or render either five-million-record dataset.
