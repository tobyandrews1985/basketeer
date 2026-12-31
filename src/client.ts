import type { AuthBackend, Credentials } from "./auth/types.js";
import {
  BasketeerError,
  GraphQLRequestError,
  ItemUnavailableError,
  LineRejectedError,
  MarketMismatchError,
  NotFoundError,
  UnidentifiedListItemsError,
} from "./errors.js";
import { GraphQLTransport } from "./graphql.js";
import { checkoutUrl, type Market, type MarketCode, resolveMarket } from "./market.js";
import type {
  Basket,
  BasketUpdateResult,
  BookedSlot,
  NutritionFilter,
  NutritionSort,
  Order,
  OrderHistoryPage,
  Product,
  SearchPage,
  SearchResult,
  Session,
  ShoppingList,
  ShoppingListLineInput,
  ShoppingListSummary,
  ShoppingListType,
  Slot,
} from "./models.js";
import { filterByNutrition } from "./nutrition.js";
import {
  FULFILMENT_TYPE,
  type FulfilmentType,
  MFE,
  type OrderContext,
  PENDING_ORDER_CONTEXTS,
  PREVIOUS_ORDER_CONTEXTS,
  SHOPPING_LIST_TYPES,
} from "./operations.js";
import {
  isoDate,
  mergeShoppingListItems,
  parseBasket,
  parseBookedSlot,
  parseOrder,
  parseProduct,
  parseProductNode,
  parseShoppingList,
  parseShoppingLists,
  parseShoppingListWithLines,
  parseSlot,
  type Raw,
} from "./parsers.js";
import {
  AMEND_ORDER,
  CANCEL_AMEND,
  CANCEL_ORDER,
  COLLECTION_SLOTS,
  createShoppingListQuery,
  DELIVERY_SLOTS,
  deleteShoppingListQuery,
  FULFILMENT,
  GET_BASKET,
  GET_CATEGORY_PRODUCTS,
  GET_FAVOURITES,
  GET_LAST_FULFILLED_ORDER,
  GET_ORDER_HISTORY,
  GET_PRODUCT,
  GET_UPCOMING_ORDERS,
  getProductsQuery,
  getShoppingListQuery,
  getShoppingListsQuery,
  renameShoppingListQuery,
  SEARCH,
  UPDATE_BASKET,
  updateShoppingListItemQuery,
} from "./queries.js";
import { SessionManager } from "./session-manager.js";
import type { TokenStore } from "./store/types.js";

export interface BasketeerOptions {
  /**
   * Tesco storefront: a built-in market code (`"uk"`, `"cz"`) or a custom
   * {@link Market}. Default `"uk"`. Sessions are market-scoped.
   */
  market?: MarketCode | Market;
  /** A ready-made session (e.g. harvested elsewhere). */
  session?: Session | null;
  /** Persists/loads the session. */
  store?: TokenStore;
  /** Mints/renews sessions (browser-driven in v1). */
  authBackend?: AuthBackend;
  /** Override the public api key (it rotates ~monthly). */
  apiKey?: string;
  /** Min gap between requests, ms. Default 1000 (polite). */
  throttleMs?: number;
  /** Injected for tests; defaults to global fetch. */
  fetchImpl?: typeof fetch;
}

/** Tesco's observed maximum number of aliased product fields in one operation. */
export const MAX_PRODUCT_BATCH_SIZE = 15;

/** Basketeer's policy cap on `orders.history` page size — not a discovered Tesco limit. */
export const MAX_HISTORY_PAGE_SIZE = 100;

/** A raw basket line input for the low-level `basket.update`. */
export interface BasketItemInput {
  id: string;
  newValue: number;
  newUnitChoice?: string;
  /**
   * Chosen size in kg for a product sold at set weights (`productType`
   * `"CatchWeightProducts"`), from `quantityRules.catchWeightOptions[].weight`.
   * `newValue` stays the number of pieces. Tesco silently ignores a new line for
   * such a product when this is missing.
   */
  catchWeight?: number;
  adjustment?: boolean;
  substitutionOption?: string;
}

/** Guard for numeric SDK inputs. Throws `RangeError` for non-integer or out-of-range values. */
function reqInt(v: number | undefined, name: string, min: number): void {
  if (v === undefined) return;
  if (!Number.isInteger(v) || v < min) throw new RangeError(`${name} must be an integer >= ${min}`);
}

/**
 * Guard for a basket-line quantity (the low-level `basket.update` escape hatch).
 * Rejects negative, NaN, and Infinity; allows fractional values for weight-priced
 * lines. `JSON.stringify(NaN)` → `null`, which Tesco would silently misread.
 */
