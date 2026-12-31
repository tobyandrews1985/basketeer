#!/usr/bin/env node

/**
 * `basketeer` — a thin CLI over the basketeer SDK.
 *
 * Reads work anonymously; writes (basket / slots / orders / checkout) resume a
 * persisted session via {@link FileTokenStore} and, for `login`, mint one with
 * {@link BrowserAuthBackend}. Results print as JSON to stdout; coded errors go
 * to stderr with a non-zero exit. Per the SDK's ethics ceiling, `checkout` only
 * hands back a payment URL — a human completes payment in a browser.
 *
 * The storefront comes from `--market <code>` or the `TESCO_MARKET` env var
 * (a custom one from `--market-config <file>` or `TESCO_MARKET_CONFIG`)
 * (default `uk`); each market keeps its own session file. `--auth` /
 * `TESCO_AUTH` picks how sessions are renewed (`browser` default, `http`).
 */

import { Command, InvalidArgumentError, Option } from "commander";
import { type AuthBackendKind, createAuthBackend, parseAuthBackendKind } from "./auth/backends.js";
import type { NutritionFilter, ShoppingListType } from "./index.js";
import { Basketeer, BasketeerError, FileTokenStore, SHOPPING_LIST_TYPES } from "./index.js";
import { isMainModule } from "./is-main.js";
import {
  DEFAULT_MARKET,
  loadMarketConfig,
  type Market,
  marketSupportNotice,
  resolveMarket,
} from "./market.js";

/** Pretty-print any JSON-serialisable value to stdout. */
function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

/** commander parser: a non-negative integer, else a usage error. */
export function nonNegativeInt(value: string): number {
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0)
    throw new InvalidArgumentError("must be a non-negative integer");
  return n;
}

/** commander parser: a non-negative number (decimals allowed), else a usage error. */
export function nonNegativeNumber(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) throw new InvalidArgumentError("must be a non-negative number");
  return n;
}

/** commander parser: a finite number > 0 (decimals allowed), else a usage error. */
export function positiveNumber(value: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) throw new InvalidArgumentError("must be a number > 0");
  return n;
}

/** commander parser: a known market code, else a usage error. */
export function marketArg(value: string): Market {
  try {
    return resolveMarket(value);
  } catch (err) {
    throw new InvalidArgumentError((err as Error).message);
  }
}

/** commander parser: a valid custom market file, else a usage error. */
export function marketConfigArg(path: string): Market {
  try {
    return loadMarketConfig(path);
  } catch (err) {
    throw new InvalidArgumentError((err as Error).message);
  }
}

/** commander parser: a known auth backend kind, else a usage error. */
export function authArg(value: string): AuthBackendKind {
  try {
    return parseAuthBackendKind(value);
  } catch (err) {
    throw new InvalidArgumentError((err as Error).message);
  }
}

/** Exported for tests; argv is only parsed when run as a binary. */
export const program = new Command();
program
  .name("basketeer")
  .description("Typed CLI for Tesco grocery automation (basketeer).")
  .addOption(
    new Option("--market <code>", "Tesco storefront: uk, or cz (community-maintained)")
      .env("TESCO_MARKET")
      .argParser(marketArg)
      .default(DEFAULT_MARKET, "uk"),
  )
  .addOption(
    new Option("--market-config <file>", "custom market JSON file (untested, no guarantees)")
      .env("TESCO_MARKET_CONFIG")
      .argParser(marketConfigArg)
      .conflicts("market"),
  )
  .addOption(
    new Option("--auth <backend>", "session renewal: browser (Chrome) or http (browserless)")
      .env("TESCO_AUTH")
      .argParser(authArg)
      .default("browser"),
  )
  .showHelpAfterError()
  .hook("preAction", () => {
    const notice = marketSupportNotice(market());
    if (notice) process.stderr.write(`basketeer: ${notice}\n`);
  });

