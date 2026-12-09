import { readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { readPackagedCapabilities, readZipEntries, webAccessParameters } from "./package-profile-utils.mjs";

const dist = join(process.cwd(), "dist");
const files = await readdir(dist);
const profileManifest = JSON.parse(await readFile(join(dist, "package-capability-profiles.json"), "utf8"));
const requiredDataRoles = [
    { displayName: "Values", name: "values", kind: "GroupingOrMeasure" },
    { displayName: "BlockStore", name: "blockStore", kind: "Grouping" },
];

const profiles = ["core", "maps"];
const release = JSON.parse(await readFile("package.json", "utf8"));
const visual = JSON.parse(await readFile("pbiviz.json", "utf8"));
if (visual.visual.version !== `${release.version}.0` || visual.version !== visual.visual.version) throw new Error("Release and Power BI versions differ.");
for (const profile of profiles) {
    const archives = files.filter(file => file.endsWith(`-${profile}.pbiviz`));
    if (archives.length !== 1) {
        throw new Error(`Expected one ${profile} PBIVIZ archive, found ${archives.length}.`);
    }
    const archive = join(dist, archives[0]);
    const entries = await readZipEntries(archive);
    const manifest = JSON.parse([...entries].find(([name]) => name.endsWith(".pbiviz.json"))[1].toString("utf8"));
    if (manifest.visual.version !== visual.visual.version || !archives[0].includes(`.${visual.visual.version}-`)) throw new Error(`${profile} package version does not match release ${visual.visual.version}.`);
    for (const marker of ["HOST_METADATA_MISMATCH", "HOST_FETCH_REJECTED", "HOST_TIMEOUT", "RUNTIME_INGESTION_FAILED", "Retry data query", "BLOCKSTORE_INVALID", "BlockStore Generator"]) {
        if (!manifest.content.js.includes(marker)) throw new Error(`${profile} package is missing the updated implementation: ${marker}.`);
    }
    const capabilities = await readPackagedCapabilities(archive);
    const window = capabilities.dataViewMappings?.[0]?.table?.rows?.dataReductionAlgorithm?.window?.count;
    const customization = capabilities.dataReductionCustomization?.table?.rowCount;
    if (customization?.defaultValue !== window || customization?.propertyIdentifier?.objectName !== "dataReductionCustomization" ||
        customization?.propertyIdentifier?.propertyName !== "rowCount" ||
        capabilities.objects?.dataReductionCustomization?.properties?.rowCount?.type?.numeric !== true) {
        throw new Error(`${profile} package is missing the native query window setting.`);
    }
    if (window !== 30000) throw new Error(`${profile} package must request 30,000-row Power BI windows. Received ${String(window)}.`);
    if (capabilities.dataViewMappings[0].conditions?.some(condition => condition.values?.max !== undefined)) throw new Error(`${profile} package imposes an arbitrary field count limit.`);
    const blockStore = capabilities.dataViewMappings?.[1];
    if (blockStore?.table?.rows?.dataReductionAlgorithm?.window?.count !== 400 ||
        blockStore.table.rows.select?.[0]?.for?.in !== "blockStore" ||
        blockStore.conditions?.[0]?.values?.max !== 0 || capabilities.dataViewMappings[0].conditions?.[0]?.blockStore?.max !== 0) {
        throw new Error(`${profile} package is missing the independent 400-row BlockStore mapping.`);
    }
    const packagedRoles = capabilities.dataRoles ?? [];
    if (JSON.stringify(packagedRoles) !== JSON.stringify(requiredDataRoles)) {
        throw new Error(`${profile} package must expose the shared Values and BlockStore data-role contract; received ${JSON.stringify(packagedRoles)}.`);
    }
    const actual = webAccessParameters(capabilities);
    const expected = profileManifest[profile]?.webAccessParameters;
    if (!Array.isArray(expected)) throw new Error(`Missing expected capability profile for ${profile}.`);

    if (profile === "core" && actual !== null) {
        throw new Error("Core package must not contain a WebAccess privilege.");
    }
    if (profile === "maps") {
        if (!Array.isArray(actual) || actual.includes("https://*")) {
            throw new Error(`Broad Maps WebAccess contains an unsupported all-host wildcard: ${JSON.stringify(actual)}.`);
        }
        for (const required of ["https://tile.openstreetmap.org", "https://nominatim.openstreetmap.org", "https://miniup.app", "https://*.miniup.app", "https://miniup.io", "https://*.miniup.io"]) {
            if (!actual.includes(required)) {
                throw new Error(`Broad Maps WebAccess is missing ${required}.`);
            }
        }
    }
    if (JSON.stringify(actual ?? []) !== JSON.stringify(expected)) {
        throw new Error(`${profile} packaged WebAccess parameters differ from its build profile.`);
    }
    console.log(`${profile}: ${archives[0]} WebAccess=${JSON.stringify(actual ?? [])} roles=values,blockStore`);
}

console.log("PBIVIZ capability inspection passed for Core and Maps archives.");