function reqQty(v: number, name: string): void {
  if (!Number.isFinite(v) || v < 0) throw new RangeError(`${name} must be a finite number >= 0`);
}

/** Guard for an optional catch weight: finite and > 0, for the same reason as {@link reqQty}. */
function reqCatchWeight(v: number | undefined): void {
  if (v !== undefined && (!Number.isFinite(v) || v <= 0))
    throw new RangeError("catchWeight must be a finite number > 0");
}

function reqListType(v: string): void {
  if (!(SHOPPING_LIST_TYPES as readonly string[]).includes(v))
    throw new RangeError(`listType must be one of ${SHOPPING_LIST_TYPES.join(", ")}`);
}

function reqNonEmpty(v: string, name: string): void {
  if (typeof v !== "string" || v.trim() === "")
    throw new RangeError(`${name} must be a non-empty string`);
}

/** A list line: numeric TPNB or text, finite quantity > 0 (fractional allowed for loose items). */
function reqListItem(item: ShoppingListLineInput): void {
  if ("text" in item) {
    if ("tpnb" in item) throw new RangeError("Supply either text or tpnb, never both");
    reqNonEmpty(item.text, "text");
  } else if (typeof item.tpnb !== "string" || !/^\d+$/.test(item.tpnb))
    throw new RangeError(
      `tpnb must be a string of digits (Product.tpnb), got ${JSON.stringify(item.tpnb)}`,
    );
  if (item.checked !== undefined && typeof item.checked !== "boolean")
    throw new RangeError("checked must be a boolean");
  if (!Number.isFinite(item.quantity) || item.quantity <= 0)
    throw new RangeError("quantity must be a finite number > 0");
}

function normaliseItem(item: BasketItemInput): Record<string, unknown> {
  return {
    adjustment: item.adjustment ?? false,
    id: String(item.id),
    newValue: item.newValue,
    newUnitChoice: item.newUnitChoice ?? "pcs",
    ...(item.catchWeight !== undefined && { catchWeight: item.catchWeight }),
    substitutionOption: item.substitutionOption ?? "FindSuitableAlternative",
  };
}

/**
 * A handle to an order opened for amendment (see {@link Basketeer.orders}.amend).
 * Its basket ops apply to the amended order; finish by checking out again, or
 * `discard()` to leave the order unchanged.
 */
export interface Amendment {
  readonly orderNo: string;
  /** The order's working basket while amending. */
  get(): Promise<Basket>;
  /** Set a line to an exact quantity (0 removes) on the amended order. Same arguments as `basket.set`. */
  set(sku: string, quantity: number, unit?: string, catchWeight?: number): Promise<Basket>;
  /** Remove a line from the amended order. */
  remove(sku: string): Promise<Basket>;
  /** Abandon the amendment, leaving the order unchanged. */
  discard(): Promise<void>;
}

export class Basketeer {
  /** The storefront this client talks to. */
  readonly market: Market;
  private readonly transport: GraphQLTransport;
  private readonly sessions: SessionManager;
  private _amendingOrderNo: string | null = null;

  constructor(opts: BasketeerOptions = {}) {
    this.market = resolveMarket(opts.market);
    const backendMarket = opts.authBackend?.market;
    if (backendMarket && backendMarket.code !== this.market.code) {
      throw new MarketMismatchError(
        `The auth backend signs in to the "${backendMarket.code}" market but the client is configured for "${this.market.code}".`,
      );
    }
    this.sessions = new SessionManager({
      session: opts.session,
      backend: opts.authBackend,
      store: opts.store,
      market: this.market,
    });
    this.transport = new GraphQLTransport({
      market: this.market,
      apiKey: opts.apiKey,
      throttleMs: opts.throttleMs,
      fetchImpl: opts.fetchImpl,
      getAuth: () => this.sessions.authHeaders(),
      onUnauthorized: () => this.sessions.refresh(),
    });
  }

  /** Resume a persisted session, refreshing proactively if it has expired. */
  static async resume(opts: BasketeerOptions = {}): Promise<Basketeer> {
    const client = new Basketeer(opts);
    await client.sessions.load();
    if (client.sessions.isExpired() && opts.authBackend) {
      await client.sessions.refresh();
    }
    return client;
  }

  /** Mint a new session via the configured AuthBackend. */
  async login(credentials?: Credentials): Promise<Session> {
    return this.sessions.login(credentials);
  }

  /** The current session, or null if unauthenticated. */
  get session(): Session | null {
    return this.sessions.current;
  }

  /** True when a (non-expired) session is loaded. */
  get isAuthenticated(): boolean {
    return this.sessions.current !== null && !this.sessions.isExpired();
  }

