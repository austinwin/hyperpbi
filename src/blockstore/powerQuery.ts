import { BLOCKSTORE_DEFAULT_CELL, BLOCKSTORE_DEFAULT_ROWS, BLOCKSTORE_MAX_CELL, BLOCKSTORE_MAX_JSON, type BlockStoreEncoding } from "./protocol";

export const fxHPBIPack = `// HyperPBI BlockStore protocol 1
(source as table, datasetID as text, optional options as nullable record) as table =>
let
    Options = if options = null then [] else options,
    PositiveInteger = (name as text, fallback as number, minimum as number, maximum as number) as number =>
        let value = Record.FieldOrDefault(Options, name, fallback)
        in if not Value.Is(value, type number) or value < minimum or value > maximum or Number.RoundDown(value) <> value
           then error "BlockStore: invalid " & name else value,
    BlockRows = PositiveInteger("BlockRows", ${BLOCKSTORE_DEFAULT_ROWS}, 1, 1048576),
    CellLimit = PositiveInteger("CellLimit", ${BLOCKSTORE_DEFAULT_CELL}, 4096, ${BLOCKSTORE_MAX_CELL}),
    MaxJSON = ${BLOCKSTORE_MAX_JSON},
    Encoding = let value = Text.Upper(Record.FieldOrDefault(Options, "Encoding", "HEX"), "en-US")
        in if List.Contains({"HEX", "BASE32"}, value) then value else error "BlockStore: choose HEX or BASE32.",
    Hex = (value as binary) as text => Text.Upper(Binary.ToText(value, BinaryEncoding.Hex), "en-US"),
    DatasetKey = let key = Hex(Text.ToBinary(datasetID, TextEncoding.Utf8))
        in if Text.Length(key) = 0 or Text.Length(key) > 1024 then error "BlockStore: dataset ID must use 1–512 UTF-8 bytes." else key,
    Alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567",
    Base32 = (value as binary) as text => Text.Combine(List.Transform(
        List.Split(Binary.ToList(value), 5), (group as list) =>
            let a = group{0}, b = group{1}?, c = group{2}?, d = group{3}?, e = group{4}?,
                n = List.Count(group),
                chars = {
                    Number.IntegerDivide(a, 8),
                    Number.Mod(a, 8) * 4 + Number.IntegerDivide(b ?? 0, 64),
                    Number.Mod(b ?? 0, 64) / 2,
                    Number.Mod(b ?? 0, 2) * 16 + Number.IntegerDivide(c ?? 0, 16),
                    Number.Mod(c ?? 0, 16) * 2 + Number.IntegerDivide(d ?? 0, 128),
                    Number.Mod(d ?? 0, 128) / 4,
                    Number.Mod(d ?? 0, 4) * 8 + Number.IntegerDivide(e ?? 0, 32),
                    Number.Mod(e ?? 0, 32)
                }
            in Text.Combine(List.Transform(List.FirstN(chars, Number.RoundUp(n * 8 / 5)),
                each Text.At(Alphabet, Number.RoundDown(_))))
        )),
    IntegerText = (value as number) as text => Number.ToText(value, "G", "en-US"),
    Gzip = (value as binary) as binary =>
        let zipped = Binary.Buffer(Binary.Compress(value, Compression.GZip)),
            header = Binary.ToList(Binary.Range(zipped, 0, 4))
        in if header <> {31, 139, 8, 0} then error "BlockStore: unexpected Power Query GZip header."
           else Binary.Buffer(Binary.Combine({#binary({31, 139, 8, 0, 0, 0, 0, 0, 0, 255}), Binary.Range(zipped, 10)})),
    Trailer = (zipped as binary) as text => Hex(Binary.Range(zipped, Binary.Length(zipped) - 8, 8)),
    Hash = (value as binary) as text => Trailer(Binary.Compress(value, Compression.GZip)),
    Source = Table.StopFolding(source),
    Names = List.Buffer(Table.ColumnNames(Source)),
    PartitionColumns = let names = Record.FieldOrDefault(Options, "Partitions", {})
        in if not Value.Is(names, type list) or List.Count(names) <> List.Count(List.Distinct(names)) or not List.ContainsAll(Names, names)
           then error "BlockStore: partition names must be unique source column names." else List.Buffer(names),
    SchemaMetadata = Table.Sort(Type.TableSchema(Value.Type(Source)), {{"Position", Order.Ascending}}),
    WireType = (col as record) as text =>
        let name = Text.Lower(col[TypeName], "en-US"), kind = Text.Lower(col[Kind], "en-US")
        in if kind = "number" then
            if List.Contains({"int64.type", "int32.type", "int16.type", "int8.type", "byte.type", "int64", "int32", "int16", "int8", "byte"}, name) then "int64"
            else if List.Contains({"currency.type", "currency"}, name) then "fixed4" else "float64"
        else if kind = "logical" then "boolean"
        else if List.Contains({"text", "date", "datetime", "datetimezone", "time", "duration", "binary", "null"}, kind) then kind
        else error "BlockStore: assign a supported scalar type to column " & col[Name] & ".",
    FieldTypes = List.Buffer(List.Transform(Table.ToRecords(SchemaMetadata), each WireType(_))),
    Fields = if List.IsEmpty(Names) or List.Count(Names) <> List.Count(FieldTypes)
        then error "BlockStore: source requires explicitly typed columns."
        else List.Zip({Names, FieldTypes}),
    Schema = Json.FromValue({datasetID, Fields, PartitionColumns}),
    SchemaHash = Hash(Schema),
    WireValue = (value as any, kind as text) as any =>
        if value = null then null
        else if kind = "text" or kind = "boolean" then value
        else if kind = "int64" then IntegerText(value)
        else if kind = "fixed4" then Number.ToText(value, "F4", "en-US")
        else if kind = "float64" then
            if Number.IsNaN(value) then "NaN" else if value = #infinity then "Infinity" else if value = -#infinity then "-Infinity"
            else if value = 0 and (1 / value) = -#infinity then "-0" else Number.ToText(value, "G17", "en-US")
        else if kind = "date" then Date.ToText(value, [Format = "yyyy-MM-dd", Culture = "en-US"])
        else if kind = "datetime" then DateTime.ToText(value, [Format = "yyyy-MM-dd'T'HH:mm:ss.fffffff", Culture = "en-US"])
        else if kind = "datetimezone" then DateTimeZone.ToText(value, [Format = "yyyy-MM-dd'T'HH:mm:ss.fffffffzzz", Culture = "en-US"])
        else if kind = "time" then Time.ToText(value, [Format = "HH:mm:ss.fffffff", Culture = "en-US"])
        else if kind = "duration" then Duration.ToText(value)
        else if kind = "binary" then Hex(value)
        else error "BlockStore: a null-only column contains a value.",
    PartitionTypes = List.Buffer(List.Transform(PartitionColumns, each FieldTypes{List.PositionOf(Names, _)})),
    PartitionValues = (row as record) as list => List.Transform(
        List.Positions(PartitionColumns), each WireValue(Record.Field(row, PartitionColumns{_}), PartitionTypes{_})),
    PartitionKey = (row as record) as text =>
        let key = Hex(Json.FromValue(PartitionValues(row)))
        in if Text.Length(key) > 2048 then error "BlockStore: partition key exceeds 1024 UTF-8 bytes. Use short security keys." else key,
    GroupKey = Text.Repeat("_", List.Max(List.Transform(Names, each Text.Length(_)), 0) + 1),
    EmptyPartition = List.Repeat({null}, List.Count(PartitionColumns)),
    Groups = if List.IsEmpty(PartitionColumns) or Table.IsEmpty(Source) then {{Hex(Json.FromValue(EmptyPartition)), Source, EmptyPartition}}
        else let tagged = Table.AddColumn(Source, GroupKey, PartitionKey, type text),
                 grouped = Table.Group(tagged, {GroupKey}, {{"Rows", each Table.RemoveColumns(_, {GroupKey}), Value.Type(Source)}})
             in List.Transform(Table.ToRows(Table.Sort(grouped, {{GroupKey, Order.Ascending}})),
                 each {_{0}, _{1}, PartitionValues(_{1}{0})}),
    Column = (values as list, kind as text) as list =>
        let wire = List.Buffer(List.Transform(values, each WireValue(_, kind))),
            count = List.Count(wire),
            sample = List.FirstN(wire, 128),
            dictionary = if kind = "text" and count >= 32 and List.Count(List.Distinct(sample)) * 2 <= List.Count(sample)
                         then List.Buffer(List.Distinct(wire)) else {},
            // Use a record lookup so high repetition doesn't require per-row dictionary scans.
            encoded = if List.IsEmpty(dictionary) or List.Count(dictionary) * 4 > count then {0, wire}
                      else let key = (v as nullable text) as text => if v = null then "!" else "=" & v,
                               lookup = Record.FromList(List.Positions(dictionary), List.Transform(dictionary, key))
                           in {1, dictionary, List.Transform(wire, each Record.Field(lookup, key(_)))}
        in encoded,
    Compress = (json as binary, rowCount as number) as list =>
        let zipped = Gzip(json)
        in List.Buffer({rowCount, Trailer(zipped), zipped}),
    Pack = (block as table) as list =>
        let rowCount = Table.RowCount(block),
            columns = Table.ToColumns(block),
            json = Binary.Buffer(Json.FromValue(List.Transform(List.Positions(Fields), each Column(columns{_}, FieldTypes{_}))))
        in if rowCount = 0 then {}
           else if Binary.Length(json) <= MaxJSON then {Compress(json, rowCount)}
           else if rowCount = 1 then error "BlockStore: a source row exceeds the 32 MiB serialization guard."
           else List.Combine(List.Transform(Table.Split(block, Number.RoundUp(rowCount / 2)), each @Pack(_))),
    Describe = (blocks as list) as text => Text.Combine(List.Transform(blocks, each IntegerText(_{0}) & ":" & _{1}), ","),
    PackPartition = (group as list) as list =>
        let blocks = List.Buffer(List.Combine(List.Transform(Table.Split(group{1}, BlockRows), Pack))),
            count = List.Count(blocks),
            total = if count = 0 then 0 else List.Sum(List.Transform(blocks, each _{0})),
            digest = Hash(Text.ToBinary(Describe(blocks), TextEncoding.Utf8)),
            manifest = Json.FromValue({Text.FromBinary(Schema, TextEncoding.Utf8), count, total, digest}),
            checked = if Binary.Length(manifest) > MaxJSON then error "BlockStore: schema exceeds the 32 MiB serialization guard."
                      else Compress(manifest, 0)
        in List.Buffer({group{0}, group{2}, List.Buffer({checked} & blocks), digest}),
    Partitions = List.Buffer(List.Transform(Groups, PackPartition)),
    Version = Hash(Json.FromValue({SchemaHash, Encoding, CellLimit, List.Transform(Partitions, each {_{0}, _{3}})})),
    Packets = (partition as list, block as list, id as number) as list =>
        let bytes = block{2},
            encoded = if Encoding = "BASE32" then Base32(bytes) else Hex(bytes),
            Pad = (value as number, width as number) as text => Text.PadStart(IntegerText(value), width, "0"),
            Prefix = (index as number, count as number) as text => Text.Combine({
                "HPBIS", "1", DatasetKey, Version, partition{0}, Pad(id, 10), Pad(index, 6), Pad(count, 6),
                IntegerText(block{0}), SchemaHash, block{1}, IntegerText(Binary.Length(bytes)), "DEFLATE-GZIP", Encoding, ""
            }, "|"),
            width = CellLimit - Text.Length(Prefix(0, 0)),
            parts = if width < 1024 then error "BlockStore: increase the cell limit or shorten dataset and partition identifiers."
                    else Splitter.SplitTextByRepeatedLengths(width)(encoded),
            count = List.Count(parts),
            labels = List.Transform(partition{1}, each if _ = null then null else Text.From(_, "en-US"))
        in List.Transform(List.Positions(parts), each {Prefix(_, count) & parts{_}, partition{0}} & labels),
    Rows = List.Combine(List.Transform(Partitions, (partition) =>
        List.Combine(List.Transform(List.Positions(partition{2}), each Packets(partition, partition{2}{_}, _))))),
    OutputNames = {"HPBI BlockStore", "HPBI Partition"} & List.Transform(PartitionColumns, each "Partition · " & _),
    Result = Table.TransformColumnTypes(Table.FromRows(Rows, OutputNames), List.Transform(OutputNames, each {_, type text}), "en-US")
in
    Result`;

