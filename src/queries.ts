/**
 * GraphQL operation strings for `xapi.tesco.com`, ported from observed traffic.
 * Internal — not part of the public API. Config/constants live in operations.ts.
 */

const PRODUCT_FIELDS = `
  tpnb tpnc title brandName defaultImageUrl isForSale
  productType averageWeight minWeight maxWeight increment bulkBuyLimit
  catchWeightList { price weight default }
  price { actual unitPrice unitOfMeasure }
  promotions {
    description
    startDate
    endDate
    attributes
    price { afterDiscount beforeDiscount }
  }
  details {
    packSize { value units }
    nutrition { name value1 value2 value3 }
    ingredients
    allergens { name values }
  }
`.trim();

export const GET_PRODUCT = `
query GetProduct($tpnc: String!) {
  product(tpnc: $tpnc) {
    ${PRODUCT_FIELDS}
  }
}`.trim();

/** Build one aliased GraphQL operation so a product set costs one HTTP request. */
export function getProductsQuery(count: number): string {
  const variables = Array.from({ length: count }, (_, i) => `$tpnc${i}: String!`).join(", ");
  const products = Array.from(
    { length: count },
    (_, i) => `p${i}: product(tpnc: $tpnc${i}) { ${PRODUCT_FIELDS} }`,
  ).join("\n  ");
  return `query GetProducts(${variables}) {\n  ${products}\n}`;
}

export const SEARCH = `
query Search($query: String!, $page: Int = 1, $count: Int) {
  search(query: $query, page: $page, count: $count) {
    results {
      node {
        __typename
        ... on ProductInterface {
          tpnc tpnb title brandName defaultImageUrl isForSale
          productType averageWeight minWeight maxWeight increment bulkBuyLimit
          catchWeightList { price weight default }
          sellers {
            results {
              price { actual unitPrice unitOfMeasure }
              promotions {
                description
                startDate
                endDate
                attributes
                price { afterDiscount beforeDiscount }
              }
            }
          }
        }
      }
    }
  }
}`.trim();

export const GET_CATEGORY_PRODUCTS = `
query GetCategoryProducts($facet: ID, $page: Int = 1, $count: Int) {
  category(facet: $facet, page: $page, count: $count) {
    results {
      node {
        __typename
        ... on ProductInterface {
          tpnc tpnb title brandName defaultImageUrl isForSale
          productType averageWeight minWeight maxWeight increment bulkBuyLimit
          catchWeightList { price weight default }
          sellers {
            results {
              price { actual unitPrice unitOfMeasure }
              promotions { description startDate endDate attributes price { afterDiscount beforeDiscount } }
            }
          }
        }
      }
    }
  }
}`.trim();

export const GET_FAVOURITES = `
query GetFavourites($page: Int = 1, $count: Int, $sortBy: String) {
  favourites(page: $page, count: $count, sortBy: $sortBy) {
    products {
      __typename
      ... on ProductInterface {
        tpnc tpnb title brandName defaultImageUrl isForSale
        productType averageWeight minWeight maxWeight increment bulkBuyLimit
        catchWeightList { price weight default }
        sellers {
          results {
            price { actual unitPrice unitOfMeasure }
            promotions { description startDate endDate attributes price { afterDiscount beforeDiscount } }
          }
        }
      }
    }
  }
}`.trim();

export const GET_BASKET = `
query GetBasket {
  basket {
    id
    guidePrice
    isInAmend
    amendExpiry
    shoppingMethod
    items {
      __typename
      id
      unit
      weight
      cost
      quantity
      product { id __typename isForSale }
    }
  }
}`.trim();

// Selects the same fields as GET_BASKET so the Basket returned from a write has
// full fidelity (guidePrice / isInAmend / amendExpiry / unit / weight), not a
// partial object.
export const UPDATE_BASKET = `
mutation UpdateBasket($items: [BasketLineItemInputType], $orderId: ID) {
  basket(items: $items, orderId: $orderId) {
    id
    guidePrice
    isInAmend
    amendExpiry
    shoppingMethod
    items {
      __typename
      id
      unit
      weight
      cost
      quantity
      product { id __typename isForSale }
    }
    updates {
      items { id successful __typename }
    }
  }
}`.trim();

// ---- orders ----------------------------------------------------------------

const ORDER_FIELDS = `
      id
      orderNo
      status
      totalPrice
      totalItems
      isInAmend
      amendExpiryTime
      shoppingMethod
      paymentMode
      slot { id start end charge }
      address { name city addressLine1 postcode }
      items { id quantity unit weight product { id title } }`;

export const GET_UPCOMING_ORDERS = `
query GetUpcomingOrders($orderContexts: [OrderContextType]) {
  orderSearch(orderContexts: $orderContexts) {
    orders {${ORDER_FIELDS}
    }
  }
}`.trim();

// Offset pagination over a LIVE, newest-first result set. Tesco's orderSearch
// exposes only count/offset — no cursor, total, or page metadata — so terminal
// state is inferred from a short page. The schema accepts `page` but ignores
// it; never send it.
export const GET_ORDER_HISTORY = `
query GetOrderHistory($orderContexts: [OrderContextType], $count: Int, $offset: Int) {
  orderSearch(orderContexts: $orderContexts, count: $count, offset: $offset) {
    orders {${ORDER_FIELDS}
    }
  }
}`.trim();

// One unified mutation drives the order lifecycle: action ∈ AMEND | CANCEL | CANCEL_AMEND.
export const AMEND_ORDER = `
mutation AmendOrder($orderNo: ID!) {
  order(orderNo: $orderNo, action: AMEND) { id orderNo }
}`.trim();