  /** The order currently open for amendment via `orders.amend`, if any. */
  get amendingOrderNo(): string | null {
    return this._amendingOrderNo;
  }

  // --- reads (anonymous) ----------------------------------------------------

  async getProduct(sku: string): Promise<Product> {
    let data: { product?: Raw };
    try {
      data = await this.transport.execute<{ product?: Raw }>({
        operationName: "GetProduct",
        query: GET_PRODUCT,
        variables: { tpnc: String(sku) },
        mfeName: MFE.product,
      });
    } catch (err) {
      // Tesco answers an unknown SKU with HTTP 200 and a `product-not-found`
      // GraphQL error (extensions.http.status 404), not a bare null product.
      if (err instanceof GraphQLRequestError && isProductNotFound(err.errors)) {
        throw new NotFoundError(`No product found for SKU ${sku}`);
      }
      throw err;
    }
    if (!data.product) throw new NotFoundError(`No product found for SKU ${sku}`);
    return parseProduct(data.product);
  }

  /**
   * Fetch up to 15 products in one throttled HTTP request. Duplicate SKUs are
   * fetched once and missing products are omitted from the returned array.
   */
  async getProducts(skus: readonly string[]): Promise<Product[]> {
    const uniqueSkus = [...new Set(skus.map(String))];
    if (uniqueSkus.length === 0) return [];
    if (uniqueSkus.length > MAX_PRODUCT_BATCH_SIZE) {
      throw new RangeError(`skus must contain at most ${MAX_PRODUCT_BATCH_SIZE} unique values`);
    }

    const variables = Object.fromEntries(uniqueSkus.map((sku, i) => [`tpnc${i}`, sku]));
    const data = await this.transport.execute<Record<string, Raw | null>>({
      operationName: "GetProducts",
      query: getProductsQuery(uniqueSkus.length),
      variables,
      mfeName: MFE.product,
    });
    return uniqueSkus.flatMap((_, i) => (data[`p${i}`] ? [parseProduct(data[`p${i}`]!)] : []));
  }

  async search(query: string, opts: { limit?: number; page?: number } = {}): Promise<SearchPage> {
    reqInt(opts.limit, "limit", 1);
    reqInt(opts.page, "page", 1);
    const data = await this.transport.execute<{ search?: { results?: Raw[] } }>({
      operationName: "Search",
      query: SEARCH,
      variables: { query, count: opts.limit ?? 10, page: opts.page ?? 1 },
      mfeName: MFE.search,
    });
    return this.page(data.search?.results, (e) => (e as Raw).node, opts);
  }

  /**
   * Keyword search, then hydrate the top `hydrate` results' nutrition (each a throttled
   * product fetch) and filter/rank locally. The cost is bounded by `hydrate` (default 20)
   * and reported honestly: `hydrated` is how many products were fetched, `failed` how many
   * detail fetches errored (and were skipped, not fatal), and `hasMore` whether the
   * catalogue had more keyword matches than were hydrated.
   */
  async searchByNutrition(
    query: string,
    opts: { where?: NutritionFilter; sort?: NutritionSort; hydrate?: number; limit?: number } = {},
  ): Promise<{ results: Product[]; hydrated: number; failed: number; hasMore: boolean }> {
    reqInt(opts.hydrate, "hydrate", 1);
    reqInt(opts.limit, "limit", 1);
    const cap = opts.hydrate ?? 20;
    const page = await this.search(query, { limit: Math.max(cap, opts.limit ?? 0) });
    const head = page.results.slice(0, cap);

    const hydrated: Product[] = [];
    let failed = 0;
    for (const r of head) {
      try {
        hydrated.push(await this.getProduct(r.sku)); // serial — relies on the 1 req/s transport throttle
      } catch (err) {
        if (err instanceof NotFoundError) {
          failed++;
          continue;
        } // discontinued/regional SKU 404s — soft-skip
        throw err; // rate-limit, bad key, auth, transport, schema — these are real; don't hide them
      }
    }

    let results = filterByNutrition(hydrated, { where: opts.where, sort: opts.sort });
    if (opts.limit != null) results = results.slice(0, opts.limit);
    return { results, hydrated: hydrated.length, failed, hasMore: page.hasMore };
  }

  /**
   * List products in a category. Build `facet` with {@link categoryFacet} (or
   * lift it from a Tesco category-page URL `?...&facet=…`).
   */
  async browseCategory(
    facet: string,
    opts: { limit?: number; page?: number } = {},
  ): Promise<SearchPage> {
    reqInt(opts.limit, "limit", 1);
    reqInt(opts.page, "page", 1);
    const data = await this.transport.execute<{ category?: { results?: Raw[] } }>({
      operationName: "GetCategoryProducts",
      query: GET_CATEGORY_PRODUCTS,
      variables: { facet, count: opts.limit ?? 24, page: opts.page ?? 1 },
      mfeName: MFE.search,
    });
    return this.page(data.category?.results, (e) => (e as Raw).node, { limit: 24, ...opts });
  }

