import { describe, expect, it } from "vitest";
import type { EntityCache } from "../src/entityCache.js";
import { enrich } from "../src/entityEnricher.js";

describe("enrich", () => {
  it("still returns the data when names cannot be loaded", async () => {
    const cache = {
      getPropertyName: () => Promise.reject(new Error("Too Many Attempts.")),
    } as unknown as EntityCache;
    const result = await enrich({ data: [{ id: 1, propertyId: 2 }], count: 1 }, cache);
    expect(result.data).toEqual([{ id: 1, propertyId: 2 }]);
    expect(result.referencesUnavailable).toContain("Too Many Attempts.");
    expect(result.references).toBeUndefined();
  });
});
