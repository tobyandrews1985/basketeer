import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { Basketeer } from "../src/client.js";
import { parseProduct } from "../src/parsers.js";
import { PRODUCT_FIELDS, projectResults } from "../src/select.js";
import { stubFetch } from "./helpers.js";

interface Fixture {
  sku: string;
  sourceUrl: string;
  case: string;
  product: {
    tpnc: string;
    title: string;
    details: { ingredients: string[]; allergens: { name: string; values: string[] }[] };
  };
}

const snapshot = JSON.parse(
  readFileSync(new URL("./fixtures/tesco-dietary-2026-12-18.json", import.meta.url), "utf8"),
) as { capturedAt: string; products: Fixture[] };
const fixtures = snapshot.products;
const expected = fixtures.map(({ sku, product }) => ({ sku, ...product.details }));
const batch = Object.fromEntries(fixtures.map(({ product }, i) => [`p${i}`, product]));

// Product-page claims are provenance only, not an SDK suitability classifier.
// These frozen public snapshots must never make CI contact Tesco or read tokens.
describe("dated Tesco ingredient/allergen snapshots", () => {
  it.each(fixtures)("preserves every ingredient and declaration for $sku", ({ product }) => {
    expect(parseProduct(product)).toMatchObject(product.details);
  });

  it.each(fixtures)("preserves single-product SDK output for $sku", async ({ sku, product }) => {
    const { impl, calls } = stubFetch([{ body: [{ data: { product } }] }]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    expect(await client.getProduct(sku)).toMatchObject({ sku, ...product.details });
    expect(calls[0]?.headers.authorization).toBeUndefined();
    expect(calls[0]?.body[0].query).toMatch(/allergens\s*\{\s*name\s+values\s*\}/);
  });

  it("preserves the batch through MCP field projection and JSON serialization", async () => {
    const { impl, calls } = stubFetch([{ body: [{ data: batch }] }]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    const products = await client.getProducts(fixtures.map(({ sku }) => sku));
    const selected = projectResults(products, ["sku", "ingredients", "allergens"], PRODUCT_FIELDS);
    expect(JSON.parse(JSON.stringify(selected))).toEqual(expected);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.headers.authorization).toBeUndefined();
    expect(calls[0]?.body[0].query).toContain("allergens { name values }");
  });

  it("does not turn the shortbread's free-from page claims into invented API declarations", () => {
    const product = parseProduct(fixtures.find(({ sku }) => sku === "321826765")!.product);
    expect(product.allergens).toEqual([
      {
        name: "Other Allergen Info",
        values: ["May contain soya. For allergens, see ingredients in bold."],
      },
    ]);
  });

  it("retains both halves of the vegan Galaxy milk warning, including split HTML", () => {
    const product = parseProduct(fixtures.find(({ sku }) => sku === "309177185")!.product);
    expect(product.title).toContain("Vegan");
    expect(product.allergens?.[0]?.name).toBe("Other Allergen Info");
    expect(product.allergens?.[0]?.values).toHaveLength(2);
    expect(product.allergens?.[0]?.values[0]).toBe("<strong>May contain Milk.");
    expect(product.allergens?.[0]?.values[1]).toContain(
      "not suitable for people with a Milk allergy.",
    );
    expect(product.allergens?.[0]?.values[1]).toMatch(/<\/strong>$/);
  });

  it("retains mixed-case milk-traces wording for vegan Lindt", () => {
    const product = parseProduct(fixtures.find(({ sku }) => sku === "313523749")!.product);
    expect(product.title).toContain("Vegan");
    expect(product.allergens?.[0]?.values).toEqual([
      "<strong>May contain HAZELNUTS, other NUTS and traces MILK</strong>",
    ]);
  });

  it.each([
    "product",
    "products",
  ])("preserves actual %s CLI JSON using offline fetch", (command) => {
    const single = fixtures.find(({ sku }) => sku === "309177185")!;
    const skus = command === "product" ? [single.sku] : fixtures.map(({ sku }) => sku);
    const payload = command === "product" ? { product: single.product } : batch;
    const operation = command === "product" ? "GetProduct" : "GetProducts";
    const variables =
      command === "product"
        ? { tpnc: single.sku }
        : Object.fromEntries(skus.map((sku, i) => [`tpnc${i}`, sku]));
    const preload = `import assert from 'node:assert/strict';
      globalThis.fetch = async (_url, init) => {
        const [op] = JSON.parse(init.body);
        assert.equal(op.operationName, ${JSON.stringify(operation)});
        assert.deepEqual(op.variables, ${JSON.stringify(variables)});
        assert.match(op.query, /allergens\\s*\\{\\s*name\\s+values\\s*\\}/);
        assert.equal(new Headers(init.headers).has('authorization'), false);
        return new Response(JSON.stringify([{data:${JSON.stringify(payload)}}]));
      };`;
    const output = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        "--import",
        `data:text/javascript,${encodeURIComponent(preload)}`,
        fileURLToPath(new URL("../src/cli.ts", import.meta.url)),
        command,
        ...skus,
      ],
      { cwd: fileURLToPath(new URL("..", import.meta.url)), encoding: "utf8", timeout: 10_000 },
    );
    const parsed = JSON.parse(output);
    if (command === "product") {
      expect(parsed).toMatchObject({ sku: single.sku, ...single.product.details });
    } else {
      expect(projectResults(parsed, ["sku", "ingredients", "allergens"], PRODUCT_FIELDS)).toEqual(
        expected,
      );
    }
  });
});