export const CANCEL_ORDER = `
mutation CancelOrder($orderNo: ID!) {
  order(orderNo: $orderNo, action: CANCEL) { id }
}`.trim();

export const CANCEL_AMEND = `
mutation CancelAmend($orderNo: ID!) {
  order(orderNo: $orderNo, action: CANCEL_AMEND) { id orderNo }
  basket { id isInAmend amendExpiry }
}`.trim();

// Last delivered order — the source for "reorder my usual shop".
export const GET_LAST_FULFILLED_ORDER = `
query GetLastFulfilledOrder($status: OrderStatusInputType) {
  order(status: $status) {
    orderNo
    items { id quantity unit weight product { id title } }
  }
}`.trim();

// ---- slots -----------------------------------------------------------------

export const DELIVERY_SLOTS = `
query DeliverySlots($start: String, $end: String, $group: Int, $type: FulfilmentTypeType) {
  delivery(start: $start, end: $end, group: $group) {
    ...Slot
    __typename
  }
  fulfilment(type: $type, range: {start: $start, end: $end}) {
    ...Fulfilment
    __typename
  }
}

fragment Slot on SlotInterface {
  id
  start
  end
  charge
  status
  group
  price {
    beforeDiscount
    afterDiscount
    __typename
  }
  locationUuid
  __typename
}

fragment Fulfilment on FulfilmentType {
  fulfilmentLocation {
    locationUuid
    __typename
  }
  metadata {
    preBookedOrderDays
    __typename
  }
  __typename
}`.trim();

export const COLLECTION_SLOTS = `
query CollectionSlots($start: String, $end: String, $locationUuid: ID) {
  collection(start: $start, end: $end, locationUuid: $locationUuid) {
    id start end charge status group locationUuid
    price { beforeDiscount afterDiscount }
  }
}`.trim();

// Reserve (action "BOOK") or release (action "UNBOOK") a slot by its id.
// `action` mirrors the server's `SlotActions` enum.
export const FULFILMENT = `
mutation Fulfilment($slotId: ID, $action: SlotActions) {
  fulfilment(slotId: $slotId, action: $action) {
    slot {
      id
      status
      start
      end
      reservationExpiry
      group
      locationUuid
      __typename
    }
    __typename
  }
}`.trim();

// ---- shopping lists ----------------------------------------------------------
//
// Found by probing the gateway (introspection is off), so the input/enum type
// names needed to declare `$variables` are unknown. Arguments are inlined as
// GraphQL literals instead: strings go through gqlString(), the list type is
// checked against a whitelist by the client, and numbers are validated ints/
// finite floats. Plain `shoppingLists` always returns null — use getShoppingLists.

/** A GraphQL string literal. JSON string escaping is valid GraphQL syntax. */
export function gqlString(value: string): string {
  return JSON.stringify(value);
}

const LIST_ITEM_FIELDS = "items { id quantity checked }";

export function getShoppingListsQuery(
  listType: string,
  opts: { locationUuid?: string; page?: number; limit?: number; offset?: number } = {},
): string {
  const args = [`listType: ${listType}`];
  if (opts.locationUuid !== undefined) args.push(`locationUuid: ${gqlString(opts.locationUuid)}`);
  if (opts.page !== undefined) args.push(`page: ${opts.page}`);
  if (opts.limit !== undefined) args.push(`limit: ${opts.limit}`);
  if (opts.offset !== undefined) args.push(`offset: ${opts.offset}`);
  return `query GetShoppingLists {
  getShoppingLists(${args.join(", ")}) { shoppingLists { id name } }
}`;
}

export function getShoppingListQuery(listType: string, listId: string): string {
  return `query GetShoppingList {
  shoppingList(listType: ${listType}, listId: ${gqlString(listId)}) { id name ${LIST_ITEM_FIELDS} }
}`;
}

/** Replaces the WHOLE list with `items` — anything not sent is removed. */
export function updateShoppingListItemQuery(
  listType: string,
  listId: string,
  items: readonly { tpnb: string; quantity: number; checked: boolean }[],
): string {
  const listItems = items
    .map((i) => `{ tpnb: ${gqlString(i.tpnb)}, quantity: ${i.quantity}, checked: ${i.checked} }`)
    .join(", ");
  return `mutation UpdateShoppingListItem {
  updateShoppingListItem(listType: ${listType}, listId: ${gqlString(listId)}, listItems: [${listItems}]) { id ${LIST_ITEM_FIELDS} }
}`;
}

export function createShoppingListQuery(listType: string, name: string): string {
  return `mutation CreateShoppingList {
  createShoppingList(listType: ${listType}, name: ${gqlString(name)}) { id name items { id } }
}`;
}

/**
 * The return type of `deleteShoppingList` is NOT known (introspection is off and
 * it was never recorded). `__typename` is valid on any object, interface or
 * union, and resolves no list data. If Tesco returns a scalar instead, GraphQL
 * validation should reject the request before it executes, so nothing is deleted.
 */
export function deleteShoppingListQuery(listType: string, listId: string): string {
  return `mutation DeleteShoppingList {
  deleteShoppingList(listType: ${listType}, listId: ${gqlString(listId)}) { __typename }
}`;
}

export function renameShoppingListQuery(listType: string, listId: string, name: string): string {
  return `mutation UpdateShoppingList {
  updateShoppingList(listType: ${listType}, listId: ${gqlString(listId)}, name: ${gqlString(name)}) { id name }
}`;
}
