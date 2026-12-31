import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { program } from "../src/cli.js";
import { Basketeer } from "../src/client.js";
import { BasketeerError, NotFoundError, UnidentifiedListItemsError } from "../src/errors.js";
import { MARKETS } from "../src/market.js";
import { buildServer, confirmToken } from "../src/mcp-server.js";
import { mergeShoppingListItems, parseShoppingList, parseShoppingLists } from "../src/parsers.js";
import { gqlString } from "../src/queries.js";
import { SESSION, stubFetch } from "./helpers.js";

// Obviously fake ids — never real list ids or TPNBs.
const LIST_ID = "list-0000-test";

const LISTS_BODY = [
  {
    data: {
      getShoppingLists: {
        shoppingLists: [
          { id: LIST_ID, name: "Default list" },
          { id: "list-0001-test", name: "Party" },
          null,
          { name: "no id" },
        ],
      },
    },
  },
];

function listBody(key: string, items: unknown[], extra: Record<string, unknown> = {}) {
  return [{ data: { [key]: { id: LIST_ID, ...extra, items } } }];
}

function client(responses: { body: unknown }[]) {
  const { impl, calls } = stubFetch(responses);
  return { t: new Basketeer({ session: SESSION, throttleMs: 0, fetchImpl: impl }), calls };
}

describe("shopping list parsers", () => {
  it("parseShoppingLists keeps entries with an id and tolerates junk", () => {
    expect(parseShoppingLists(LISTS_BODY[0]!.data.getShoppingLists)).toEqual([
      { id: LIST_ID, name: "Default list" },
      { id: "list-0001-test", name: "Party" },
    ]);
    expect(parseShoppingLists(null)).toEqual([]);
    expect(parseShoppingLists({ shoppingLists: null })).toEqual([]);
  });

  it("parseShoppingList maps item id → tpnb and keeps a null checked", () => {
    const list = parseShoppingList({
      id: LIST_ID,
      name: "Default list",
      items: [
        { id: "100000001", quantity: 2, checked: false },
        { id: 100000002, quantity: 1, checked: null },
        { id: "100000003", quantity: null, checked: true },
        { quantity: 9 },
        null,
      ],
    });
    expect(list.id).toBe(LIST_ID);
    expect(list.name).toBe("Default list");
    expect(list.items).toEqual([
      { tpnb: "100000001", quantity: 2, checked: false },
      { tpnb: "100000002", quantity: 1, checked: null },
      { tpnb: "100000003", quantity: 0, checked: true },
    ]);
    // Lines without a product id are reported, never dropped (issue #37).
    expect(list.unidentifiedItems).toEqual([
      { quantity: 9, checked: null },
      { quantity: 0, checked: null },
    ]);
  });

  it("parseShoppingList reports null-id and blank-id lines as unidentifiedItems", () => {
    const list = parseShoppingList({
      id: LIST_ID,
      items: [
        { id: null, quantity: 1, checked: false },
        { id: "100000001", quantity: 2, checked: false },
        { id: "", quantity: 3, checked: true },
      ],
    });
    expect(list.items).toEqual([{ tpnb: "100000001", quantity: 2, checked: false }]);
    expect(list.unidentifiedItems).toEqual([
      { quantity: 1, checked: false },
      { quantity: 3, checked: true },
    ]);
  });

  it("parseShoppingList reports a missing name as null", () => {
    expect(parseShoppingList({ id: LIST_ID, items: [] }).name).toBeNull();
  });
});

