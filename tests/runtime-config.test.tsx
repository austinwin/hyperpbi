import { h,render } from "preact";
import { useState } from "preact/hooks";
import { act } from "preact/test-utils";
import { describe,expect,it,vi } from "vitest";
import { defaultConfigJson,parseConfig } from "../src/config/hyperpbiConfig";
import { RuntimeConfigTab } from "../src/editor/config/RuntimeConfigTab";
import { formToRuntimeConfig,normalizeRuntimeConfig,runtimeConfigToForm } from "../src/editor/config/runtimeConfigForm";
import { NormalizedData } from "../src/data/normalizeData";
import { calculateAggregates } from "../src/data/aggregations";
import { normalizeMapBindings } from "../src/data/normalizeMapBindings";

const rows=[{status:"Open"}];const fields={status:{key:"status",displayName:"Status",sourceTable:"Work",sourceColumn:"Status",type:"dimension" as const,roles:["values"]}};const data:NormalizedData={rows,rowKeys:rows.map((_,i)=>`row-${i}`),fields,aggregates:calculateAggregates(rows),map:normalizeMapBindings(rows,fields,undefined,undefined,rows.map((_,i)=>`row-${i}`))};
function Harness({changed}:{changed:(value:string)=>void}){const [value,setValue]=useState(defaultConfigJson);return <RuntimeConfigTab data={data} configuration={value} onChange={next=>{setValue(next);changed(next);}}/>;}
const click=(host:HTMLElement,text:string)=>Array.from(host.querySelectorAll("button")).find(button=>button.textContent===text)?.dispatchEvent(new MouseEvent("click",{bubbles:true}));

describe("Runtime Config GUI",()=>{
    it("updates JSON immediately from GUI changes",()=>{const changed=vi.fn();const host=document.createElement("div");act(()=>render(<Harness changed={changed}/>,host));const label=Array.from(host.querySelectorAll("label")).find(item=>item.textContent?.includes("Show dashboard header"));act(()=>{const input=label?.querySelector("input") as HTMLInputElement;input.checked=true;input.dispatchEvent(new Event("change",{bubbles:true}));});expect(parseConfig(changed.mock.lastCall?.[0]).config?.renderer?.showHeader).toBe(true);});
    it("applies valid JSON to the GUI only after Apply JSON",()=>{const changed=vi.fn();const host=document.createElement("div");act(()=>render(<Harness changed={changed}/>,host));const textarea=host.querySelector('textarea[aria-label="Advanced runtime configuration JSON"]') as HTMLTextAreaElement;const next=JSON.stringify({version:"1.0",renderer:{showHeader:true},security:{cssMode:"trusted",htmlMode:"sanitized"}});act(()=>{textarea.value=next;textarea.dispatchEvent(new Event("input",{bubbles:true}));});let header=Array.from(host.querySelectorAll("label")).find(item=>item.textContent?.includes("Show dashboard header"))?.querySelector("input") as HTMLInputElement;expect(header.checked).toBe(false);act(()=>click(host,"Apply JSON"));header=Array.from(host.querySelectorAll("label")).find(item=>item.textContent?.includes("Show dashboard header"))?.querySelector("input") as HTMLInputElement;expect(header.checked).toBe(true);expect(changed).toHaveBeenCalled();});
    it("keeps GUI state unchanged when JSON is invalid",()=>{const changed=vi.fn();const host=document.createElement("div");act(()=>render(<Harness changed={changed}/>,host));const textarea=host.querySelector('textarea[aria-label="Advanced runtime configuration JSON"]') as HTMLTextAreaElement;act(()=>{textarea.value="{bad";textarea.dispatchEvent(new Event("input",{bubbles:true}));});act(()=>click(host,"Apply JSON"));const header=Array.from(host.querySelectorAll("label")).find(item=>item.textContent?.includes("Show dashboard header"))?.querySelector("input") as HTMLInputElement;expect(header.checked).toBe(false);expect(host.textContent).toContain("GUI values are unchanged");expect(changed).not.toHaveBeenCalled();});
    it("round-trips renderer, security, providers, bindings, and ArcGIS options",()=>{const normalized=normalizeRuntimeConfig(defaultConfigJson).config!;const form=runtimeConfigToForm(normalized);const result=formToRuntimeConfig({...form,showHeader:true,cssMode:"trusted",packageMode:"maps",geocoderProvider:"arcgis",geocoderEnabled:true,endpoint:"https://example.test/GeocodeServer",minScore:91,token:"token",countryCode:"USA",category:"Address",map:{address:"status",tooltip:["status"],details:["status"]}},normalized);expect(runtimeConfigToForm(result)).toMatchObject({showHeader:true,cssMode:"trusted",packageMode:"maps",geocoderProvider:"arcgis",geocoderEnabled:true,minScore:91,token:"token",countryCode:"USA",category:"Address",map:{address:"status",tooltip:["status"],details:["status"]}});});
});

