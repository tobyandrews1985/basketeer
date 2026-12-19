import { describe, expect, it } from "vitest";
import type { Product } from "../src/models.js";
import { parseProduct } from "../src/parsers.js";

// Assignment is checked by npm run typecheck, not merely Vitest transpilation.
// An existing consumer's hand-written Product should need no new properties.
const legacyProduct: Product = {
  sku: "legacy",
  tpnb: null,
  title: "Legacy fixture",
  brand: null,
  imageUrl: null,
  price: { actual: null, unitPrice: null, unitOfMeasure: null },
  available: null,
  packSize: null,
  quantityRules: {
    productType: null,
    averageWeight: null,
    minWeight: null,
    maxWeight: null,
    increment: null,
    bulkBuyLimit: null,
    catchWeightOptions: [],
  },
  promotions: [],
  nutrition: null,
  macros: null,
  raw: null,
};

describe("backwards-compatible Product additions", () => {
  it("allows older hand-written values to omit both fields", () => {
    expect(legacyProduct).not.toHaveProperty("ingredients");
    expect(legacyProduct).not.toHaveProperty("allergens");
  });

  it("also accepts explicit unknown values", () => {
    const product: Product = { ...legacyProduct, ingredients: null, allergens: null };
    expect(product).toMatchObject({ ingredients: null, allergens: null });
  });

  it("still emits both fields as null when source details are unknown", () => {
    const product = parseProduct({ tpnc: "unknown" });
    expect(product).toHaveProperty("ingredients", null);
    expect(product).toHaveProperty("allergens", null);
  });
});
