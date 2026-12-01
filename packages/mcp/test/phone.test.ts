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

import { matchCategory } from "../src/tools/crm.js";

const CATS = [
  { id: 1, name: "Plumbing", parentId: null },
  { id: 13, name: "Other", parentId: 1 },
  { id: 2, name: "Appliances", parentId: null },
  { id: 16, name: "Heating & Cooling", parentId: 2 },
  { id: 5, name: "Electrical", parentId: null },
  { id: 3, name: "Household", parentId: null },
  { id: 26, name: "Other", parentId: 3 },
  { id: 6, name: "Exterior", parentId: null },
  { id: 37, name: "Roof & Gutters", parentId: 6 },
  { id: 25, name: "Pest control", parentId: 3 },
];

describe("matchCategory", () => {
  it.each([
    ["plumber", 1, "Plumbing"],
    ["Electrician", 5, "Electrical"],
    ["HVAC", 16, "Appliances > Heating & Cooling"],
    ["furnace repair", 16, "Appliances > Heating & Cooling"],
    ["roofer", 37, "Exterior > Roof & Gutters"],
    ["exterminator", 25, "Household > Pest control"],
    ["handyman", 3, "Household"],
    ["appliance repair", 2, "Appliances"],
    ["37", 37, "Exterior > Roof & Gutters"],
    ["something odd", 3, "Household"],
  ])("%s -> %i", (trade, id, label) => {
    expect(matchCategory(trade, CATS)).toEqual({ id, label });
  });
});