describe("mergeShoppingListItems", () => {
  const current = [
    { tpnb: "100000001", quantity: 2, checked: false },
    { tpnb: "100000002", quantity: 3, checked: true },
    { tpnb: "100000003", quantity: 1, checked: null },
  ];

  it("keeps every current item untouched when nothing is added", () => {
    expect(mergeShoppingListItems(current, [])).toEqual([
      { tpnb: "100000001", quantity: 2, checked: false },
      { tpnb: "100000002", quantity: 3, checked: true },
      { tpnb: "100000003", quantity: 1, checked: false },
    ]);
  });

  it("increments unticked items, resets ticked ones, appends new ones", () => {
    const merged = mergeShoppingListItems(current, [
      { tpnb: "100000001", quantity: 1 },
      { tpnb: "100000002", quantity: 1 },
      { tpnb: "100000003", quantity: 2 },
      { tpnb: "100000004", quantity: 0.5 },
    ]);
    expect(merged).toEqual([
      { tpnb: "100000001", quantity: 3, checked: false },
      { tpnb: "100000002", quantity: 1, checked: false },
      { tpnb: "100000003", quantity: 3, checked: false },
      { tpnb: "100000004", quantity: 0.5, checked: false },
    ]);
  });

  it("treats a current line with no quantity as 1, so the write-back is valid", () => {
    expect(
      mergeShoppingListItems(
        [{ tpnb: "100000005", quantity: 0, checked: false }],
        [{ tpnb: "100000006", quantity: 1 }],
      ),
    ).toEqual([
      { tpnb: "100000005", quantity: 1, checked: false },
      { tpnb: "100000006", quantity: 1, checked: false },
    ]);
  });

  it("accumulates duplicate additions", () => {
    expect(
      mergeShoppingListItems(
        [],
        [
          { tpnb: "100000009", quantity: 1 },
          { tpnb: "100000009", quantity: 2 },
        ],
      ),
    ).toEqual([{ tpnb: "100000009", quantity: 3, checked: false }]);
  });
});

describe("gqlString", () => {
  it("escapes quotes and backslashes so values cannot break out of the literal", () => {
    expect(gqlString('a"b\\c')).toBe('"a\\"b\\\\c"');
    expect(gqlString('x") { id } y: q("')).toBe('"x\\") { id } y: q(\\""');
  });
});