  /** The customer's favourites ("my usuals"). */
  async favourites(opts: { limit?: number; page?: number } = {}): Promise<SearchPage> {
    reqInt(opts.limit, "limit", 1);
    reqInt(opts.page, "page", 1);
    const data = await this.transport.execute<{ favourites?: { products?: Raw[] } }>({
      operationName: "GetFavourites",
      query: GET_FAVOURITES,
      variables: { count: opts.limit ?? 50, page: opts.page ?? 1, sortBy: "TAXONOMY" },
      mfeName: MFE.favourites,
    });
    return this.page(data.favourites?.products, (p) => p, { limit: 50, ...opts });
  }

  /** Shared paging: map nodes → SearchResult, drop nulls, derive `hasMore`. */
  private page(
    raw: Raw[] | undefined,
    node: (item: unknown) => unknown,
    opts: { limit?: number; page?: number },
  ): SearchPage {
    const pageSize = opts.limit ?? 10;
    const rows = raw ?? [];
    const results = rows
      .map((r) => parseProductNode(node(r)))
      .filter((r): r is SearchResult => r !== null);
    return { results, page: opts.page ?? 1, pageSize, hasMore: rows.length >= pageSize };
  }

  // --- basket (requires auth) -----------------------------------------------

  readonly basket = {
    get: (): Promise<Basket> => this.getBasket(),
    /**
     * Increment the line for `sku` by `quantity` (default 1). Reads the current
     * quantity first, so it costs an extra request and is not safe under
     * concurrent edits — use `set` for exact, idempotent quantities.
     *
     * `catchWeight` is the chosen size for a product sold at set weights (see
     * {@link BasketItemInput.catchWeight}). It is sent with the line's new total
     * quantity, so to change the size of an existing line use `set`.
     */
    add: async (sku: string, quantity = 1, unit = "pcs", catchWeight?: number): Promise<Basket> => {
      if (!Number.isInteger(quantity) || quantity < 1)
        throw new RangeError("quantity must be an integer >= 1");
      reqCatchWeight(catchWeight);
      const current = (await this.getBasket()).items.find((i) => i.sku === sku)?.quantity ?? 0;
      return this.updateLine({
        id: sku,
        newValue: current + quantity,
        newUnitChoice: unit,
        catchWeight,
      });
    },
    /**
     * Set the line for `sku` to an exact `quantity` (0 removes it). For a product
     * sold at set weights, `quantity` is the number of pieces and `catchWeight`
     * the chosen size (see {@link BasketItemInput.catchWeight}).
     */
    set: (sku: string, quantity: number, unit = "pcs", catchWeight?: number): Promise<Basket> => {
      if (!Number.isInteger(quantity) || quantity < 0)
        throw new RangeError("quantity must be an integer >= 0");
      return this.updateLine({ id: sku, newValue: quantity, newUnitChoice: unit, catchWeight });
    },
    /** Remove `sku` from the basket. */
    remove: (sku: string): Promise<Basket> => this.updateLine({ id: sku, newValue: 0 }),
    /**
     * Low-level: send raw basket line inputs (and an optional orderId).
     * A batch can partly succeed, so line-level outcomes (`rejected`,
     * `unavailable`) are reported on the result rather than thrown.
     */
    update: (items: BasketItemInput[], orderId?: string): Promise<BasketUpdateResult> =>
      this.updateBasket(items, orderId),
  };

  private async getBasket(): Promise<Basket> {
    const data = await this.transport.execute<{ basket?: Raw }>({
      operationName: "GetBasket",
      query: GET_BASKET,
      variables: {},
      mfeName: MFE.basket,
    });
    return parseBasket(data.basket);
  }

  /** Single-line path for `add`/`set`/`remove`: line-level failures throw. */
  private async updateLine(item: BasketItemInput): Promise<Basket> {
    const { basket, rejected, unavailable } = await this.updateBasket([item]);
    if (rejected.length) throw new LineRejectedError(rejected.join(", "));
    if (unavailable.length) throw new ItemUnavailableError(unavailable);
    // Tesco can ignore a line without reporting a failure (e.g. a catch-weight
    // product sent without its weight). Only a wholly absent line is an error:
    // a lower quantity than requested may be Tesco applying a purchase limit.
    if (item.newValue > 0 && !basket.items.some((l) => l.sku === String(item.id) && l.quantity > 0))
      throw new LineRejectedError(
        item.id,
        `Tesco reported no error but basket line ${item.id} is not in the basket. ` +
          "If the product is sold at set weights, pass a weight from quantityRules.catchWeightOptions",
      );
    return basket;
  }

