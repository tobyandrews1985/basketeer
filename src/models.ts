/** Typed domain models. Raw GraphQL nodes are kept on `.raw` for escape hatches. */

export interface Price {
  actual: number | null;
  unitPrice: number | null;
  unitOfMeasure: string | null;
}

export interface Promotion {
  description: string;
  startDate: string | null;
  endDate: string | null;
  attributes: string[];
  priceAfterDiscount: number | null;
  priceBeforeDiscount: number | null;
}

export interface PackSize {
  value: number;
  units: string;
}

export interface CatchWeightOption {
  price: number;
  weight: number;
  default: boolean;
}

export interface ProductQuantityRules {
  productType: string | null;
  averageWeight: number | null;
  minWeight: number | null;
  maxWeight: number | null;
  increment: number | null;
  bulkBuyLimit: number | null;
  catchWeightOptions: CatchWeightOption[];
}

/** Tesco's own category and wording, including precautionary declarations. */
export interface AllergenDeclaration {
  name: string;
  values: string[];
}

export interface Product {
  /** tpnc — the SKU used for product lookup and basket ops. */
  sku: string;
  tpnb: string | null;
  title: string;
  brand: string | null;
  imageUrl: string | null;
  price: Price;
  /**
   * Tesco's `isForSale` for the read's context, or null if absent. Anonymous
   * reads report the optimistic NATIONAL answer; reads on a session bound to a
   * booked slot report the real per-store answer (the same SKU can flip to
   * `false`). `null` when Tesco omitted the field.
   */
  available: boolean | null;
  packSize: PackSize | null;
  quantityRules: ProductQuantityRules;
  promotions: Promotion[];
  /**
   * Ingredient fragments as supplied (may contain HTML emphasis).
   * Optional for existing hand-written Product values; the parser always emits
   * this field, using null for unknown data. Omission also means unknown.
   */
  ingredients?: string[] | null;
  /**
   * Full Tesco declarations, including "May Contain" / "Other Allergen Info".
   * Null means absent or malformed. An empty array is not a free-from guarantee.
   * Optional for existing hand-written values; the parser always emits the field.
   * Omission also means unknown, never an allergen-free claim.
   */
  allergens?: AllergenDeclaration[] | null;
  /** Normalized nutrition, or null if Tesco returned none / it was unparseable. */
  nutrition: Nutrition | null;
  /** Convenience mirror of `nutrition?.macros`. */
  macros: Macros | null;
  raw: unknown;
}

export interface SearchResult {
  sku: string;
  tpnb: string | null;
  title: string;
  brand: string | null;
  imageUrl: string | null;
  price: Price;
  quantityRules: ProductQuantityRules;
  /** See {@link Product.available} — context-dependent (anonymous = national). */
  available: boolean | null;
  onOffer: boolean;
  promotions: Promotion[];
}

/** A page of product results, with the signal needed to page reliably. */
export interface SearchPage {
  results: SearchResult[];
  page: number;
  pageSize: number;
  /** True if the server returned a full page (more may exist). */
  hasMore: boolean;
}

export interface BasketLine {
  id: string;
  sku: string | null;
  quantity: number;
  unit: string | null;
  /** Tesco's `weight` for the line, e.g. the chosen size of a catch-weight product; null if absent. */
  weight?: number | null;
  cost: number | null;
  /**
   * Tesco's `isForSale` for this line in the basket's slot/store context, or
   * null if absent. `false` means Tesco will drop it at checkout — see
   * {@link Product.available}.
   */
  available: boolean | null;
}

export interface Basket {
  id: string | null;
  guidePrice: number | null;
  isInAmend: boolean;
  /** ISO time the amend window closes (when `isInAmend`), else null. */
  amendExpiry: string | null;
  shoppingMethod: string | null;
  items: BasketLine[];
  raw: unknown;
}

/**
 * Result of the low-level batch `basket.update`. Line-level outcomes are
 * reported here rather than thrown, because a batch can partly succeed: the
 * remote basket reflects the successful lines even when others fail. The
 * single-SKU conveniences (`add`/`set`/`remove`) throw instead.
 */
export interface BasketUpdateResult {
  /** The basket after the update (and after any rollback of unavailable lines). */
  basket: Basket;
  /** SKUs Tesco rejected outright, including rejected unavailable-line cleanup. */
  rejected: string[];
  /**
   * SKUs unavailable for the basket's slot/store (`isForSale` false). Tesco
   * accepts these silently then drops them at checkout, so the client has
   * attempted to roll these lines back. Check `rejected` for failed cleanup
   * and `basket` for the resulting state — see {@link Product.available}.
   */
  unavailable: string[];
}

export interface Slot {
  /** Opaque slot id — pass to slots.book(). */
  id: string;
  start: string;
  end: string;
  /** Delivery charge for this slot, or null. */
  charge: number | null;
  /** e.g. "Available" / "UnAvailable" / "Booked". */
  status: string;
  group: number | null;
  priceBeforeDiscount: number | null;
  priceAfterDiscount: number | null;
  locationUuid: string | null;
}

export interface BookedSlot {
  id: string;
  status: string;
  start: string;
  end: string;
  /** When the reservation lapses if you don't check out. */
  reservationExpiry: string | null;
  group: number | null;
  locationUuid: string | null;
}

