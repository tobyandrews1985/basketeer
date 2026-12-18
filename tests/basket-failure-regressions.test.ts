import { describe, expect, it } from "vitest";
import { Basketeer } from "../src/client.js";
import { GraphQLRequestError, LineRejectedError } from "../src/errors.js";
import { SESSION, stubFetch } from "./helpers.js";

const unavailable = [
  {
    data: {
      basket: {
        id: "basket",
        items: [{ id: "line", quantity: 1, product: { id: "777", isForSale: false } }],
        updates: { items: [{ id: "777", successful: true }] },
      },
    },
  },
];
const cleanupRejected = [
  {
    data: {
      basket: {
        id: "basket",
        items: [{ id: "line", quantity: 1, product: { id: "777", isForSale: false } }],
        updates: { items: [{ id: "777", successful: false }] },
      },
    },
  },
];

describe("basket failure reporting", () => {
  it.each([
    400, 404, 500, 502, 503,
  ])("rejects JSON HTTP %i on reads instead of returning an empty basket", async (status) => {
    const { impl, calls } = stubFetch([{ status, body: { message: "upstream unavailable" } }]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    await expect(client.basket.get()).rejects.toBeInstanceOf(GraphQLRequestError);
    expect(calls).toHaveLength(1);
  });
  it("does not acknowledge a write after a JSON 503", async () => {
    const { impl, calls } = stubFetch([{ status: 503, body: { message: "unavailable" } }]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    await expect(client.basket.set("777", 6)).rejects.toBeInstanceOf(GraphQLRequestError);
    expect(calls).toHaveLength(1);
  });
  it("does not write from a false zero when add's initial read fails", async () => {
    const { impl, calls } = stubFetch([{ status: 503, body: {} }]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    await expect(client.basket.add("777", 1)).rejects.toBeInstanceOf(GraphQLRequestError);
    expect(calls.map((c) => c.body[0].operationName)).toEqual(["GetBasket"]);
  });
  it("reports rejected cleanup in batch outcomes and retains the actual basket", async () => {
    const { impl, calls } = stubFetch([{ body: unavailable }, { body: cleanupRejected }]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    const result = await client.basket.update([{ id: "777", newValue: 1 }], "order-42");
    expect(result.rejected).toEqual(["777"]);
    expect(result.unavailable).toEqual(["777"]);
    expect(result.basket.items[0]?.quantity).toBe(1);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.body[0].variables).toMatchObject({
      orderId: "order-42",
      items: [{ id: "777", newValue: 0 }],
    });
  });
  it("single-line helpers report cleanup rejection rather than claiming not added", async () => {
    const { impl } = stubFetch([{ body: unavailable }, { body: cleanupRejected }]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    await expect(client.basket.set("777", 1)).rejects.toBeInstanceOf(LineRejectedError);
  });
});
