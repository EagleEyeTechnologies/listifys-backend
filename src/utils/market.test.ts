import { describe, expect, it } from "vitest";
import { countryFromCoords, countryFromPlaceText, resolveUserMarket } from "./market.js";

describe("countryFromCoords", () => {
  it("maps Morrisville and Hyderabad pins to the right market", () => {
    expect(countryFromCoords(35.8237, -78.8256)).toBe("US");
    expect(countryFromCoords(17.385, 78.4867)).toBe("IN");
  });
});

describe("countryFromPlaceText", () => {
  it("reads US and India places from saved locations", () => {
    expect(countryFromPlaceText("Morrisville")).toBe("US");
    expect(countryFromPlaceText("Raleigh")).toBe("US");
    expect(countryFromPlaceText("Dwaraka Park View, Hyderabad")).toBe("IN");
  });
});

describe("resolveUserMarket", () => {
  it("prefers a US listing pin over a stale India account market", () => {
    expect(
      resolveUserMarket({
        countryCode: "IN",
        location: "Morrisville",
        listingCoords: [[-78.8255621, 35.823483]],
      }),
    ).toBe("US");
  });

  it("keeps Hyderabad sellers in India", () => {
    expect(
      resolveUserMarket({
        countryCode: "US",
        location: "Hyderabad, Telangana",
        listingCoords: [[78.4074687, 17.4909256]],
      }),
    ).toBe("IN");
  });
});