/** The market selected by `--market-config` or `--market` (or their env vars). */
function market(): Market {
  const { market: builtIn, marketConfig } = program.opts<{
    market: Market;
    marketConfig?: Market;
  }>();
  return marketConfig ?? builtIn;
}

/**
 * Session-persisting options for the selected market. `auth` overrides the
 * `--auth` backend; sign-in always passes `"browser"`, since `--auth` only
 * chooses how an existing session is renewed.
 */
function sessionOptions(auth = program.opts<{ auth: AuthBackendKind }>().auth) {
  const m = market();
  return {
    market: m,
    store: new FileTokenStore({ market: m }),
    authBackend: createAuthBackend(auth, m),
  };
}

/** Resume a persisted session for authenticated commands (refreshing if able). */
function authedClient(): Promise<Basketeer> {
  return Basketeer.resume(sessionOptions());
}

/** Anonymous client for read-only commands (no session required). */
function readClient(): Basketeer {
  return new Basketeer({ market: market() });
}

// --- auth -------------------------------------------------------------------

program
  .command("login")
  .description("Open a real Chrome to sign in, then persist the harvested session.")
  .action(async () => {
    const client = new Basketeer(sessionOptions("browser"));
    const session = await client.login();
    emit({
      ok: true,
      market: client.market.code,
      customerUuid: session.customerUuid,
      expiresAt: session.accessTokenExpiry ?? null,
    });
  });

// --- reads (anonymous) ------------------------------------------------------

program
  .command("search")
  .description("Search the catalogue.")
  .argument("<query>", "search terms")
  .option("--limit <n>", "max results", nonNegativeInt, 10)
  .option(
    "--min-protein <g>",
    "only products with at least this protein per 100g/ml",
    nonNegativeNumber,
  )
  .option("--max-sugar <g>", "only products with at most this sugar per 100g/ml", nonNegativeNumber)
  .option("--sort <field>", "sort hydrated results by a macro (e.g. protein)")
  .option("--hydrate <n>", "max results to fetch nutrition for (default 20)", nonNegativeInt)
  .action(
    async (
      query: string,
      opts: {
        limit: number;
        minProtein?: number;
        maxSugar?: number;
        sort?: string;
        hydrate?: number;
      },
    ) => {
      const usesNutrition = opts.minProtein != null || opts.maxSugar != null || opts.sort != null;
      if (usesNutrition) {
        const where: NutritionFilter = {};
        if (opts.minProtein != null) where.protein = { min: opts.minProtein };
        if (opts.maxSugar != null) where.sugars = { max: opts.maxSugar };
        const sort = opts.sort ? { by: opts.sort, dir: "desc" as const } : undefined;
        emit(
          await readClient().searchByNutrition(query, {
            where,
            sort,
            hydrate: opts.hydrate,
            limit: opts.limit,
          }),
        );
        return;
      }
      emit(await readClient().search(query, { limit: opts.limit }));
    },
  );

program
  .command("product")
  .description(
    "Look up a single product by SKU (tpnc), including ingredients and allergen declarations.",
  )
  .argument("<sku>", "product SKU / tpnc")
  .action(async (sku: string) => {
    emit(await readClient().getProduct(sku));
  });

program
  .command("products")
  .description(
    "Look up up to 15 unique SKUs in one request, including ingredients and allergen declarations.",
  )
  .argument("<skus...>", "product SKUs / tpnc")
  .action(async (skus: string[]) => {
    emit(await readClient().getProducts(skus));
  });

program
  .command("nutrition")
  .argument("<sku>", "product SKU (tpnc)")
  .description("Print normalized nutrition (macros + micros) for a product.")
  .action(async (sku: string) => {
    emit((await readClient().getProduct(sku)).nutrition);
  });

program
  .command("favourites")
  .description("List the customer's favourites (requires a session).")
  .option("--limit <n>", "max results", nonNegativeInt, 50)
  .action(async (opts: { limit: number }) => {
    const client = await authedClient();
    emit(await client.favourites({ limit: opts.limit }));
  });

// --- basket -----------------------------------------------------------------

