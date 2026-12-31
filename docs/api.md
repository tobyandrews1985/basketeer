# basketeer — API reference

The full surface. For the pitch, quick start, and how it works, see the [README](../README.md).

## Capabilities

| Area | API | Auth | Notes |
| --- | --- | --- | --- |
| Product | `getProduct(sku)` → `Product` | anon | `sku` is the Tesco `tpnc`. Throws `NotFoundError`. |
| Search | `search(q, { limit?, page? })` → `SearchPage` | anon | `{ results, page, pageSize, hasMore }`. |
| Browse | `browseCategory(facet, opts)` → `SearchPage` | anon | Build `facet` with `categoryFacet("Fresh Food")`. |
| Favourites | `favourites(opts)` → `SearchPage` | authed | "My usuals". |
| Nutrition search | `searchByNutrition(q, opts)` → `{ results, hydrated, failed, hasMore }` | anon | Keyword search then bounded hydration + filter. See [Nutrition](#nutrition). |
| Basket | `basket.get / add / set / remove` → `Basket` | authed | `add(sku, quantity?, unit?, catchWeight?)` increments; `set(sku, quantity, unit?, catchWeight?)` is exact (0 removes). See [Products sold at set weights](#products-sold-at-set-weights). |
| Basket (batch) | `basket.update(items, orderId?)` → `BasketUpdateResult` | authed | `{ basket, rejected, unavailable }` — line failures reported, not thrown. |
| Delivery slots | `slots.list({ start?, end?, type? })` → `Slot[]` | authed | Default window today..+6 days. |
| Collection slots | `slots.listCollection(opts)` → `Slot[]` | authed | Click-and-collect. |
| Book / release | `slots.book(id)` / `slots.release(id)` → `BookedSlot` | authed | Held until `reservationExpiry`. |
| Orders | `orders.list(opts)` → `Order[]` | authed | Upcoming orders + amend window. |
| Order history | `orders.history({ offset?, limit?, contexts? })` → `OrderHistoryPage` | authed | Completed orders, newest first. Offset-paged and **live** — see [Order history](#order-history). |
| Amend | `orders.amend(no)` → `Amendment` | authed | Scoped handle: `.set / .remove / .discard`. |
| Discard amend | `orders.discardAmend(no)` | authed | Abandon an open amendment without its handle (e.g. after a restart). |
| Cancel | `orders.cancel(no)` | authed | Before the cutoff. |
| Reorder | `orders.lastFulfilled()` → `Order \| null` | authed | Last delivered shop. |
| Shopping lists | `lists.get / read / addItems / setItems / create / rename / delete` | authed | The app's lists (in-store "Default list"), with products and free-text labels. `setItems` **replaces the whole list**; `delete` is for recovery only. See [Shopping lists](#shopping-lists). |
| Checkout | `checkout()` → `{ basket, url }` | authed | **Stops at the payment URL. Never pays.** |

## Product images

`Product` and `SearchResult` include `imageUrl: string | null`, populated from Tesco's `defaultImageUrl` when it is present. Search-like APIs (`search`, `browseCategory`, and `favourites`) return this field without requiring a separate product lookup.

`Product`, `SearchResult`, and `BasketLine` also include `available: boolean | null` (Tesco's `isForSale`). Availability is **slot-specific**: anonymous reads report the optimistic national answer, while reads on a session bound to a booked slot report the real per-store answer — the same SKU can come back `available: true` anonymously and `false` once a slot is attached. `basket.add`/`set` reject unavailable lines with `ItemUnavailableError` (see Errors); the batch `basket.update` rolls them back too, but reports them on `BasketUpdateResult.unavailable` instead of throwing, because a batch can partly succeed. Cleanup rejections are included in `rejected`; `basket` always reflects the returned post-cleanup state, even if an unavailable line remains.

```ts
import { Basketeer, resizeImageUrl } from "basketeer";

const client = new Basketeer();
const { results } = await client.search("red peppers", { limit: 1 });
const thumbnail = resizeImageUrl(results[0]?.imageUrl ?? null, { width: 135, height: 135 });
```

Tesco image URLs usually include `h` and `w` query parameters. `resizeImageUrl(url, { width, height })` returns a copy with those dimensions set, preserves unrelated query parameters, returns `null` for a null input, and throws `RangeError` for non-positive or non-integer dimensions.

## Catalogue Models

`Product` and `SearchResult` include `quantityRules`, Tesco's product type, weight, increment, bulk-buy, and catch-weight metadata. Ordinary fixed products commonly return zero weights/increments and an empty `catchWeightOptions` array; catch-weight products can return non-zero `averageWeight`, `minWeight`, `maxWeight`, `increment`, and selectable `{ price, weight, default }` options. Missing or malformed scalar values are exposed as `null`.

### Products sold at set weights

Some products, such as meat joints, have `quantityRules.productType` `"CatchWeightProducts"` and are sold at a few fixed sizes. Pass the chosen size as `catchWeight`, and keep `quantity` as the number of pieces:

```ts
const joint = await client.getProduct("259541778");
const size = joint.quantityRules.catchWeightOptions.find((o) => o.default);
if (size) await client.basket.set(joint.sku, 1, "pcs", size.weight);
```

`basket.add` takes the same argument, `basket.update` items take a `catchWeight` field, the MCP tool `basketeer_basket_set` takes `weight`, and the CLI's `basket add`/`basket set` take `--weight <kg>`. Without it Tesco reports no error but adds nothing, so `add`/`set` throw `LineRejectedError`. `add` sends `catchWeight` with the line's new total quantity; use `set` to change the size of an existing line. `BasketLine.weight` is the weight Tesco returns for the line, or `null`.

## Ingredients and allergen declarations

`getProduct(sku)` and `getProducts(skus)` expose `ingredients: string[] | null`
and `allergens: { name: string; values: string[] }[] | null`. The CLI returns
these on `product <sku>` and `products <sku...>` (up to 15 unique SKUs per request).
MCP `basketeer_product` returns these fields in its full output;
`basketeer_search_by_nutrition` also supports selecting them through `select`.
Ordinary search results are not hydrated; use their SKUs for the batched detail
lookup. Match batch results by SKU, not position: duplicates and missing products
are omitted. Use product detail lookups for exhaustive dietary filtering rather
than nutrition search, which applies its own nutrition filters.

```sh
basketeer products 254946995 282822189 | jq '.[] | {sku, title, ingredients, allergens}'
```

Tesco can place precautionary wording such as "May contain milk" in a group named
`Other Allergen Info`, not just `May Contain`. Preserve and inspect every group's
values. Ingredient strings retain Tesco's HTML emphasis and grouping; do not treat
the comma-separated fragments as a normalized allergen taxonomy.

Missing or malformed data is `null`, not an empty safe list. Even a returned `[]`
only means no declarations were supplied, not that a product is allergen-free.
This output does not certify suitability or infer gluten/dairy-free status.
Check the current package label before consumption; formulations and online data
can differ. Future substitutions must be checked separately.

The two fields are optional and nullable on the public `Product` interface, so
existing hand-written values and fixtures can omit them. The parser still always
emits both fields, using `null` for absent or malformed source data. Consumers
must treat either `undefined` or `null` as unknown, not as an allergen-free claim.

## Nutrition

### Types

| Type | Fields | Notes |
| --- | --- | --- |
| `Nutrition` | `basis`, `macros`, `micros`, `raw` | `null` if Tesco returned no rows or they were unparseable. |
| `Macros` | `energyKcal`, `energyKj`, `protein`, `fat`, `saturates`, `carbs`, `sugars`, `fibre`, `salt` | All `number \| null` (g or kcal/kJ). |
| `Micronutrient` | `name`, `amount`, `unit`, `nrvPercent` | One entry per on-pack micronutrient row. |
| `NutritionBasis` | `"per_100g" \| "per_100ml" \| "per_serving" \| "unknown"` | Detected from the table header. |

`Product.macros` is a convenience mirror of `product.nutrition?.macros ?? null`.

### `searchByNutrition(query, opts)`

```ts
client.searchByNutrition(query: string, opts?: {
  where?:   NutritionFilter;   // macro/micro range constraints
  sort?:    NutritionSort;     // { by: MacroFilterKey | microName, dir?: "asc" | "desc" }
  hydrate?: number;            // max candidates to fetch nutrition for (default 20)
  limit?:   number;            // trim final results list
}) => Promise<{ results: Product[]; hydrated: number; failed: number; hasMore: boolean }>
```

Runs a keyword search, fetches nutrition for the top `hydrate` results (one throttled product call each), then applies `filterByNutrition` locally. `hydrated` is the number of products successfully fetched; `failed` is how many candidates whose detail fetch returned **not-found** (e.g. a discontinued/regional SKU that 404s) and were soft-skipped. A genuine error — rate-limit, bad key, expired auth, or transport — still propagates and rejects the whole call, rather than being silently counted as a `failed`. `hasMore` is true when the catalogue had more keyword matches than were hydrated.

> This filters *within* a search result — it does not scan the whole catalogue. Cost is bounded by `hydrate` (default 20).

### Pure utilities (named exports)

| Export | Signature | Notes |
| --- | --- | --- |
| `parseNutrition` | `(rows: unknown[]) => Nutrition \| null` | Normalizes raw Tesco nutrition rows. Returns `null` for empty or unparseable input. |
| `filterByNutrition` | `(products: Product[], opts: { where?, sort?, basis? }) => Product[]` | Pure filter + sort. Drops products with no nutrition when `where` or `sort` is given. |
| `resizeImageUrl` | `(imageUrl: string \| null, size: { width: number; height: number }) => string \| null` | Sets Tesco image `w`/`h` query params for thumbnails or larger packshots. |

### CLI

```bash
basketeer nutrition <sku>
# Prints the normalized Nutrition object (macros + micros) for a product.

basketeer search "<query>" --min-protein <g> --max-sugar <g> --sort <field> --hydrate <n>
# Nutrition-filtered search. Branches into searchByNutrition when any nutrition flag is set.
```

### MCP tools

| Tool | Input | Notes |
| --- | --- | --- |
| `basketeer_nutrition` | `{ sku: string }` | Returns the `Nutrition` object for a product. |
| `basketeer_search_by_nutrition` | `{ query, minProtein?, maxSugar?, sortBy?, hydrate?, limit? }` | Nutrition-filtered search. Returns `{ results, hydrated, failed, hasMore }`. |

## Order history

`orders.history()` pages through completed (previous) grocery orders, newest first, using Tesco's server-side `count`/`offset`. Tesco exposes **no** cursor, total, date filter, or has-next-page signal, so the API models exactly what exists:

- `limit` (default 25, max `MAX_HISTORY_PAGE_SIZE` = 100 — Basketeer's policy cap, not a discovered Tesco limit) maps to Tesco `count`; `offset` advances through the results.
- A **full** page returns `nextOffset` (= `offset + orders.length`); a **short or empty** page returns `nextOffset: null` and is terminal. A non-null `nextOffset` only means *another request is needed to know* — when the total is an exact multiple of `limit`, the final page is empty.
- Offsets index a **live** result set, not a snapshot: a newly completed order shifts every later offset, so pages can overlap. Deduplicate by `order.id` and keep the offset only for the duration of one traversal.

```ts
// One-pass traversal: dedupe by id, never keep the offset beyond the loop.
const seen = new Set<string>();
for (let offset: number | null = 0; offset !== null; ) {
  const page = await client.orders.history({ offset });
  for (const o of page.orders) {
    if (seen.has(o.id)) continue; // pages can overlap — the result set is live
    seen.add(o.id);
    console.log(o.orderNo, o.slot?.start, o.totalPrice);
  }
  offset = page.nextOffset;
}
```

**Incremental sync.** A stored offset is *not* a valid cross-run checkpoint. Persist order IDs and sync timestamps instead, and restart every sync at offset 0:

1. Fetch newest-first pages with a fixed `limit`, upserting by `order.id`.
2. Stop once a complete page contains only IDs already stored by a previous successful sync (require two such pages for a wider overlap window).
3. Cap pages per run and report an incomplete sync if the cap is hit.
4. Periodically do a full pass — an older order can change or disappear beyond the overlap window.

This is a client-side heuristic, not a Tesco "orders after" facility. Custom `contexts` (e.g. other order types or statuses) are forwarded unchanged; the default is `PREVIOUS_ORDER_CONTEXTS` (`GROCERY` / `Previous`).

## Shopping lists

`client.lists` reads and writes the account's Tesco shopping lists — the lists in the Tesco app, separate from the online basket. These operations use Tesco’s reverse-engineered GraphQL API.

- **The app's in-store list** is the `INSTORE` list named `"Default list"` (`DEFAULT_SHOPPING_LIST_NAME`). The other kinds are `SHARED` and `CUSTOM` (`SHOPPING_LIST_TYPES`). Every op defaults to `INSTORE`.
- **Lists belong to the account.** `getShoppingLists` accepts a `locationUuid` (passed through by `lists.get`), but it appears to be ignored: every `locationUuid` tried returned the same lists. If `lists.get()` returns nothing, open the in-store list in the Tesco app once so it creates one.
- **Products are keyed by TPNB**, not the tpnc `sku` used by the basket. Get it from `Product.tpnb` / `SearchResult.tpnb`. `checked` (ticked off in the app) can be `null` on older lists.
- **Free-text items** appear in `textItems` as `{ text, quantity, checked }`. Product lines stay in `items`. Use exactly one of `text` or `tpnb` in each input. Text must contain a non-whitespace character.
- **Unidentified items** have no usable product ID or text, or conflicting identifiers. `lists.addItems` throws `UnidentifiedListItemsError` before writing if any are present. `lists.setItems` removes them.

The read selection uses `item { ... on ItemTypeString { value } }`. A text input sends `textValue` in `ShoppingListItems` and omits `tpnb`. [Live testing](https://github.com/tobyandrews1985/basketeer/issues/37#issuecomment-8254320360) confirmed that the CLI reads labels and tick marks from the app and appends new labels while preserving existing entries. Display on handheld scanners remains unverified. If the write response omits a submitted label, the SDK throws `BasketeerError`. Check the app before retrying because the list may already have changed.

```ts
const lists = await client.lists.get();                         // [{ id, name }]
const list = lists.find((l) => l.name === DEFAULT_SHOPPING_LIST_NAME);
const { items, textItems } = await client.lists.read(list!.id);

// Add multiple labels and products in one read and one write.
await client.lists.addItems(list!.id, [
  { text: "Birthday candles", quantity: 1 },
  { tpnb: "100000001", quantity: 2 },
]);

// DANGER: replaces the WHOLE list. Anything not sent is removed; [] clears it.
await client.lists.setItems(list!.id, [{ tpnb: "100000001", quantity: 1, checked: false }]);

await client.lists.create("Party");                               // duplicate names are rejected
await client.lists.rename(list!.id, "Weekly shop");
```

| API | Returns | Notes |
| --- | --- | --- |
| `lists.get(listType?, { locationUuid?, page?, limit?, offset? })` | `ShoppingListSummary[]` | `getShoppingLists`. `locationUuid` is accepted but appears to be ignored. The plain `shoppingLists` field always returns null; it is not used. |
| `lists.read(listId, listType?)` | `ShoppingList` | Throws `NotFoundError` when Tesco returns no list. |
| `lists.setItems(listId, items, listType?)` | `ShoppingList` | `updateShoppingListItem`. **Replaces the whole list**, including any `unidentifiedItems`. `checked` defaults to `false`. |
| `lists.addItems(listId, items, listType?)` | `ShoppingList` | Two requests: read, `mergeShoppingListItems`, then `setItems`. If the read fails, or the list has `unidentifiedItems`, nothing is written. Not safe under concurrent edits. |
| `lists.create(name, listType?)` | `ShoppingList` | Throws `GraphQLRequestError` ("List name duplicated") for an existing name. |
| `lists.rename(listId, name, listType?)` | `ShoppingListSummary` | `updateShoppingList`. |
| `lists.delete(listId, listType?)` | `void` | `deleteShoppingList`. **Permanent; recovery only.** See [Deleting a broken list](#deleting-a-broken-list). |
| `mergeShoppingListItems(current, additions)` | `ShoppingListLineInput[]` | Preserves existing line order. An unticked product increments and a ticked product resets. Text lines always append, including duplicates. Pass both product and text lines if using the helper directly. |

TPNBs must be strings of digits. Tesco accepts other values, but writing one (`"Milk"`) is suspected of making a list unreadable, so `setItems` and `addItems` throw `RangeError` before writing. That includes a non-numeric item `addItems` finds already on the list.

Quantities are finite numbers `> 0` (Tesco's field is a `Float`). The client sends arguments as escaped GraphQL literals.

### Deleting a broken list

`lists.delete(listId, listType?)` is a recovery tool for a list that fails every read with HTTP 500 `vnd.tesco.product-list.internal.error`. **It is permanent and can cause the same problem it fixes:** in testing, deleting a list left the account's app "Default list" unreadable (the app showed a blank list) for about 1.5 hours. Renaming, clearing, and rewriting the broken list did not fix it; only deleting it and letting the app create a new one did. To empty a working list, use `setItems(listId, [])`.

It sends only the delete and never reads the list first, so it works while `lists.get()` and `lists.read()` fail, as long as you already have the list id. Afterwards, open the in-store list in the Tesco app so it creates a new one.

> Tesco’s schema declares a `ShoppingList` result. The client requests only `__typename` so Tesco can skip loading the list items. If the result is missing or has an unexpected type, the client throws `BasketeerError`. Check the app before retrying because the deletion may have succeeded. [One user](https://github.com/tobyandrews1985/basketeer/issues/37#issuecomment-8254320360) reported that Tesco recreated their default list within minutes of deleting a corrupted list. Recovery times can vary.

### Store stock (not wrapped)

Probing also found a stock field on products. It is documented here but not wrapped, because it does **not** give in-store stock:

```graphql
product(tpnc: "…") {
  availability {
    ... on SelectedStoreProductAvailabilityType { status quantity location { stores { __typename } } }
  }
}
```

`status` is `IN_STOCK` or `OUT_OF_STOCK`; the union also has a `RewardsProductAvailabilityType` member.

- **It reports the account's online fulfilment store**, not the store the app uses for its in-store list. To see which store that is, read `basket { storeId locationUuid }` or `profile { storeId locationUuid }` (both return the same store). Where the delivery store is a bigger store than the shopper's local one, this says `IN_STOCK` for items the app shows as out of stock or "not stocked at this store".
- **Another store can't be selected.** No argument on `product`, `availability` or `location` picks a store. Sending a different store's id or `locationUuid` in request headers (`storeid`, `store-id`, `x-store-id`, `location-uuid`, `locationuuid`) changes nothing, and `location.stores` always comes back empty.
- Store numbers (`storeId`) are the same numbers as the `bID` values on tesco.com's store locator.

In short, per-store (in-store) stock is not available through `xapi`.

### CLI

```bash
basketeer lists get                        # --type INSTORE|SHARED|CUSTOM (default INSTORE)
basketeer lists read <listId>
basketeer lists add <listId> <tpnb> [qty]  # read → merge → write
basketeer lists add-text <listId> "Milk" "Birthday candles"
basketeer lists create <name>
basketeer lists rename <listId> <name>
basketeer lists delete <listId> --yes      # RECOVERY ONLY, permanent; without --yes it only warns
```

`add-text` accepts one or more quoted arguments or a single quoted multiline list. It trims each line, skips blank lines, and appends each label with quantity 1 in a single update. Running it twice appends the same labels twice.

There is no CLI command for `setItems`, because it replaces the whole list.

### MCP tools

| Tool | Input | Notes |
| --- | --- | --- |
| `basketeer_lists_get` | `{ listType? }` | Read-only. |
| `basketeer_list_read` | `{ listId, listType? }` | Read-only. |
| `basketeer_list_add_items` | `{ listId, items: [{ tpnb or text, quantity, checked? }], listType? }` | Read → merge → write. Refuses a list with `unidentifiedItems`. |
| `basketeer_list_set_items` | `{ listId, items, listType?, confirm? }` | Replaces the whole list. Two-step confirm token; the first call previews the current list. |
| `basketeer_list_delete` | `{ listId, listType?, confirm? }` | Recovery only, permanent. Two-step confirm token; still works when the list cannot be read. |

## Markets

`new Basketeer({ market })` takes a built-in code (`"uk"` default, `"cz"`, experimental and community-maintained) or a custom `Market` (untested, no guarantees); `client.market` exposes the resolved one. Exports:

- `MARKETS`, `DEFAULT_MARKET`, `resolveMarket(codeOrMarket)` (throws `RangeError` on an unknown code), `isMarketCode(code)`.
- `parseMarketConfig(value)` and `loadMarketConfig(path)` validate a custom market (throw `RangeError`); `marketFromEnv(env)` reads `TESCO_MARKET` or `TESCO_MARKET_CONFIG`; `marketSupportNotice(market)` returns the caveat for a market that is not `official`.
- URL builders: `groceriesUrl(market)`, `loginUrl(market)`, `refreshUrl(market)`, `checkoutUrl(market)`; `isMarketCookieDomain(market, domain)` for custom backends. `CHECKOUT_URL` is the UK checkout URL and is deprecated in favour of `checkoutUrl(market)` / `checkout().url`.
- `BrowserAuthBackend({ market })` signs in and refreshes on the market's hosts with its locale and time zone. `AuthBackend.market` is optional; when set, a client for another market throws `MarketMismatchError` at construction, before any sign-in.
- `sessionFromCookies(cookies, { market })` drops cookies whose `domain` belongs to another market and stamps `session.market`; `new FileTokenStore({ market })` (or `defaultSessionPath(market)`) gives each non-UK market its own session file.
- A `Session` whose `market` differs from the client's is rejected with `MarketMismatchError` (constructor, `TokenStore` load, or `setSession`). Unstamped sessions are accepted; the first token refresh stamps them with the client's market.
- `HttpAuthBackend({ market })` renews a session over plain HTTP by replaying its cookies to `refreshUrl(market)` (verified on `cz`; the UK rejects it). `login()` is unsupported. The CLI (`--auth`) and MCP server read `TESCO_AUTH=browser|http`.
- `slots.list` default dates (today … +6 days) are calendar days in `market.timeZone`.

## Auth: where the browser runs

The library hard-depends on no browser. It just needs a `Session`. You decide where, and whether, a browser runs:

| Your host | Browser runs… | Use |
| --- | --- | --- |
| Desktop / Electron / CLI / self-hosted | the user's machine | `BrowserAuthBackend` (local Playwright) |
| Long-running container | real Chrome under Xvfb (no monitor) | `BrowserAuthBackend` + Xvfb |
| Serverless / cloud agent | a hosted browser on a **residential** IP | a custom `AuthBackend`, or bring your own session |
| You harvest the session yourself | wherever you like | `sessionFromCookies(cookies)` |
| Headless host, Czech storefront | nowhere after the first sign-in | `HttpAuthBackend({ market: "cz" })` renews over plain HTTP (`TESCO_AUTH=http`) |

Implement your own backend with the two-method `AuthBackend` (`login`, `refresh`) and three-method `TokenStore` (`load`, `save`, `clear`). `FileTokenStore` and `MemoryTokenStore` ship in the box.

> **Serverless note.** A serverless function can't hold a browser, and Tesco's Akamai blocks sign-in from **datacenter** IPs, so a hosted browser needs a **residential** egress. Off-the-shelf managed-browser proxies (Browserbase and similar) are also commonly blocked for supermarket domains. The dependable pattern is a browser on a residential connection you control (a home server, a Pi, the user's device), with the pure-HTTP data plane running anywhere.

## Errors

Everything thrown is a `BasketeerError` subclass:

- `NotFoundError` — `getProduct` for an unknown SKU; `lists.read` / `lists.addItems` when Tesco returns no list.
- `ApiKeyError` — the public `x-apikey` was rejected (`403 "Invalid Client"`). It rotates ~monthly; set `TESCO_API_KEY` or pass `{ apiKey }`. Never retryable.
- `RateLimitedError` — `429`/`403`. The client stops rather than retry-storming; back off.
- `AuthExpiredError` — the session couldn't be refreshed; re-authenticate.
- `MarketMismatchError` — the session was minted on another market than the client's. Configuration error, never retryable.
- `LineRejectedError` — Tesco rejected the line passed to `basket.add`/`set`/`remove` (never assume a write succeeded). `add`/`set` also throw it when Tesco reports no error but the line is missing from the returned basket. A line present at a lower quantity than requested does not throw, since Tesco may have applied a purchase limit: check the returned `quantity`. The batch `basket.update` reports rejections on `.rejected` instead.
- `ItemUnavailableError` — the SKU passed to `basket.add`/`set` is unavailable for the basket's slot/store (`isForSale` false). Tesco accepts it silently then drops it at checkout, so the client rolls the line back and throws this; affected SKUs are on `.skus`. The batch `basket.update` reports these on `.unavailable` instead.
- `UnidentifiedListItemsError` — `lists.addItems` found lines it could not safely identify. Nothing was changed; `.count` says how many.
- `GraphQLRequestError` — a non-auth GraphQL error (full detail on `.errors`; the message is scrubbed).
