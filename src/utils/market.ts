import type { CountryCode } from "../types/domain.js";

const INDIA_PLACE =
  /\b(india|bharat|hyderabad|bengaluru|bangalore|mumbai|delhi|chennai|kolkata|pune|telangana|andhra|karnataka|tamil nadu|kerala|vijayawada|visakhapatnam|vizag|secunderabad|madhapur|gachibowli|dwaraka|gurugram|gurgaon|noida|jaipur|ahmedabad|kochi|indore|kukatpally|hitech city|hitec city)\b/;

const CANADA_PLACE =
  /\b(canada|toronto|vancouver|montreal|calgary|ottawa|edmonton|quebec|ontario|british columbia|alberta|manitoba|saskatchewan|nova scotia)\b/;

const US_PLACE =
  /\b(united states|usa|u\.s\.a|u\.s|raleigh|morrisville|durham|cary|charlotte|mountain view|north carolina|south carolina|new york|los angeles|chicago|houston|miami|seattle|austin|san francisco|boston|dallas|atlanta|denver|phoenix|philadelphia|san diego|san jose|washington|california|texas|florida|arizona|georgia|illinois|ohio|pennsylvania|virginia|maryland|new jersey|massachusetts|washington state)\b/;

/** India bounding box. A Hyderabad pin must not keep a stale US market. */
export function countryFromCoords(lat?: number | null, lng?: number | null): CountryCode | null {
  if (typeof lat !== "number" || typeof lng !== "number") return null;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return null;
  if (lat >= 6 && lat <= 37.6 && lng >= 68 && lng <= 97.5) return "IN";
  if (lat >= 51 && lat <= 72 && lng >= -170 && lng <= -129) return "US";
  if (lat >= 18.5 && lat <= 22.5 && lng >= -161 && lng <= -154) return "US";
  // Most of Canada sits at or above 49°N. Southern Canadian cities are resolved from place text.
  if (lat >= 49 && lat <= 83.2 && lng >= -141.1 && lng <= -52.6) return "CA";
  if (lat >= 24.4 && lat <= 49.4 && lng >= -124.9 && lng <= -66.8) return "US";
  return null;
}

export function countryFromPlaceText(text?: string | null): CountryCode | null {
  const value = String(text || "")
    .toLowerCase()
    .replace(/[^a-z0-9.\s]/g, " ");
  if (!value.trim()) return null;
  if (INDIA_PLACE.test(value)) return "IN";
  if (CANADA_PLACE.test(value)) return "CA";
  if (US_PLACE.test(value)) return "US";
  return null;
}

export function countryFromPhoneCode(phoneCode?: string | null): CountryCode | null {
  const code = String(phoneCode || "").trim();
  if (code === "+91" || code === "91") return "IN";
  return null;
}

type CoordPair = { lat?: number | null; lng?: number | null };

/** GeoJSON stores [lng, lat]. */
export function countryFromGeoPoint(coordinates?: number[] | null): CountryCode | null {
  if (!coordinates || coordinates.length < 2) return null;
  return countryFromCoords(coordinates[1], coordinates[0]);
}

/**
 * Account market follows the person's real place: map pin, saved location,
 * listing address. Phone +91 is a fallback. IP / VPN country is not used.
 */
export function resolveUserMarket(input: {
  countryCode?: string | null;
  location?: string | null;
  phoneCode?: string | null;
  addressText?: string | null;
  addressCoords?: CoordPair | null;
  listingTexts?: Array<string | null | undefined>;
  listingCoords?: Array<number[] | null | undefined>;
}): CountryCode {
  const fromAddressPin = countryFromCoords(input.addressCoords?.lat, input.addressCoords?.lng);
  if (fromAddressPin) return fromAddressPin;

  for (const point of input.listingCoords || []) {
    const fromListing = countryFromGeoPoint(point);
    if (fromListing) return fromListing;
  }

  const fromAddress = countryFromPlaceText(input.addressText);
  if (fromAddress) return fromAddress;

  const fromLocation = countryFromPlaceText(input.location);
  if (fromLocation) return fromLocation;

  for (const text of input.listingTexts || []) {
    const fromListingText = countryFromPlaceText(text);
    if (fromListingText) return fromListingText;
  }

  const fromPhone = countryFromPhoneCode(input.phoneCode);
  if (fromPhone) return fromPhone;

  const stored = String(input.countryCode || "")
    .trim()
    .toUpperCase();
  if (stored === "US" || stored === "CA" || stored === "IN") return stored;
  return "IN";
}

export function inferBrowseCountry(input: {
  countryCode?: string | null;
  text?: string | null;
  lat?: number | null;
  lng?: number | null;
}): CountryCode {
  return (
    countryFromCoords(input.lat, input.lng) ||
    countryFromPlaceText(input.text) ||
    resolveUserMarket({ countryCode: input.countryCode })
  );
}
