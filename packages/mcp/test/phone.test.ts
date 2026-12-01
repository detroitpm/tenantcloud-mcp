import { describe, expect, it } from "vitest";
import { normalizePhone } from "../src/tools/crm.js";

describe("normalizePhone", () => {
  it.each([
    ["(313) 858-1017", "13138581017"],
    ["313-858-1017", "13138581017"],
    ["+1 313 858 1017", "13138581017"],
    ["13138581017", "13138581017"],
    ["", ""],
  ])("%s -> %s", (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });
});