describe("Data Loading compatibility", () => {
    it("defaults new reports to Full Dataset and preserves explicit modes in saved reports", () => {
        expect(runtimeConfigToForm(parseConfig(defaultConfigJson).config!).loadingMode).toBe("fullDataset");
        expect(runtimeConfigToForm(parseConfig('{"dataLoading":{"mode":"adaptive"}}').config!).loadingMode).toBe("adaptive");
        const legacy = parseConfig('{"version":"1.0"}').config!;
        const form = runtimeConfigToForm(legacy);
        expect(form).toMatchObject({ loadingMode: "fullDataset", progressiveRendering: false });
        expect(runtimeConfigToForm(formToRuntimeConfig({ ...form, showHeader: true }, legacy))).toMatchObject({ loadingMode: "fullDataset", progressiveRendering: false });
    });

    it("validates the loading policy without imposing a visual row ceiling", () => {
        expect(parseConfig('{"dataLoading":{"mode":"onDemand","maxLoadedRows":1048576,"progressiveRendering":true}}').errors).toEqual([]);
        expect(parseConfig('{"dataLoading":{"mode":"other","maxLoadedRows":0,"progressiveRendering":"yes"}}').errors).toHaveLength(3);
    });

    it("applies the mode and row limit directly from the GUI", () => {
        const changed = vi.fn();
        const host = document.createElement("div");
        act(() => render(<Harness changed={changed} />, host));
        const select = Array.from(host.querySelectorAll("label")).find(label => label.textContent?.startsWith("Loading mode"))!.querySelector("select")!;
        const input = host.querySelector<HTMLInputElement>('input[placeholder="Unlimited"]')!;
        act(() => { select.value = "onDemand"; select.dispatchEvent(new Event("input", { bubbles: true })); });
        expect(parseConfig(changed.mock.lastCall?.[0]).config?.dataLoading?.mode).toBe("onDemand");
        act(() => { input.value = "50001"; input.dispatchEvent(new Event("change", { bubbles: true })); });
        expect(parseConfig(changed.mock.lastCall?.[0]).config?.dataLoading).toMatchObject({ mode: "onDemand", maxLoadedRows: 50_001, progressiveRendering: true });
        act(() => { input.value = ""; input.dispatchEvent(new Event("change", { bubbles: true })); });
        expect(parseConfig(changed.mock.lastCall?.[0]).config?.dataLoading?.maxLoadedRows).toBeUndefined();
    });
});

describe("Chart sampling settings", () => {
    it("defaults to Auto and round-trips manual algorithms, target and zoom", () => {
        const config = parseConfig('{"version":"1.0","dataLoading":{"mode":"adaptive"}}').config!;
        const form = runtimeConfigToForm(config);
        expect(form).toMatchObject({ samplingAlgorithm: "auto", targetPoints: 3500, resampleOnZoom: true });
        const updated = formToRuntimeConfig({ ...form, samplingAlgorithm: "lttb", targetPoints: 5900, resampleOnZoom: false }, config);
        expect(updated.chartSampling).toEqual({ algorithm: "lttb", targetPoints: 5900, resampleOnZoom: false });
        expect(updated.dataLoading?.mode).toBe("adaptive");
        expect(parseConfig('{"chartSampling":{"algorithm":"fake","targetPoints":0,"resampleOnZoom":"yes"}}').errors).toHaveLength(3);
    });
});