  private async updateBasket(
    items: BasketItemInput[],
    orderId?: string,
  ): Promise<BasketUpdateResult> {
    for (const item of items) {
      reqQty(item.newValue, "quantity");
      reqCatchWeight(item.catchWeight);
    }
    const variables: Record<string, unknown> = { items: items.map(normaliseItem) };
    if (orderId !== undefined) variables.orderId = orderId;
    const data = await this.transport.execute<{ basket?: Raw }>({
      operationName: "UpdateBasket",
      query: UPDATE_BASKET,
      variables,
      mfeName: MFE.basket,
    });
    const updates = ((data.basket?.updates as Raw | undefined)?.items as Raw[]) ?? [];
    const rejected = updates.filter((u) => u.successful === false).map((u) => String(u.id));

    const basket = parseBasket(data.basket);
    // Tesco accepts unavailable lines silently (updates.successful stays true)
    // then drops them at checkout. Mirror its UI: among the SKUs we just added
    // (newValue > 0), roll back any the basket reports as unavailable and
    // report them on the result.
    const added = new Set(items.filter((i) => i.newValue > 0).map((i) => String(i.id)));
    const unavailable = basket.items
      .filter((l) => l.sku != null && added.has(l.sku) && l.available === false)
      .map((l) => l.sku as string);
    if (unavailable.length) {
      // The rollback lines are all newValue 0, so this cannot recurse further.
      const rollback = await this.updateBasket(
        unavailable.map((id) => ({ id, newValue: 0 })),
        orderId,
      );
      return {
        basket: rollback.basket,
        rejected: [...new Set([...rejected, ...rollback.rejected])],
        unavailable,
      };
    }
    return { basket, rejected, unavailable };
  }

  // --- orders (requires auth) -----------------------------------------------

  readonly orders = {
    /** List upcoming (pending) orders with their items, slot, and amend window. */
    list: (opts: { contexts?: readonly OrderContext[] } = {}): Promise<Order[]> =>
      this.listOrders(opts),
    /**
     * One page of completed (previous) orders, newest first. `limit` defaults
     * to 25 (max {@link MAX_HISTORY_PAGE_SIZE}). Offset pagination runs over a
     * LIVE result set: follow `nextOffset` within a single traversal, dedupe
     * by `Order.id`, and never persist an offset across runs — a new completed
     * order shifts every later offset.
     */
    history: (
      opts: { offset?: number; limit?: number; contexts?: readonly OrderContext[] } = {},
    ): Promise<OrderHistoryPage> => this.orderHistory(opts),
    /**
     * Open an order for amendment. Returns an {@link Amendment} handle whose
     * basket ops apply to THAT order; finish by checking out again, or call
     * `discard()`. Only works before the order's `amendExpiry`. While amending,
     * `client.amendingOrderNo` reports the open order.
     */
    amend: (orderNo: string): Promise<Amendment> => this.amendOrder(orderNo),
    /**
     * Abandon an open amendment, leaving the order unchanged. Same as the
     * handle's `discard()`, for callers that no longer hold the handle (e.g.
     * a restarted process).
     */
    discardAmend: (orderNo: string): Promise<void> => this.discardAmend(orderNo),
    /** Cancel an order outright (before its amend/cancel cutoff). */
    cancel: (orderNo: string): Promise<void> => this.cancelOrder(orderNo),
    /** The last delivered order (its items), for "reorder my usual shop". */
    lastFulfilled: (): Promise<Order | null> => this.lastFulfilledOrder(),
  };

  private async amendOrder(orderNo: string): Promise<Amendment> {
    await this.orderAction(AMEND_ORDER, "AmendOrder", orderNo);
    this._amendingOrderNo = orderNo;
    return {
      orderNo,
      get: () => this.getBasket(),
      set: (sku, quantity, unit, catchWeight) => this.basket.set(sku, quantity, unit, catchWeight),
      remove: (sku) => this.basket.remove(sku),
      discard: () => this.discardAmend(orderNo),
    };
  }

  private async discardAmend(orderNo: string): Promise<void> {
    await this.orderAction(CANCEL_AMEND, "CancelAmend", orderNo);
    if (this._amendingOrderNo === orderNo) this._amendingOrderNo = null;
  }

  private async cancelOrder(orderNo: string): Promise<void> {
    await this.orderAction(CANCEL_ORDER, "CancelOrder", orderNo);
    if (this._amendingOrderNo === orderNo) this._amendingOrderNo = null;
  }

