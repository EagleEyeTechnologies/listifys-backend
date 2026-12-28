import type { CategorySlug } from "../../types/domain.js";
import { AppError } from "../../utils/AppError.js";
import { normalizeRefundPolicy } from "../event-tickets/refundPolicy.js";

/** Keys any category may carry at the top level of `extras`. */
const COMMON_KEYS = new Set([
  "address",
  "locality",
  "state",
  "pincode",
  "landmark",
  "itemAge",
  "priceType",
  "discountPercent",
  "meta",
]);

/** The one nested detail object each category stores (matches the web + mobile post forms). */
const CATEGORY_DETAIL_KEY: Record<CategorySlug, string> = {
  vehicles: "vehicle",
  electronics: "electronics",
  mobiles: "mobile",
  furniture: "furniture",
  fashion: "fashion",
  toys: "goods",
  sports: "goods",
  collectibles: "goods",
  pets: "goods",
  books: "goods",
  beauty: "goods",
  others: "goods",
  properties: "property",
  jobs: "job",
  events: "event",
  services: "service",
  takecare: "takeCare",
};

/** Event counters are computed from bookings; sellers must not be able to set them. */
const SERVER_EVENT_KEYS = ["ticketsSold", "ticketsAvailable", "soldOut"];
const SERVER_TIER_KEYS = ["sold", "left"];

const MAX_EXTRAS_BYTES = 24_000;
const MAX_DEPTH = 5;
const MAX_ARRAY = 60;
const MAX_STRING = 5_000;

function invalid(message: string): never {
  throw new AppError(400, message, "VALIDATION_ERROR");
}

function cleanValue(value: unknown, depth: number): unknown {
  if (value === null || value === undefined) return undefined;
  if (typeof value === "string") {
    return value.length > MAX_STRING ? invalid("A listing detail is too long") : value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "boolean") return value;
  if (depth >= MAX_DEPTH) invalid("Listing details are nested too deeply");
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY) invalid("Too many items in a listing detail");
    return value.map((item) => cleanValue(item, depth + 1)).filter((item) => item !== undefined);
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (!key || key.startsWith("$") || key.includes(".") || key === "__proto__") {
        invalid("Listing details contain an invalid field name");
      }
      const cleaned = cleanValue(child, depth + 1);
      if (cleaned !== undefined) out[key] = cleaned;
    }
    return out;
  }
  return undefined;
}

/**
 * Keeps only the extras keys the post-ad forms produce for this category, rejects Mongo
 * operator keys, caps the size, and drops seller-supplied ticket counters.
 */
export function sanitizeListingExtras(
  category: CategorySlug,
  raw: Record<string, unknown> | undefined,
): Record<string, unknown> {
  if (!raw) return {};
  const detailKey = CATEGORY_DETAIL_KEY[category];
  const picked: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (COMMON_KEYS.has(key) || key === detailKey) picked[key] = value;
  }
  const cleaned = (cleanValue(picked, 0) || {}) as Record<string, unknown>;

  const event = cleaned.event;
  if (event && typeof event === "object" && !Array.isArray(event)) {
    const ev = event as Record<string, unknown>;
    for (const key of SERVER_EVENT_KEYS) delete ev[key];
    if (Array.isArray(ev.tickets)) {
      ev.tickets = ev.tickets.map((tier) => {
        if (!tier || typeof tier !== "object") return tier;
        const copy = { ...(tier as Record<string, unknown>) };
        for (const key of SERVER_TIER_KEYS) delete copy[key];
        return copy;
      });
    }
    if ("refundPolicy" in ev) ev.refundPolicy = normalizeRefundPolicy(ev.refundPolicy);
  }

  if (typeof cleaned.discountPercent === "number") {
    const d = Math.round(cleaned.discountPercent);
    if (d > 0 && d < 100) cleaned.discountPercent = d;
    else delete cleaned.discountPercent;
  }

  if (Buffer.byteLength(JSON.stringify(cleaned), "utf8") > MAX_EXTRAS_BYTES) {
    invalid("Listing details are too large");
  }
  return cleaned;
}