describe("lists.get", () => {
  it("sends getShoppingLists (never plain shoppingLists) with INSTORE by default", async () => {
    const { t, calls } = client([{ body: LISTS_BODY }]);
    const lists = await t.lists.get();
    const op = calls[0]!.body[0];
    expect(op.operationName).toBe("GetShoppingLists");
    expect(op.extensions.mfeName).toBe("mfe-orchestrator");
    expect(op.query).toContain("getShoppingLists(listType: INSTORE)");
    expect(lists.map((l) => l.name)).toEqual(["Default list", "Party"]);
  });

  it("passes optional store and paging arguments", async () => {
    const { t, calls } = client([{ body: LISTS_BODY }]);
    await t.lists.get("CUSTOM", { locationUuid: "loc-test", page: 2, limit: 5, offset: 0 });
    expect(calls[0]!.body[0].query).toContain(
      'getShoppingLists(listType: CUSTOM, locationUuid: "loc-test", page: 2, limit: 5, offset: 0)',
    );
  });

  it("rejects an unknown list type before any request", async () => {
    const { t, calls } = client([{ body: LISTS_BODY }]);
    await expect(t.lists.get("WISHLIST" as never)).rejects.toThrow(RangeError);
    await expect(t.lists.get("INSTORE", { limit: 0 })).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe("lists.read", () => {
  it("reads shoppingList(listType, listId) into a typed list", async () => {
    const body = listBody("shoppingList", [{ id: "100000001", quantity: 2, checked: false }], {
      name: "Default list",
    });
    const { t, calls } = client([{ body }]);
    const list = await t.lists.read(LIST_ID);
    expect(calls[0]!.body[0].query).toContain(
      `shoppingList(listType: INSTORE, listId: "${LIST_ID}") { id name items { id quantity checked item { __typename ... on ItemTypeString { value } } } }`,
    );
    expect(list).toMatchObject({
      id: LIST_ID,
      name: "Default list",
      items: [{ tpnb: "100000001", quantity: 2, checked: false }],
    });
  });

  it("throws NotFoundError when Tesco returns no list", async () => {
    const { t } = client([{ body: [{ data: { shoppingList: null } }] }]);
    await expect(t.lists.read(LIST_ID)).rejects.toThrow(NotFoundError);
  });
});

describe("lists.setItems", () => {
  it("sends the whole list as inline listItems, defaulting checked to false", async () => {
    const body = listBody("updateShoppingListItem", [
      { id: "100000001", quantity: 2, checked: false },
      { id: "100000002", quantity: 1.5, checked: true },
    ]);
    const { t, calls } = client([{ body }]);
    const list = await t.lists.setItems(LIST_ID, [
      { tpnb: "100000001", quantity: 2 },
      { tpnb: "100000002", quantity: 1.5, checked: true },
    ]);
    const op = calls[0]!.body[0];
    expect(op.operationName).toBe("UpdateShoppingListItem");
    expect(op.query).toContain(
      `updateShoppingListItem(listType: INSTORE, listId: "${LIST_ID}", listItems: [` +
        '{ tpnb: "100000001", quantity: 2, checked: false }, ' +
        '{ tpnb: "100000002", quantity: 1.5, checked: true }])',
    );
    expect(list.items).toHaveLength(2);
  });

  it("an empty array is sent as-is (it clears the list)", async () => {
    const { t, calls } = client([{ body: listBody("updateShoppingListItem", []) }]);
    await t.lists.setItems(LIST_ID, []);
    expect(calls[0]!.body[0].query).toContain("listItems: []");
  });

  it("rejects non-numeric TPNBs before any request (#38)", async () => {
    const { t, calls } = client([{ body: listBody("shoppingList", []) }]);
    for (const tpnb of ["Milk", "", "1e5", "-1", "1.5", " 100000001", "100000001\n"]) {
      const items = [{ tpnb, quantity: 1 }];
      await expect(t.lists.setItems(LIST_ID, items)).rejects.toThrow(/tpnb must be/);
      await expect(t.lists.addItems(LIST_ID, items)).rejects.toThrow(/tpnb must be/);
    }
    expect(calls).toHaveLength(0);
  });

  it("rejects bad quantities and empty TPNBs before any request", async () => {
    const { t, calls } = client([{ body: listBody("updateShoppingListItem", []) }]);
    for (const quantity of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(t.lists.setItems(LIST_ID, [{ tpnb: "100000001", quantity }])).rejects.toThrow(
        RangeError,
      );
    }
    await expect(t.lists.setItems(LIST_ID, [{ tpnb: " ", quantity: 1 }])).rejects.toThrow(
      RangeError,
    );
    await expect(t.lists.setItems("", [])).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });
});

describe("lists.addItems", () => {
  it("reads, merges, and writes back the existing items plus the additions", async () => {
    const { t, calls } = client([
      {
        body: listBody("shoppingList", [
          { id: "100000001", quantity: 2, checked: false },
          { id: "100000002", quantity: 1, checked: true },
          { id: "100000003", quantity: 1, checked: null },
        ]),
      },
      { body: listBody("updateShoppingListItem", []) },
    ]);
    await t.lists.addItems(LIST_ID, [
      { tpnb: "100000001", quantity: 1 },
      { tpnb: "100000002", quantity: 4 },
      { tpnb: "100000005", quantity: 1 },
    ]);
    expect(calls.map((c) => c.body[0].operationName)).toEqual([
      "GetShoppingList",
      "UpdateShoppingListItem",
    ]);
    expect(calls[1]!.body[0].query).toContain(
      "listItems: [" +
        '{ tpnb: "100000001", quantity: 3, checked: false }, ' +
        '{ tpnb: "100000002", quantity: 4, checked: false }, ' +
        '{ tpnb: "100000003", quantity: 1, checked: false }, ' +
        '{ tpnb: "100000005", quantity: 1, checked: false }]',
    );
  });

  it("never writes when the read finds no list (would wipe it)", async () => {
    const { t, calls } = client([
      { body: [{ data: { shoppingList: null } }] },
      { body: listBody("updateShoppingListItem", []) },
    ]);
    await expect(t.lists.addItems(LIST_ID, [{ tpnb: "100000001", quantity: 1 }])).rejects.toThrow(
      NotFoundError,
    );
    expect(calls).toHaveLength(1);
  });

  it("never writes when the read fails", async () => {
    const { t, calls } = client([
      { body: [{ errors: [{ message: "vnd.tesco.product-list.internal.error" }] }] },
      { body: listBody("updateShoppingListItem", []) },
    ]);
    await expect(t.lists.addItems(LIST_ID, [{ tpnb: "100000001", quantity: 1 }])).rejects.toThrow(
      BasketeerError,
    );
    expect(calls).toHaveLength(1);
  });

  it("never writes a non-numeric item already on the list back as a TPNB", async () => {
    const { t, calls } = client([
      { body: listBody("shoppingList", [{ id: "Milk", quantity: 1, checked: false }]) },
      { body: listBody("updateShoppingListItem", []) },
    ]);
    await expect(t.lists.addItems(LIST_ID, [{ tpnb: "100000001", quantity: 1 }])).rejects.toThrow(
      /got "Milk"/,
    );
    expect(calls).toHaveLength(1);
  });

  it("does not turn a malformed ID into a numeric TPNB on write-back", async () => {
    const { t, calls } = client([
      { body: listBody("shoppingList", [{ id: " 100000001", quantity: 1 }]) },
    ]);
    await expect(t.lists.addItems(LIST_ID, [{ tpnb: "100000001", quantity: 1 }])).rejects.toThrow(
      /tpnb must be/,
    );
    expect(calls).toHaveLength(1);
  });

  it("never writes when a null-ID line has no readable text", async () => {
    const { t, calls } = client([
      {
        body: listBody("shoppingList", [
          { id: "100000001", quantity: 2, checked: false },
          { id: null, quantity: 1, checked: false },
          { id: null, quantity: 1, checked: true },
        ]),
      },
      { body: listBody("updateShoppingListItem", []) },
    ]);
    const err = await t.lists
      .addItems(LIST_ID, [{ tpnb: "100000002", quantity: 1 }])
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UnidentifiedListItemsError);
    expect(err).toMatchObject({ count: 2 });
    expect(calls.map((c) => c.body[0].operationName)).toEqual(["GetShoppingList"]);
  });

  it("validates additions before reading", async () => {
    const { t, calls } = client([{ body: listBody("shoppingList", []) }]);
    await expect(t.lists.addItems(LIST_ID, [{ tpnb: "100000001", quantity: 0 }])).rejects.toThrow(
      RangeError,
    );
    expect(calls).toHaveLength(0);
  });
});

describe("lists.create / lists.rename", () => {
  it("create sends createShoppingList with an escaped name", async () => {
    const { t, calls } = client([
      {
        body: [
          { data: { createShoppingList: { id: LIST_ID, name: 'Mum\'s "big" shop', items: [] } } },
        ],
      },
    ]);
    const list = await t.lists.create('Mum\'s "big" shop');
    expect(calls[0]!.body[0].query).toContain(
      'createShoppingList(listType: INSTORE, name: "Mum\'s \\"big\\" shop") { id name items { id } }',
    );
    expect(list).toMatchObject({ id: LIST_ID, name: 'Mum\'s "big" shop', items: [] });
  });

  it("create surfaces Tesco's duplicate-name rejection", async () => {
    const { t } = client([
      {
        body: [
          {
            errors: [{ message: "Bad Request: List name duplicated" }],
            data: { createShoppingList: null },
          },
        ],
      },
    ]);
    await expect(t.lists.create("Default list")).rejects.toThrow(/List name duplicated/);
  });

  it("rename sends updateShoppingList and returns { id, name }", async () => {
    const { t, calls } = client([
      { body: [{ data: { updateShoppingList: { id: LIST_ID, name: "Weekly" } } }] },
    ]);
    expect(await t.lists.rename(LIST_ID, "Weekly", "CUSTOM")).toEqual({
      id: LIST_ID,
      name: "Weekly",
    });
    expect(calls[0]!.body[0].query).toContain(
      `updateShoppingList(listType: CUSTOM, listId: "${LIST_ID}", name: "Weekly") { id name }`,
    );
  });
});

// Mocked transport only. The schema declares a ShoppingList result.
const DELETED = { body: [{ data: { deleteShoppingList: { __typename: "ShoppingList" } } }] };

describe("lists.delete", () => {
  it("sends only the delete mutation, with no read first", async () => {
    const { t, calls } = client([DELETED]);
    await expect(t.lists.delete(LIST_ID)).resolves.toBeUndefined();
    await t.lists.delete('a"b', "CUSTOM");
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body[0].operationName).toBe("DeleteShoppingList");
    expect(calls[0]!.body[0].query).toContain(
      `deleteShoppingList(listType: INSTORE, listId: "${LIST_ID}") { __typename }`,
    );
    expect(calls[1]!.body[0].query).toContain('(listType: CUSTOM, listId: "a\\"b")');
  });

  it("validates its arguments before any request", async () => {
    const { t, calls } = client([DELETED]);
    await expect(t.lists.delete(" ")).rejects.toThrow(RangeError);
    await expect(t.lists.delete(LIST_ID, "NOPE" as never)).rejects.toThrow(RangeError);
    expect(calls).toHaveLength(0);
  });

  it("surfaces Tesco's error, and never reports an unconfirmed delete as done", async () => {
    const failed = client([{ body: [{ errors: [{ message: "boom" }], data: null }] }]);
    await expect(failed.t.lists.delete(LIST_ID)).rejects.toThrow(/boom/);
    for (const deleteShoppingList of [null, {}, { __typename: "Unexpected" }]) {
      const empty = client([{ body: [{ data: { deleteShoppingList } }] }]);
      await expect(empty.t.lists.delete(LIST_ID)).rejects.toThrow(/may or may not/);
    }
  });
});

describe("free-text list items (#37)", () => {
  afterEach(() => vi.restoreAllMocks());
  const label = (value: string, checked = false) => ({
    id: null,
    item: { __typename: "ItemTypeString", value },
    quantity: 1,
    checked,
  });

  it("reads the reporter's two labels and tick marks separately from products", async () => {
    const { t } = client([
      { body: listBody("shoppingList", [label("Test1"), label("Test2", true)]) },
    ]);
    expect(await t.lists.read(LIST_ID)).toMatchObject({
      items: [],
      unidentifiedItems: [],
      textItems: [
        { text: "Test1", quantity: 1, checked: false },
        { text: "Test2", quantity: 1, checked: true },
      ],
    });
  });

  it("preserves mixed order, duplicate labels, tick marks and numeric text during an add", async () => {
    const existing = [
      label("100000001", true),
      { id: "100000001", item: { __typename: "ProductType" }, quantity: 2, checked: false },
      label("100000001"),
    ];
    const { t, calls } = client([
      { body: listBody("shoppingList", existing) },
      { body: listBody("updateShoppingListItem", [...existing, label("Milk")]) },
    ]);
    const result = await t.lists.addItems(LIST_ID, [
      { tpnb: "100000001", quantity: 1 },
      { text: "Milk", quantity: 1 },
    ]);
    expect(calls[1]!.body[0].query).toContain(
      'listItems: [{ textValue: "100000001", quantity: 1, checked: true }, ' +
        '{ tpnb: "100000001", quantity: 3, checked: false }, ' +
        '{ textValue: "100000001", quantity: 1, checked: false }, ' +
        '{ textValue: "Milk", quantity: 1, checked: false }]',
    );
    expect(calls[1]!.body[0].query).toContain("... on ItemTypeString { value }");
    expect(result.textItems?.map((i) => i.text)).toEqual(["100000001", "100000001", "Milk"]);
  });

  it("escapes a text label and never sends it as a product identifier", async () => {
    const text = '2" candles \\ "party"\n🎂';
    const { t, calls } = client([
      { body: listBody("updateShoppingListItem", [label(text, true)]) },
    ]);
    await t.lists.setItems(LIST_ID, [{ text, quantity: 2, checked: true }]);
    expect(calls[0]!.body[0].query).toContain(
      `{ textValue: ${JSON.stringify(text)}, quantity: 2, checked: true }`,
    );
    expect(calls[0]!.body[0].query).not.toContain("tpnb:");
  });

  it("warns without retrying if the response omits a duplicate label", async () => {
    const { t, calls } = client([
      { body: listBody("shoppingList", [label("Bread")]) },
      { body: listBody("updateShoppingListItem", [label("Bread")]) },
    ]);
    await expect(t.lists.addItems(LIST_ID, [{ text: "Bread", quantity: 1 }])).rejects.toThrow(
      /Check the app before retrying/,
    );
    expect(calls).toHaveLength(2);
  });

  it("rejects empty, invalid or ambiguous text input before a request", async () => {
    const { t, calls } = client([]);
    for (const item of [
      { text: " " },
      { text: "Milk", tpnb: "123" },
      { text: null },
      { text: "Milk", checked: "yes" },
    ]) {
      await expect(t.lists.addItems(LIST_ID, [{ ...item, quantity: 1 } as never])).rejects.toThrow(
        RangeError,
      );
    }
    expect(calls).toHaveLength(0);
  });

  it("stops before writing on unknown, blank or ambiguous lines and missing item arrays", async () => {
    for (const items of [
      [label("  ")],
      [{ ...label("Milk"), id: "123" }],
      [{ id: null, item: { __typename: "Other", value: "Milk" } }],
      null,
      undefined,
    ]) {
      const { t, calls } = client([{ body: [{ data: { shoppingList: { id: LIST_ID, items } } }] }]);
      await expect(t.lists.addItems(LIST_ID, [{ text: "Bread", quantity: 1 }])).rejects.toThrow(
        BasketeerError,
      );
      expect(calls).toHaveLength(1);
    }
  });

  it("imports multiple CLI labels and pasted Windows lines in one update", async () => {
    const { t, calls } = client([
      { body: listBody("shoppingList", []) },
      {
        body: listBody("updateShoppingListItem", [
          label("Party hats"),
          label("Bread"),
          label("Milk"),
        ]),
      },
    ]);
    vi.spyOn(Basketeer, "resume").mockResolvedValue(t);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    await program.parseAsync(["lists", "add-text", LIST_ID, "Party hats", " Milk\r\n\r\nBread "], {
      from: "user",
    });
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body[0].query).toContain(
      'listItems: [{ textValue: "Party hats", quantity: 1, checked: false }, ' +
        '{ textValue: "Milk", quantity: 1, checked: false }, { textValue: "Bread", quantity: 1, checked: false }]',
    );
    expect(JSON.parse(String(out.mock.calls[0]![0])).textItems[0].text).toBe("Party hats");
  });
});

describe("CLI lists delete", () => {
  afterEach(() => vi.restoreAllMocks());
  const run = (...args: string[]) =>
    program.parseAsync(["lists", "delete", LIST_ID, ...args], { from: "user" });

  // One test, in this order: commander keeps option values between parses.
  it("only warns without --yes, and deletes with it", async () => {
    const { t, calls } = client([DELETED]);
    const resume = vi.spyOn(Basketeer, "resume").mockResolvedValue(t);
    const out = vi.spyOn(process.stdout, "write").mockReturnValue(true);

    await expect(run()).rejects.toThrow(/permanent.*Nothing was deleted.*--yes/);
    expect(resume).not.toHaveBeenCalled();
    expect(calls).toHaveLength(0);

    await run("--yes");
    expect(calls.map((c) => c.body[0].operationName)).toEqual(["DeleteShoppingList"]);
    expect(JSON.parse(String(out.mock.calls[0]![0]))).toMatchObject({ deleted: LIST_ID });
  });
});

describe("MCP list tools", () => {
  const current = { id: LIST_ID, name: "Default list", items: [], raw: { huge: "blob" } };

  async function connect() {
    const writes: unknown[] = [];
    const stub = {
      market: MARKETS.uk,
      lists: {
        read: async () => current,
        setItems: async (_id: string, items: unknown) => {
          writes.push(items);
          return current;
        },
      },
    } as unknown as Basketeer;
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await buildServer(stub).connect(serverTransport);
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(clientTransport);
    const call = async (args: Record<string, unknown>) => {
      const res = (await mcp.callTool({
        name: "basketeer_list_set_items",
        arguments: args,
      })) as unknown as { content: [{ text: string }] };
      if ("isError" in res && res.isError) return { isError: true };
      return JSON.parse(res.content[0].text);
    };
    return { call, writes };
  }

  it("allows text labels in a confirmed MCP replacement and rejects ambiguous inputs", async () => {
    const { call, writes } = await connect();
    const items = [{ text: "Birthday candles", quantity: 1 }];
    const first = await call({ listId: LIST_ID, items });
    expect(first.replacement).toEqual(items);
    expect(writes).toEqual([]);
    await call({ listId: LIST_ID, items, confirm: first.confirmToken });
    expect(writes).toEqual([items]);
    const invalid = await call({
      listId: LIST_ID,
      items: [{ text: "Milk", tpnb: "123", quantity: 1 }],
    });
    expect(invalid.isError).toBe(true);
    expect(writes).toEqual([items]);
  });

  it("basketeer_list_set_items needs a confirmToken before replacing the list", async () => {
    const { call, writes } = await connect();
    const items = [{ tpnb: "100000001", quantity: 1 }];
    const first = await call({ listId: LIST_ID, items });
    expect(first.requiresConfirmation).toBe(true);
    expect(first.current).toMatchObject({ id: LIST_ID });
    expect(first.current.raw).toBeUndefined();
    expect(first.confirmToken).toBe(
      confirmToken(`list-set:INSTORE:${LIST_ID}:${JSON.stringify(items)}`),
    );
    const other = await call({
      listId: LIST_ID,
      items,
      listType: "SHARED",
      confirm: first.confirmToken,
    });
    expect(other.requiresConfirmation).toBe(true);
    expect(writes).toHaveLength(0);

    await call({ listId: LIST_ID, items, confirm: first.confirmToken });
    expect(writes).toEqual([items]);
  });

  it.each([
    ["unreadable", { status: 500, body: [{ errors: [{ message: "internal error" }] }] }],
    ["readable", { body: listBody("shoppingList", []) }],
  ])("basketeer_list_delete confirms first, for a list that is %s", async (state, readResponse) => {
    const { t, calls } = client([readResponse, DELETED]);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await buildServer(t).connect(serverTransport);
    const mcp = new Client({ name: "test", version: "0.0.0" });
    await mcp.connect(clientTransport);
    const call = async (args: Record<string, unknown>) => {
      const res = (await mcp.callTool({
        name: "basketeer_list_delete",
        arguments: { listId: LIST_ID, ...args },
      })) as unknown as { content: [{ text: string }] };
      return JSON.parse(res.content[0].text);
    };

    const first = await call({});
    expect(first.requiresConfirmation).toBe(true);
    if (state === "unreadable") {
      expect(first.current).toBeNull();
      expect(first.readError).toContain("internal error");
    } else expect(first.current).toMatchObject({ id: LIST_ID });
    expect(calls.map((c) => c.body[0].operationName)).toEqual(["GetShoppingList"]);

    expect(await call({ confirm: first.confirmToken })).toEqual({
      deleted: LIST_ID,
      listType: "INSTORE",
    });
    // The confirmed call goes straight to the delete.
    expect(calls.map((c) => c.body[0].operationName)).toEqual([
      "GetShoppingList",
      "DeleteShoppingList",
    ]);
  });
});