  private async lastFulfilledOrder(): Promise<Order | null> {
    const data = await this.transport.execute<{ order?: Raw }>({
      operationName: "GetLastFulfilledOrder",
      query: GET_LAST_FULFILLED_ORDER,
      variables: { status: "LastFulfilled" },
      mfeName: MFE.orders,
    });
    return data.order ? parseOrder(data.order) : null;
  }

  private async listOrders(opts: { contexts?: readonly OrderContext[] }): Promise<Order[]> {
    const data = await this.transport.execute<{ orderSearch?: { orders?: Raw[] } }>({
      operationName: "GetUpcomingOrders",
      query: GET_UPCOMING_ORDERS,
      variables: { orderContexts: opts.contexts ?? PENDING_ORDER_CONTEXTS },
      mfeName: MFE.orders,
    });
    return (data.orderSearch?.orders ?? []).map(parseOrder);
  }

  private async orderHistory(opts: {
    offset?: number;
    limit?: number;
    contexts?: readonly OrderContext[];
  }): Promise<OrderHistoryPage> {
    // Never forward surprising values: Tesco treats count: 0 as UNBOUNDED and
    // returns an empty (terminal-looking) page for a negative offset.
    reqInt(opts.offset, "offset", 0);
    reqInt(opts.limit, "limit", 1);
    if (opts.limit !== undefined && opts.limit > MAX_HISTORY_PAGE_SIZE)
      throw new RangeError(`limit must be an integer <= ${MAX_HISTORY_PAGE_SIZE}`);
    const offset = opts.offset ?? 0;
    const limit = opts.limit ?? 25;
    const data = await this.transport.execute<{ orderSearch?: { orders?: unknown } }>({
      operationName: "GetOrderHistory",
      query: GET_ORDER_HISTORY,
      variables: { orderContexts: opts.contexts ?? PREVIOUS_ORDER_CONTEXTS, count: limit, offset },
      mfeName: MFE.orders,
    });
    // Strict, unlike list(): a short page is this API's only terminal signal,
    // so a malformed response must not masquerade as one.
    const raw = data.orderSearch?.orders;
    if (!Array.isArray(raw))
      throw new BasketeerError("GetOrderHistory returned no orderSearch.orders array");
    const orders = raw.map(parseOrder);
    return { orders, nextOffset: orders.length < limit ? null : offset + orders.length };
  }

  private async orderAction(query: string, operationName: string, orderNo: string): Promise<void> {
    await this.transport.execute({
      operationName,
      query,
      variables: { orderNo },
      mfeName: MFE.orders,
    });
  }

  // --- shopping lists (requires auth) ---------------------------------------

  /**
   * The account's Tesco shopping lists. The app's in-store list is the
   * `INSTORE` list named "Default list". `locationUuid` is accepted but appears to be ignored.
   * Items take a product **TPNB** or free text. Every op defaults
   * to `listType: "INSTORE"`.
   */
  readonly lists = {
    /** The account's lists of one type (default INSTORE), as `{ id, name }`. */
    get: (
      listType: ShoppingListType = "INSTORE",
      opts: { locationUuid?: string; page?: number; limit?: number; offset?: number } = {},
    ): Promise<ShoppingListSummary[]> => this.getShoppingLists(listType, opts),
    /** Read one list and its items. Throws `NotFoundError` if Tesco returns no list. */
    read: (listId: string, listType: ShoppingListType = "INSTORE"): Promise<ShoppingList> =>
      this.readShoppingList(listId, listType).then(({ list }) => list),
    /**
     * **REPLACES the whole list** with `items`: any item not sent is removed,
     * and an empty array clears the list. Include any text lines to keep. To add
     * without losing what is already there, use `addItems`.
     */
    setItems: (
      listId: string,
      items: readonly ShoppingListLineInput[],
      listType: ShoppingListType = "INSTORE",
    ): Promise<ShoppingList> => this.setShoppingListItems(listId, items, listType),
    /**
     * Read the list, merge `items` in, and write the result back (two
     * requests) — see {@link mergeShoppingListItems}. Not safe under
     * concurrent edits (e.g. someone ticking items in the app at that moment).
     * Throws `UnidentifiedListItemsError`, writing nothing, if the list has
     * items with neither a product id nor readable text.
     */
    addItems: async (
      listId: string,
      items: readonly ShoppingListLineInput[],
      listType: ShoppingListType = "INSTORE",
    ): Promise<ShoppingList> => {
      for (const item of items) reqListItem(item);
      const { list, lines } = await this.readShoppingList(listId, listType);
      const lost = list.unidentifiedItems.length;
      if (lost > 0) throw new UnidentifiedListItemsError(lost);
      return this.setShoppingListItems(listId, mergeShoppingListItems(lines, items), listType);
    },
    /** Create an empty list. Tesco rejects a duplicate name ("List name duplicated"). */
    create: (name: string, listType: ShoppingListType = "INSTORE"): Promise<ShoppingList> =>
      this.createShoppingList(name, listType),
    /** Rename a list. */
    rename: (
      listId: string,
      name: string,
      listType: ShoppingListType = "INSTORE",
    ): Promise<ShoppingListSummary> => this.renameShoppingList(listId, name, listType),
    /**
     * **Recovery tool: permanently deletes a list.** For a list Tesco can no
     * longer read (HTTP 500 `vnd.tesco.product-list.internal.error`). Deleting
     * a list has itself left the app's "Default list" unreadable for about 1.5
     * hours, so to empty a working list use `setItems(listId, [])` instead.
     * Sends only the delete: it never reads the list first, so an id you
     * already have is enough. See docs/api.md#deleting-a-broken-list.
     */
    delete: (listId: string, listType: ShoppingListType = "INSTORE"): Promise<void> =>
      this.deleteShoppingList(listId, listType),
  };

