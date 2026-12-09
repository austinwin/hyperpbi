// @vitest-environment node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

describe("Power BI capability contract", () => {
    const capabilities = JSON.parse(readFileSync(resolve(process.cwd(), "capabilities.json"), "utf8"));

    it("preserves the Standard Values role and isolates BlockStore", () => {
        expect(capabilities.dataRoles).toEqual([
            { displayName: "Values", name: "values", kind: "GroupingOrMeasure" },
            { displayName: "BlockStore", name: "blockStore", kind: "Grouping" },
        ]);
        expect(capabilities.dataViewMappings[0].table.rows.select).toEqual([{ for: { in: "values" } }]);
        expect(capabilities.dataViewMappings[0].conditions).toEqual([{ values: { min: 1 }, blockStore: { max: 0 } }]);
        expect(capabilities.dataViewMappings[0].table.rows.dataReductionAlgorithm.window.count).toBe(30_000);
        expect(capabilities.dataViewMappings[1]).toEqual({
            conditions: [{ values: { max: 0 }, blockStore: { min: 1, max: 1 } }],
            table: { rows: { select: [{ for: { in: "blockStore" } }], dataReductionAlgorithm: { window: { count: 400 } } } },
        });
    });

    it("contains no fixed map role contract", () => {
        expect(JSON.stringify(capabilities)).not.toMatch(/mapLatitude|mapLongitude|mapGeometry|mapAddress/);
    });
});