const basket = program.command("basket").description("Inspect and edit the basket.");

const weightOption = () =>
  new Option(
    "--weight <kg>",
    "chosen size for a product sold at set weights (from quantityRules.catchWeightOptions)",
  ).argParser(positiveNumber);

basket
  .command("get")
  .description("Show the current basket.")
  .action(async () => {
    const client = await authedClient();
    emit(await client.basket.get());
  });

basket
  .command("add")
  .description("Add <qty> (default 1) of a product to the basket (increments the line).")
  .argument("<sku>", "product SKU / tpnc")
  .argument("[qty]", "quantity to add", nonNegativeInt, 1)
  .addOption(weightOption())
  .action(async (sku: string, qty: number, opts: { weight?: number }) => {
    const client = await authedClient();
    emit(await client.basket.add(sku, qty, undefined, opts.weight));
  });

basket
  .command("set")
  .description("Set a basket line to an exact quantity (0 removes it).")
  .argument("<sku>", "product SKU / tpnc")
  .argument("<qty>", "exact quantity", nonNegativeInt)
  .addOption(weightOption())
  .action(async (sku: string, qty: number, opts: { weight?: number }) => {
    const client = await authedClient();
    emit(await client.basket.set(sku, qty, undefined, opts.weight));
  });

basket
  .command("remove")
  .description("Remove a line from the basket.")
  .argument("<sku>", "product SKU / tpnc")
  .action(async (sku: string) => {
    const client = await authedClient();
    emit(await client.basket.remove(sku));
  });

// --- slots ------------------------------------------------------------------

program
  .command("slots")
  .description("List delivery slots (or collection slots with --collection).")
  .option("--collection", "list click-and-collect slots instead of delivery")
  .action(async (opts: { collection?: boolean }) => {
    const client = await authedClient();
    emit(opts.collection ? await client.slots.listCollection() : await client.slots.list());
  });

// --- orders -----------------------------------------------------------------

const orders = program.command("orders").description("Inspect and manage orders.");

orders
  .command("list")
  .description("List upcoming orders.")
  .action(async () => {
    const client = await authedClient();
    emit(await client.orders.list());
  });

orders
  .command("cancel")
  .description("Cancel an order by order number.")
  .argument("<orderNo>", "order number")
  .action(async (orderNo: string) => {
    const client = await authedClient();
    await client.orders.cancel(orderNo);
    emit({ ok: true, cancelled: orderNo });
  });

orders
  .command("reorder")
  .description("Re-add the last delivered order's items to the basket.")
  .action(async () => {
    const client = await authedClient();
    const last = await client.orders.lastFulfilled();
    if (!last) {
      emit({ ok: false, reason: "no previous fulfilled order" });
      return;
    }
    const items = last.items
      .filter((it) => it.productId)
      .map((it) => ({ id: it.productId!, newValue: it.quantity, newUnitChoice: it.unit ?? "pcs" }));
    const { basket, rejected, unavailable } = await client.basket.update(items);
    emit({
      ok: !rejected.length && !unavailable.length,
      reorderedFrom: last.orderNo,
      lines: items.length,
      rejected,
      unavailable,
      basket,
    });
  });

// --- shopping lists ---------------------------------------------------------

const lists = program
  .command("lists")
  .description("Tesco shopping lists (the app's in-store list is INSTORE 'Default list').");

const listTypeOption = () =>
  new Option("--type <listType>", "list kind")
    .choices(SHOPPING_LIST_TYPES)
    .default("INSTORE" as ShoppingListType);

lists
  .command("get")
  .description("List the account's shopping lists.")
  .addOption(listTypeOption())
  .action(async (opts: { type: ShoppingListType }) => {
    const client = await authedClient();
    emit(await client.lists.get(opts.type));
  });

lists
  .command("read")
  .description("Show products and free-text items on one list.")
  .argument("<listId>", "list id from `lists get`")
  .addOption(listTypeOption())
  .action(async (listId: string, opts: { type: ShoppingListType }) => {
    const client = await authedClient();
    emit(await client.lists.read(listId, opts.type));
  });