  private listOp<T>(operationName: string, query: string): Promise<T> {
    return this.transport.execute<T>({ operationName, query, variables: {}, mfeName: MFE.lists });
  }

  private async getShoppingLists(
    listType: ShoppingListType,
    opts: { locationUuid?: string; page?: number; limit?: number; offset?: number },
  ): Promise<ShoppingListSummary[]> {
    reqListType(listType);
    reqInt(opts.page, "page", 1);
    reqInt(opts.limit, "limit", 1);
    reqInt(opts.offset, "offset", 0);
    const data = await this.listOp<{ getShoppingLists?: Raw }>(
      "GetShoppingLists",
      getShoppingListsQuery(listType, opts),
    );
    return parseShoppingLists(data.getShoppingLists);
  }

  private async readShoppingList(listId: string, listType: ShoppingListType) {
    reqListType(listType);
    reqNonEmpty(listId, "listId");
    const data = await this.listOp<{ shoppingList?: Raw | null }>(
      "GetShoppingList",
      getShoppingListQuery(listType, listId),
    );
    // Never return an empty list for a missing one: addItems would write that
    // "empty" list back over the real one.
    if (!data.shoppingList) throw new NotFoundError(`No ${listType} shopping list ${listId}`);
    if (!Array.isArray(data.shoppingList.items))
      throw new BasketeerError("GetShoppingList returned no items array");
    return parseShoppingListWithLines(data.shoppingList);
  }

  private async setShoppingListItems(
    listId: string,
    items: readonly ShoppingListLineInput[],
    listType: ShoppingListType,
  ): Promise<ShoppingList> {
    reqListType(listType);
    reqNonEmpty(listId, "listId");
    for (const item of items) reqListItem(item);
    const data = await this.listOp<{ updateShoppingListItem?: Raw | null }>(
      "UpdateShoppingListItem",
      updateShoppingListItemQuery(listType, listId, items),
    );
    if (!data.updateShoppingListItem)
      throw new BasketeerError("UpdateShoppingListItem returned no list");
    const { list } = parseShoppingListWithLines(data.updateShoppingListItem);
    // A successful transport response alone cannot confirm that Tesco kept the
    // labels. Compare counts so reordering is harmless and duplicates matter.
    const remaining = new Map<string, number>();
    for (const { text } of list.textItems) remaining.set(text, (remaining.get(text) ?? 0) + 1);
    for (const item of items) {
      if (!("text" in item)) continue;
      const count = remaining.get(item.text) ?? 0;
      if (!count)
        throw new BasketeerError(
          "Tesco did not return all submitted text labels. The list may have changed. Check the app before retrying.",
        );
      remaining.set(item.text, count - 1);
    }
    return list;
  }

  private async createShoppingList(
    name: string,
    listType: ShoppingListType,
  ): Promise<ShoppingList> {
    reqListType(listType);
    reqNonEmpty(name, "name");
    const data = await this.listOp<{ createShoppingList?: Raw | null }>(
      "CreateShoppingList",
      createShoppingListQuery(listType, name),
    );
    if (!data.createShoppingList) throw new BasketeerError("CreateShoppingList returned no list");
    return parseShoppingList(data.createShoppingList);
  }

