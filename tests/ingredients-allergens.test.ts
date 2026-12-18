import { describe, expect, it } from "vitest";
import { Basketeer } from "../src/client.js";
import { parseProduct } from "../src/parsers.js";
import { GET_PRODUCT, getProductsQuery } from "../src/queries.js";
import { PRODUCT_FIELDS, projectResults } from "../src/select.js";
import { stubFetch } from "./helpers.js";

// Shape verified against an anonymous UK GetProduct response. Tesco can put
// precautionary wording in Other Allergen Info rather than a May Contain group.
const details = {
  ingredients: ["Sugar", "<strong>Wheat</strong> Flour", "Pasteurised <strong>Egg</strong> White"],
  allergens: [
    {
      name: "Other Allergen Info",
      values: [
        "May contain milk, peanuts and nuts. For allergens, including cereals containing gluten, see ingredients in bold.",
      ],
    },
  ],
};

describe("ingredients and allergen declarations", () => {
  it("preserves ingredient emphasis and complete precautionary wording", () => {
    const product = parseProduct({ tpnc: "1", details });
    expect(product).toMatchObject({
      ingredients: details.ingredients,
      allergens: details.allergens,
    });
  });
  it("does not collapse Contains, May Contain and Free From declarations", () => {
    const allergens = [
      { name: "Contains", values: ["Wheat"] },
      { name: "May Contain", values: ["Milk"] },
      { name: "Free From", values: ["Eggs"] },
    ];
    expect(parseProduct({ details: { allergens } })).toHaveProperty("allergens", allergens);
  });
  it.each([undefined, null, {}])("marks missing detail data as unknown (%j)", (value) => {
    expect(parseProduct({ details: value })).toMatchObject({ ingredients: null, allergens: null });
  });
  it("preserves explicit empty arrays without manufacturing free-from claims", () => {
    expect(parseProduct({ details: { ingredients: [], allergens: [] } })).toMatchObject({
      ingredients: [],
      allergens: [],
    });
  });
  it.each([
    { ingredients: "milk", allergens: "May contain milk" },
    { ingredients: ["Wheat", 42], allergens: [{ name: "May Contain", values: ["Milk", null] }] },
    { ingredients: [null], allergens: [{ values: ["Milk"] }] },
  ])("marks malformed data unknown instead of returning a partial declaration", (value) => {
    expect(parseProduct({ details: value })).toMatchObject({ ingredients: null, allergens: null });
  });
  it("requests ingredients and named allergen values for both lookup paths", () => {
    for (const query of [GET_PRODUCT, getProductsQuery(2)]) {
      expect(query).toContain("ingredients");
      expect(query).toMatch(/allergens\s*\{\s*name\s+values\s*\}/);
    }
  });
  it("exposes both fields in batched product lookup and MCP field projection", async () => {
    const { impl, calls } = stubFetch([
      { body: [{ data: { p0: { tpnc: "1", title: "Example", details } } }] },
    ]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    const products = await client.getProducts(["1"]);
    expect(projectResults(products, ["sku", "ingredients", "allergens"], PRODUCT_FIELDS)).toEqual([
      { sku: "1", ingredients: details.ingredients, allergens: details.allergens },
    ]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBeUndefined();
  });
});
