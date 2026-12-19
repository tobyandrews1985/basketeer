import { describe, expect, it } from "vitest";
import { Basketeer } from "../src/client.js";
import { AuthExpiredError, GraphQLRequestError, NotFoundError } from "../src/errors.js";
import { GraphQLTransport } from "../src/graphql.js";
import { MFE } from "../src/operations.js";
import { SESSION, stubFetch } from "./helpers.js";

const op = {
  operationName: "GetBasket",
  query: "query GetBasket { basket { id } }",
  variables: {},
  mfeName: MFE.basket,
};

describe("HTTP failures preserve existing GraphQL contracts", () => {
  it.each([400, 500])("preserves structured errors on HTTP %i", async (status) => {
    const errors = [{ message: "List name duplicated", extensions: { code: "DUPLICATE" } }];
    const { impl, calls } = stubFetch([{ status, body: [{ errors }] }]);
    const transport = new GraphQLTransport({ fetchImpl: impl, throttleMs: 0 });
    await expect(transport.execute(op)).rejects.toMatchObject({ errors });
    expect(calls).toHaveLength(1);
  });

  it("refreshes once for a nested GraphQL 401 on HTTP 400", async () => {
    const { impl, calls } = stubFetch([
      {
        status: 400,
        body: { errors: [{ message: "auth needed", extensions: { http: { status: 401 } } }] },
      },
      { body: [{ data: { basket: { id: "basket" } } }] },
    ]);
    let refreshes = 0;
    const transport = new GraphQLTransport({
      fetchImpl: impl,
      throttleMs: 0,
      onUnauthorized: async () => {
        refreshes++;
        return true;
      },
    });
    await expect(transport.execute(op)).resolves.toEqual({ basket: { id: "basket" } });
    expect(refreshes).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it("still stops after one refresh when the nested 401 persists", async () => {
    const { impl, calls } = stubFetch([
      {
        status: 400,
        body: [{ errors: [{ message: "auth needed", extensions: { http: { status: 401 } } }] }],
      },
    ]);
    let refreshes = 0;
    const transport = new GraphQLTransport({
      fetchImpl: impl,
      throttleMs: 0,
      onUnauthorized: async () => {
        refreshes++;
        return true;
      },
    });
    await expect(transport.execute(op)).rejects.toBeInstanceOf(AuthExpiredError);
    expect(refreshes).toBe(1);
    expect(calls).toHaveLength(2);
  });

  it.each([
    undefined,
    [],
    "bad errors",
    [null],
  ])("never accepts non-2xx data without valid errors (%j)", async (errors) => {
    const { impl } = stubFetch([
      { status: 503, body: [{ errors, data: { basket: { id: "plausible" } } }] },
    ]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    await expect(client.basket.get()).rejects.toBeInstanceOf(GraphQLRequestError);
  });

  it("preserves NotFoundError for an explicit missing-product HTTP 404", async () => {
    const { impl } = stubFetch([{ status: 404, body: [{ data: { product: null } }] }]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    await expect(client.getProduct("gone")).rejects.toBeInstanceOf(NotFoundError);
  });

  // Live shape captured 2026-12-19: HTTP 200, a product-not-found error, null product.
  const LIVE_NOT_FOUND = {
    body: [
      {
        errors: [
          {
            message: "product-not-found",
            path: ["product"],
            extensions: { code: "INTERNAL_SERVER_ERROR", http: { status: 404 } },
          },
        ],
        data: { product: null },
        status: 404,
      },
    ],
  };

  it("maps Tesco's live product-not-found error to NotFoundError", async () => {
    const { impl } = stubFetch([LIVE_NOT_FOUND]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    await expect(client.getProduct("999999999")).rejects.toBeInstanceOf(NotFoundError);
  });

  it("soft-skips a live product-not-found during nutrition hydration", async () => {
    const { impl } = stubFetch([
      {
        body: [
          {
            data: {
              search: {
                results: ["gone", "present"].map((tpnc) => ({ node: { tpnc, title: tpnc } })),
              },
            },
          },
        ],
      },
      LIVE_NOT_FOUND,
      { body: [{ data: { product: { tpnc: "present", title: "Present" } } }] },
    ]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    await expect(client.searchByNutrition("example")).resolves.toMatchObject({
      failed: 1,
      hydrated: 1,
    });
  });

  it("keeps other GraphQL errors on a product lookup as GraphQLRequestError", async () => {
    const { impl } = stubFetch([
      { body: [{ errors: [{ message: "schema error" }], data: { product: null } }] },
    ]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    await expect(client.getProduct("x")).rejects.toBeInstanceOf(GraphQLRequestError);
  });

  it("soft-skips the missing product and continues nutrition hydration", async () => {
    const { impl, calls } = stubFetch([
      {
        body: [
          {
            data: {
              search: {
                results: ["gone", "present"].map((tpnc) => ({ node: { tpnc, title: tpnc } })),
              },
            },
          },
        ],
      },
      { status: 404, body: [{ data: { product: null } }] },
      { body: [{ data: { product: { tpnc: "present", title: "Present" } } }] },
    ]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    const result = await client.searchByNutrition("example");
    expect(result).toMatchObject({ failed: 1, hydrated: 1 });
    expect(calls).toHaveLength(3);
  });

  it.each([
    { status: 404, body: { message: "endpoint missing" } },
    { status: 503, body: [{ data: { product: null } }] },
    { status: 404, body: [{ data: { product: null }, errors: [{ message: "schema error" }] }] },
    { status: 404, body: [{ data: { product: null }, errors: [null] }] },
  ])("does not mistake transport/schema failures for a missing SKU (%j)", async (response) => {
    const { impl } = stubFetch([response]);
    const client = new Basketeer({ throttleMs: 0, fetchImpl: impl });
    await expect(client.getProduct("gone")).rejects.toBeInstanceOf(GraphQLRequestError);
  });

  it("does not treat an HTTP 404 null basket as an empty basket", async () => {
    const { impl } = stubFetch([{ status: 404, body: [{ data: { basket: null } }] }]);
    const client = new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl });
    await expect(client.basket.get()).rejects.toBeInstanceOf(GraphQLRequestError);
  });
});