  private async renameShoppingList(
    listId: string,
    name: string,
    listType: ShoppingListType,
  ): Promise<ShoppingListSummary> {
    reqListType(listType);
    reqNonEmpty(listId, "listId");
    reqNonEmpty(name, "name");
    const data = await this.listOp<{ updateShoppingList?: Raw | null }>(
      "UpdateShoppingList",
      renameShoppingListQuery(listType, listId, name),
    );
    if (!data.updateShoppingList) throw new BasketeerError("UpdateShoppingList returned no list");
    const list = parseShoppingList(data.updateShoppingList);
    return { id: list.id || listId, name: list.name ?? name };
  }

  private async deleteShoppingList(listId: string, listType: ShoppingListType): Promise<void> {
    reqListType(listType);
    reqNonEmpty(listId, "listId");
    const data = await this.listOp<{ deleteShoppingList?: { __typename?: string } | null }>(
      "DeleteShoppingList",
      deleteShoppingListQuery(listType, listId),
    );
    if (data.deleteShoppingList?.__typename !== "ShoppingList")
      throw new BasketeerError(
        "DeleteShoppingList returned no confirmation; the list may or may not have been deleted. " +
          "Check the Tesco app before retrying.",
      );
  }

  // --- checkout (boundary: pure HTTP up to payment) -------------------------

  /**
   * Prepare for payment. Returns the current basket and the URL where payment
   * is completed **in a browser**. basketeer deliberately stops here:
   * Tesco's payment step is a separate CSRF-protected checkout app + 3-D Secure
   * card authentication — browser-bound by design and PCI/fraud-sensitive. Fill
   * the basket and book a slot via this SDK, then complete payment at `url`.
   */
  async checkout(): Promise<{ basket: Basket; url: string }> {
    return { basket: await this.getBasket(), url: checkoutUrl(this.market) };
  }

  // --- slots (requires auth) ------------------------------------------------

  readonly slots = {
    /** List delivery slots over a date window (default today..+6 days). */
    list: (opts: { start?: string; end?: string; type?: FulfilmentType } = {}): Promise<Slot[]> =>
      this.listSlots(opts),
    /** List click-and-collect slots for a store (`locationUuid`); default today..+6 days. */
    listCollection: (
      opts: { start?: string; end?: string; locationUuid?: string } = {},
    ): Promise<Slot[]> => this.listCollectionSlots(opts),
    /** Reserve a slot by id. Held until `reservationExpiry`; check out before then. */
    book: (slotId: string): Promise<BookedSlot> => this.fulfilment(slotId, "BOOK"),
    /** Release a previously-reserved slot. */
    release: (slotId: string): Promise<BookedSlot> => this.fulfilment(slotId, "UNBOOK"),
  };

  private async listSlots(opts: {
    start?: string;
    end?: string;
    type?: FulfilmentType;
  }): Promise<Slot[]> {
    const data = await this.transport.execute<{ delivery?: Raw[] }>({
      operationName: "DeliverySlots",
      query: DELIVERY_SLOTS,
      variables: {
        start: opts.start ?? isoDate(0, this.market.timeZone),
        end: opts.end ?? isoDate(6, this.market.timeZone),
        type: opts.type ?? FULFILMENT_TYPE.delivery,
      },
      mfeName: MFE.slots,
    });
    return (data.delivery ?? []).map(parseSlot);
  }

  private async listCollectionSlots(opts: {
    start?: string;
    end?: string;
    locationUuid?: string;
  }): Promise<Slot[]> {
    const data = await this.transport.execute<{ collection?: Raw[] }>({
      operationName: "CollectionSlots",
      query: COLLECTION_SLOTS,
      variables: {
        start: opts.start ?? isoDate(0, this.market.timeZone),
        end: opts.end ?? isoDate(6, this.market.timeZone),
        locationUuid: opts.locationUuid ?? null,
      },
      mfeName: MFE.slots,
    });
    return (data.collection ?? []).map(parseSlot);
  }

  private async fulfilment(slotId: string, action: "BOOK" | "UNBOOK"): Promise<BookedSlot> {
    const data = await this.transport.execute<{ fulfilment?: { slot?: Raw } }>({
      operationName: "Fulfilment",
      query: FULFILMENT,
      variables: { slotId, action },
      mfeName: MFE.slots,
    });
    const slot = data.fulfilment?.slot;
    if (!slot) throw new BasketeerError(`Slot ${action} returned no slot`);
    return parseBookedSlot(slot);
  }
}

/** True when every GraphQL error is Tesco's `product-not-found` for the product field. */
function isProductNotFound(errors: unknown[]): boolean {
  return (
    errors.length > 0 &&
    errors.every((e) => {
      const err = e as { message?: unknown; extensions?: { http?: { status?: unknown } } } | null;
      return (
        err !== null &&
        typeof err === "object" &&
        (err.message === "product-not-found" || err.extensions?.http?.status === 404)
      );
    })
  );
}
