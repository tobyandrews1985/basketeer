import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { Basketeer } from "../src/client.js";
import { LineRejectedError } from "../src/errors.js";
import { buildServer } from "../src/mcp-server.js";
import { SESSION, type StubResponse, stubFetch } from "./helpers.js";

const SKU = "259541778";

function basketBody(line?: { quantity: number; weight?: number | null }): StubResponse {
  const items = line
    ? [{ id: "L1", unit: "pcs", ...line, product: { id: SKU, isForSale: true } }]
    : [];
  const updates = { items: [{ id: SKU, successful: true }] };
  return { body: [{ data: { basket: { id: "b1", items, updates } } }] };
}

function clientFor(...responses: StubResponse[]) {
  const { impl, calls } = stubFetch(responses);
  return { client: new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl }), calls };
}

describe("catch-weight basket lines (issue #39)", () => {
  it("set sends catchWeight with the piece count and parses the line's weight", async () => {
    const { client, calls } = clientFor(basketBody({ quantity: 1, weight: 2.1 }));
    const basket = await client.basket.set(SKU, 1, "pcs", 2.1);
    expect(calls[0]!.body[0].variables.items).toEqual([
      {
        id: SKU,
        newValue: 1,
        newUnitChoice: "pcs",
        catchWeight: 2.1,
        adjustment: false,
        substitutionOption: "FindSuitableAlternative",
      },
    ]);
    expect(basket.items[0]).toMatchObject({ quantity: 1, weight: 2.1 });
  });

  it("add sends catchWeight with the incremented quantity", async () => {
    const { client, calls } = clientFor(
      basketBody({ quantity: 1, weight: 2.1 }),
      basketBody({ quantity: 2, weight: 2.1 }),
    );
    await client.basket.add(SKU, 1, "pcs", 2.1);
    expect(calls[1]!.body[0].variables.items[0]).toMatchObject({ newValue: 2, catchWeight: 2.1 });
  });

  it("an amendment's set passes catchWeight through", async () => {
    const { client, calls } = clientFor(
      { body: [{ data: { order: { id: "o1", orderNo: "42" } } }] },
      basketBody({ quantity: 1, weight: 1.8 }),
    );
    const amendment = await client.orders.amend("42");
    await amendment.set(SKU, 1, "pcs", 1.8);
    expect(calls[1]!.body[0].variables.items[0]).toMatchObject({ newValue: 1, catchWeight: 1.8 });
  });

  it("omits catchWeight when not given, and reports a missing weight as null", async () => {
    const { client, calls } = clientFor(basketBody({ quantity: 1 }));
    const basket = await client.basket.set(SKU, 1);
    expect(calls[0]!.body[0].variables.items[0]).not.toHaveProperty("catchWeight");
    expect(basket.items[0]!.weight).toBeNull();
  });

  it.each([
    0,
    -1,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ])("rejects catchWeight %s without a request", async (weight) => {
    const { client, calls } = clientFor(basketBody());
    await expect(client.basket.set(SKU, 1, "pcs", weight)).rejects.toThrow(RangeError);
    await expect(client.basket.add(SKU, 1, "pcs", weight)).rejects.toThrow(RangeError);
    await expect(
      client.basket.update([{ id: SKU, newValue: 1, catchWeight: weight }]),
    ).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it("MCP basket_set takes weight and returns it on the receipt", async () => {
    const { client, calls } = clientFor(basketBody({ quantity: 1, weight: 2.1 }));
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await buildServer(client).connect(serverTransport);
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(clientTransport);
    const res = (await mcp.callTool({
      name: "basketeer_basket_set",
      arguments: { sku: SKU, quantity: 1, weight: 2.1 },
    })) as unknown as { content: [{ text: string }] };
    expect(calls[0]!.body[0].variables.items[0]).toMatchObject({
      newValue: 1,
      newUnitChoice: "pcs",
      catchWeight: 2.1,
    });
    expect(JSON.parse(res.content[0].text)).toMatchObject({ quantity: 1, weight: 2.1 });
  });
});

describe("lines Tesco silently ignores (issue #39)", () => {
  it("set and add throw when the requested line is absent from the returned basket", async () => {
    const { client } = clientFor(basketBody());
    await expect(client.basket.set(SKU, 1)).rejects.toBeInstanceOf(LineRejectedError);
    await expect(client.basket.add(SKU, 1)).rejects.toMatchObject({
      name: "LineRejectedError",
      lineId: SKU,
      message: expect.stringContaining("catchWeightOptions"),
    });
  });

  it("does not throw when the returned quantity is lower than requested", async () => {
    const { client } = clientFor(basketBody({ quantity: 3 }));
    const basket = await client.basket.set(SKU, 10);
    expect(basket.items[0]!.quantity).toBe(3);
  });

  it("does not throw on removals", async () => {
    const { client } = clientFor(basketBody());
    await expect(client.basket.set(SKU, 0)).resolves.toBeDefined();
    await expect(client.basket.remove(SKU)).resolves.toBeDefined();
  });
});
