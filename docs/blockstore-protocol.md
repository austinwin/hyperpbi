# BlockStore protocol 1

Power Query reads a typed source and serializes blocks of rows into compact columnar JSON. It compresses each block once during refresh. Each complete logical block can span any number of physical transport rows within the protocol's byte guards.

## Physical table

`HPBI BlockStore` is the only required visual field. Each ASCII cell is an envelope with 15 pipe-delimited components in this order.

| Component | Meaning |
|---|---|
| Magic | `HPBIS` |
| ProtocolVersion | `1` |
| DatasetID | Uppercase hex of the UTF-8 logical table name (up to 512 bytes) |
| DatasetVersion | Fingerprint of schema, encoding, cell size, and ordered partition descriptor hashes |
| Partition | Uppercase hex of the UTF-8 JSON list of typed wire values in configured partition column order. The unpartitioned key is `5B5D` (`[]`). |
| BlockID | Ten-digit partition-local ordinal. Zero identifies the manifest. Data blocks start at 1. |
| ChunkIndex | Six-digit, zero-based position in the encoded block |
| ChunkCount | Six-digit number of chunks composing the block |
| RowCount | Logical rows in this block, repeated in every chunk. Zero for a manifest. |
| SchemaHash | Eight-byte uppercase hex fingerprint of the original schema JSON bytes |
| PayloadHash | Eight-byte uppercase hex fingerprint of the decompressed block or manifest |
| CompressedBytes | Length of the complete compressed block before text encoding |
| Codec | `DEFLATE-GZIP` |
| Encoding | `HEX` or unpadded RFC 4648 `BASE32`, both uppercase |
| Payload | Substring of the encoded block. Chunk boundaries may split encoded bytes. |

The standalone `HPBI Partition` column repeats the canonical key from the packet. The model can filter this column and keep every packet for an authorized partition together. The packer can also emit human-readable partition labels. Case, blanks, and Unicode in original data travel inside the payload.

## Logical blocks and manifests

A block contains one vector per schema field, in source order. `[0, values]` stores values directly. `[1, dictionary, indices]` stores a dictionary of distinct nullable text values followed by one zero-based dictionary index per row. Packing selects dictionary encoding for repetitive text. The row count is independent of chunk count. Separate records with identical values keep distinct positions and row keys.

A partition manifest is `[schemaJson, expectedBlocks, expectedRows, descriptorHash]`. `schemaJson` holds the original JSON text `[tableName, [[columnName, type], …], [partitionColumn, …]]`. Types are `text`, `boolean`, `int64`, `float64`, `fixed4`, `date`, `datetime`, `datetimezone`, `time`, `duration`, `binary`, and `null`. Nulls are JSON null, text and exact scalars are strings, and booleans are JSON booleans. Float64 includes round-trip, negative zero, NaN, and infinity representations. Fixed Decimal uses four decimal places, and binary is uppercase hex. Date and temporal text use invariant ISO-style fields, with the original time zone offset and seven fractional digits where applicable.

The descriptor hash covers an ASCII comma-joined sequence of `RowCount:PayloadHash` entries in ascending BlockID order. Every received partition needs its own complete manifest and all of its data blocks. The loader checks partition key values against each recovered record. Power BI chooses which whole partitions are visible. Protocol validation can detect a missing chunk, block, or manifest in an observed partition. An entirely missing partition is indistinguishable from one that the host filtered out.

## Integrity, caching, and limits

Protocol wire fingerprints use the GZip trailer layout defined by RFC 1952. The first four bytes are CRC-32 of the original bytes, little-endian, and the last four are the original length modulo 2³², little-endian. Power Query's native GZip writer supplies the trailer while using Deflate. The packer normalizes the GZip header for reproducible bytes. CRC and length checks detect transfer and refresh mistakes. The model is the trust boundary for authorization. [RFC 1952](https://www.rfc-editor.org/rfc/rfc1952)

The loader reassembles chunks by dataset, version, partition, and logical block index. It verifies declared lengths, padding, CRC, payload schema, partition contents, and manifest totals and descriptor fingerprints. It uses SHA-256 to compare repeated chunks and address decoded blocks within the same dataset, schema, version, and partition query. A query replacement, visual destroy, or failure clears the cache and stale results. Every cache reuse still requires the host to deliver the compressed bytes in the active authorized query. The LRU uses a 48 MiB estimated byte budget and 256 entries during that query, and releases its references at completion. Dashboard rows can still reference column vectors for wide results.

The packer subdivides logical blocks exceeding 32 MiB of JSON and fails refresh if even one source record exceeds that bound. Physical chunks include their header within the configured cell limit. The loader guards the compressed block and declared inflate size, streams decompression, and bounds pending out-of-order chunks. Violations leave the dataset incomplete. The logical dataset size depends on the shared runtime's available client memory.

The Power BI adapter uses `fetchMoreData(false)` with one outstanding request and validates only the active query. The dedicated mapping requests a 400-row physical window and retains the report-level native query-window setting. Standard Mode has its own mapping, data source, row identities, and loading policy. Both pass normalized logical data to the common HyperPBI runtime.
