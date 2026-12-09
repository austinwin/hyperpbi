import { useState } from "preact/hooks";
import type { BlockStoreMode } from "../../blockstore/protocol";
import { defaultBlockStoreOptions, fxHPBIPack, generateBlockStoreQuery } from "../../blockstore/powerQuery";
import { BlockStoreDiagnostics } from "../../components/system/BlockStoreDiagnostics";
import type { HyperPbiConfig } from "../../config/hyperpbiConfig";
import type { DataLoadStatus } from "../../data/normalizeData";
import { copyText } from "../textActions";

type Settings = NonNullable<HyperPbiConfig["blockStore"]>;

export function BlockStoreGenerator({ settings, status, onChange }: {
    settings?: Settings;
    status?: DataLoadStatus;
    onChange: (settings: Settings) => void;
}) {
    const [open, setOpen] = useState(false);
    const [source, setSource] = useState("");
    const [blockRows, setBlockRows] = useState(String(defaultBlockStoreOptions.blockRows));
    const [cellLimit, setCellLimit] = useState(String(defaultBlockStoreOptions.cellLimit));
    const [encoding, setEncoding] = useState(defaultBlockStoreOptions.encoding);
    const [partitions, setPartitions] = useState("");
    const [query, setQuery] = useState("");
    const [message, setMessage] = useState("");
    const [error, setError] = useState("");
    const mode = settings?.mode ?? "auto";
    const generate = () => {
        try {
            setQuery(generateBlockStoreQuery({
                source, blockRows: Number(blockRows), cellLimit: Number(cellLimit), encoding,
                partitions: partitions.split(/\r?\n/).filter(name => name.length > 0),
            }));
            setError("");
            setMessage("");
        } catch (issue) {
            setQuery("");
            setError(issue instanceof Error ? issue.message : "Check the BlockStore settings.");
        }
    };
    const copy = async (text: string, label: string) => {
        setMessage(await copyText(text) ? `${label} copied.` : "Clipboard unavailable. Select and copy the code.");
    };
    const clearQuery = () => { setQuery(""); setMessage(""); setError(""); };
    return <section class="hp-blockstore-generator">
        <h3>BlockStore</h3>
        <div class="hp-config-grid">
            <label><span>Data transport</span>
                <select value={mode} onChange={event => onChange({ ...settings, mode: event.currentTarget.value as BlockStoreMode })}>
                    <option value="auto">Automatic · Standard until BlockStore is bound</option>
                    <option value="standard">Standard Mode</option>
                    <option value="blockStore">BlockStore Mode</option>
                </select>
            </label>
            <label class="hp-blockstore-toggle"><input type="checkbox" checked={settings?.diagnostics ?? false}
                onChange={event => onChange({ ...settings, diagnostics: event.currentTarget.checked })} />Show BlockStore diagnostics</label>
        </div>
        {settings?.diagnostics && <BlockStoreDiagnostics status={status} />}
        <details onToggle={event => setOpen(event.currentTarget.open)}>
            <summary>BlockStore Generator</summary>
            {open && <>
                <div class="hp-config-grid">
                    <label><span>Source Power Query name</span><input value={source} placeholder="Work Orders"
                        onInput={event => { setSource(event.currentTarget.value); clearQuery(); }} /></label>
                    <label><span>Logical rows per block</span><input type="number" min="1" max="1048576" step="1" value={blockRows}
                        onInput={event => { setBlockRows(event.currentTarget.value); clearQuery(); }} /></label>
                    <label><span>Text encoding</span><select value={encoding} onChange={event => {
                        setEncoding(event.currentTarget.value === "BASE32" ? "BASE32" : "HEX");
                        clearQuery();
                    }}><option value="HEX">Uppercase hexadecimal</option><option value="BASE32">Uppercase Base32</option></select></label>
                    <label><span>Maximum characters per cell</span><input type="number" min="4096" max="32000" step="1" value={cellLimit}
                        onInput={event => { setCellLimit(event.currentTarget.value); clearQuery(); }} /></label>
                    <label><span>Partition columns (one exact name per line)</span><textarea rows={3} value={partitions}
                        onInput={event => { setPartitions(event.currentTarget.value); clearQuery(); }} /></label>
                </div>
                <div class="hp-config-actions"><button type="button" onClick={generate}>Generate Power Query</button></div>
                {error && <p role="alert">{error}</p>}
                {query && <>
                    <ol>
                        <li>Paste the function into a blank query in Advanced Editor. Name it <code>fxHPBIPack</code>.</li>
                        <li>Paste the generated query into a second blank query and load its transport table.</li>
                        <li>Bind <code>HPBI BlockStore</code> as an unsummarized column in the BlockStore field well. Leave Values empty.</li>
                        <li>Set Rows per query window to 400 if Power BI applies a saved window setting.</li>
                    </ol>
                    <label><span>Reusable fxHPBIPack function</span><textarea readOnly rows={5} value={fxHPBIPack} /></label>
                    <button type="button" onClick={() => void copy(fxHPBIPack, "Power Query function")}>Copy fxHPBIPack</button>
                    <label><span>Transport table query</span><textarea readOnly rows={3} value={query} /></label>
                    <button type="button" onClick={() => void copy(query, "Transport table query")}>Copy transport query</button>
                    <p>For secured data, partition by authorization scope and apply Power BI security to the transport table before sharing.</p>
                </>}
                {message && <p role="status">{message}</p>}
            </>}
        </details>
    </section>;
}