export interface BlockStoreGeneratorOptions {
    source: string;
    blockRows: number;
    encoding: BlockStoreEncoding;
    partitions: string[];
    cellLimit: number;
}

export const defaultBlockStoreOptions: BlockStoreGeneratorOptions = {
    source: "", blockRows: BLOCKSTORE_DEFAULT_ROWS, encoding: "HEX", partitions: [], cellLimit: BLOCKSTORE_DEFAULT_CELL,
};

function mString(text: string): string {
    const escaped = text.replace(/#\(|"|[\u0000-\u001F\u007F]/g, match => {
        if (match === '"') return '""';
        if (match === "#(") return "#(#)(";
        return `#(${match.charCodeAt(0).toString(16).padStart(4, "0")})`;
    });
    return `"${escaped}"`;
}

export function generateBlockStoreQuery({ source, blockRows, encoding, partitions, cellLimit }: BlockStoreGeneratorOptions): string {
    if (!source.trim() || new TextEncoder().encode(source).length > 512) throw new Error("Enter a Power Query name of up to 512 UTF-8 bytes.");
    if (!Number.isInteger(blockRows) || blockRows < 1 || blockRows > 1_048_576) throw new Error("Enter a block size from 1 through 1,048,576 rows.");
    if (!Number.isInteger(cellLimit) || cellLimit < 4_096 || cellLimit > BLOCKSTORE_MAX_CELL) throw new Error("Enter a cell limit from 4,096 through 32,000 characters.");
    if (encoding !== "HEX" && encoding !== "BASE32") throw new Error("Choose hexadecimal or Base32.");
    if (new Set(partitions).size !== partitions.length) throw new Error("Partition column names must be unique.");
    return `fxHPBIPack(#${mString(source)}, ${mString(source)}, [BlockRows = ${blockRows}, Encoding = "${encoding}", Partitions = {${partitions.map(mString).join(", ")}}, CellLimit = ${cellLimit}])`;
}