export interface OrderItem {
  id: string;
  quantity: number;
  unit: string | null;
  weight: number | null;
  productId: string | null;
  title: string;
}

export interface OrderSlot {
  id: string | null;
  start: string | null;
  end: string | null;
  charge: number | null;
}

export interface OrderAddress {
  name: string | null;
  city: string | null;
  addressLine1: string | null;
  postcode: string | null;
}

export interface Order {
  id: string;
  orderNo: string;
  status: string;
  totalPrice: number | null;
  totalItems: number | null;
  /** True while the order is open for amendment. */
  isInAmend: boolean;
  /** ISO time after which the order can no longer be amended/cancelled. */
  amendExpiry: string | null;
  shoppingMethod: string | null;
  slot: OrderSlot | null;
  address: OrderAddress | null;
  items: OrderItem[];
  raw: unknown;
}

/**
 * One page of completed-order history. Pagination is offset-based over a
 * LIVE, newest-first result set — a new completed order shifts every later
 * offset — so keep `nextOffset` only for the duration of one traversal and
 * deduplicate by `Order.id`.
 */
export interface OrderHistoryPage {
  orders: Order[];
  /**
   * Offset for the next page, or null when this page was short (terminal).
   * Non-null only means "another request is needed to know" — Tesco supplies
   * no authoritative has-next-page signal, so when the total is an exact
   * multiple of `limit` the final page is empty.
   */
  nextOffset: number | null;
}

/**
 * An authenticated session. For the browser-minted hybrid (v1), `accessToken`
 * is the harvested `OAuth.AccessToken` bearer and `customerUuid` is the `UUID`
 * cookie. `cookies` carries the market's Tesco cookies replayed on writes (auth +
 * Akamai bot-mitigation cookies). Renewal is performed by the AuthBackend.
 */
export interface Session {
  accessToken: string;
  customerUuid: string;
  cookies: Record<string, string>;
  /** epoch ms; parsed from the JWT `exp` when available, else undefined. */
  accessTokenExpiry?: number;
  /**
   * Code of the market the session was minted on (`"uk"`, `"cz"`). Absent on
   * sessions saved before markets existed; those are accepted by any client.
   */
  market?: string;
}

export type NutritionBasis = "per_100g" | "per_100ml" | "per_serving" | "unknown";

export interface Macros {
  energyKcal: number | null;
  energyKj: number | null;
  protein: number | null;
  fat: number | null;
  saturates: number | null;
  carbs: number | null;
  sugars: number | null;
  fibre: number | null;
  salt: number | null;
}

export interface Micronutrient {
  name: string;
  amount: number | null;
  unit: string | null;
  nrvPercent: number | null;
}

export interface Nutrition {
  basis: NutritionBasis;
  macros: Macros;
  micros: Micronutrient[];
  raw: unknown[];
}

export interface Range {
  min?: number;
  max?: number;
}

/** Macro fields that can be filtered/sorted on. Excludes energyKj (use energyKcal). */
export type MacroFilterKey =
  | "energyKcal"
  | "protein"
  | "fat"
  | "saturates"
  | "carbs"
  | "sugars"
  | "fibre"
  | "salt";

export type NutritionFilter = Partial<Record<MacroFilterKey, Range>> & {
  micro?: { name: string; min?: number; max?: number }[];
};

export interface NutritionSort {
  by: MacroFilterKey | (string & {}); // a MacroFilterKey or a micronutrient name
  dir?: "asc" | "desc";
}

/**
 * Tesco shopping-list kinds. The Tesco app's in-store list ("Default list") is
 * an `INSTORE` list.
 */
export type ShoppingListType = "INSTORE" | "SHARED" | "CUSTOM";

/** One entry from `lists.get`. */
export interface ShoppingListSummary {
  id: string;
  name: string;
}

export interface ShoppingListItem {
  /** The product TPNB (not the tpnc `sku` used by basket ops). */
  tpnb: string;
  quantity: number;
  /** Ticked off in the app. `null` on items from older lists that never set it. */
  checked: boolean | null;
}

/** A line typed into the Tesco app without selecting a product. */
export interface ShoppingListTextItem {
  text: string;
  quantity: number;
  checked: boolean | null;
}

/** A line with neither a product ID nor readable text. */
export interface UnidentifiedShoppingListItem {
  quantity: number;
  checked: boolean | null;
}

export interface ShoppingList {
  id: string;
  /** Null where the operation doesn't return it (item writes). */
  name: string | null;
  /** Product lines only, for compatibility with TPNB-based callers. */
  items: ShoppingListItem[];
  /** Free-text lines in list order. Always populated by the parser. */
  textItems?: ShoppingListTextItem[];
  /** Lines that cannot be written back safely. Their presence blocks addItems. */
  unidentifiedItems?: UnidentifiedShoppingListItem[];
  raw: unknown;
}

/** A product line for `lists.setItems` / `lists.addItems`. */
export interface ShoppingListItemInput {
  /** The product TPNB — see `Product.tpnb` / `SearchResult.tpnb`. */
  tpnb: string;
  quantity: number;
  /** Default false. */
  checked?: boolean;
}

/** Use exactly one of a product TPNB or an unmatched text label. */
export type ShoppingListLineInput =
  | ShoppingListItemInput
  | {
      text: string;
      quantity: number;
      checked?: boolean;
    };