lists
  .command("add")
  .description("Add a product to a list, keeping what is already on it.")
  .argument("<listId>", "list id from `lists get`")
  .argument("<tpnb>", "product TPNB (not the tpnc sku)")
  .argument("[qty]", "quantity to add", positiveNumber, 1)
  .addOption(listTypeOption())
  .action(async (listId: string, tpnb: string, qty: number, opts: { type: ShoppingListType }) => {
    const client = await authedClient();
    emit(await client.lists.addItems(listId, [{ tpnb, quantity: qty }], opts.type));
  });

lists
  .command("add-text")
  .description(
    "Append free-text items without product matching. Quote each label or paste a quoted multiline list.",
  )
  .argument("<listId>", "list id from `lists get`")
  .argument("<text...>", "one label per argument or line")
  .addOption(listTypeOption())
  .action(async (listId: string, labels: string[], opts: { type: ShoppingListType }) => {
    const items = labels
      .flatMap((label) => label.split(/\r?\n/))
      .map((line) => line.trim())
      .filter(Boolean)
      .map((text) => ({ text, quantity: 1 }));
    if (!items.length) throw new RangeError("Supply at least one non-empty label");
    const client = await authedClient();
    emit(await client.lists.addItems(listId, items, opts.type));
  });

lists
  .command("create")
  .description("Create an empty list (names must be unique).")
  .argument("<name>", "list name")
  .addOption(listTypeOption())
  .action(async (name: string, opts: { type: ShoppingListType }) => {
    const client = await authedClient();
    emit(await client.lists.create(name, opts.type));
  });

lists
  .command("rename")
  .description("Rename a list.")
  .argument("<listId>", "list id from `lists get`")
  .argument("<name>", "new name")
  .addOption(listTypeOption())
  .action(async (listId: string, name: string, opts: { type: ShoppingListType }) => {
    const client = await authedClient();
    emit(await client.lists.rename(listId, name, opts.type));
  });

const LIST_DELETE_WARNING =
  "Deleting a list is permanent and is meant only for a list Tesco can no longer read. " +
  'It has left the app\'s "Default list" unreadable for about 1.5 hours.';

lists
  .command("delete")
  .description(`RECOVERY ONLY: permanently delete a list. ${LIST_DELETE_WARNING}`)
  .argument("<listId>", "id of the broken list (it is not read first)")
  .option("--yes", "confirm the permanent delete; without it nothing is sent")
  .addOption(listTypeOption())
  .action(async (listId: string, opts: { yes?: boolean; type: ShoppingListType }) => {
    if (!opts.yes)
      throw new Error(
        `${LIST_DELETE_WARNING} Nothing was deleted. ` +
          `To delete ${opts.type} list ${listId}, run the command again with --yes.`,
      );
    const client = await authedClient();
    await client.lists.delete(listId, opts.type);
    emit({
      deleted: listId,
      listType: opts.type,
      note: "Open the in-store list in the Tesco app so it creates a new one. It may be unreadable for a while.",
    });
  });

// --- checkout ---------------------------------------------------------------

program
  .command("checkout")
  .description("Prepare checkout and print the payment URL (a human completes payment).")
  .action(async () => {
    const client = await authedClient();
    const { basket: cart, url } = await client.checkout();
    emit({
      basket: cart,
      paymentUrl: url,
      note: "Payment is browser-bound (3-D Secure). Open paymentUrl and complete payment yourself — the CLI never pays.",
    });
  });

// --- entrypoint -------------------------------------------------------------

// Only parse argv when run as a binary, so the module is importable (tests).
if (isMainModule(import.meta.url)) {
  program.parseAsync().catch((err: unknown) => {
    const name = err instanceof BasketeerError ? err.name : "Error";
    const message = err instanceof Error ? err.message : String(err);
    process.stderr.write(`${name}: ${message}\n`);
    process.exit(1);
  });
}
