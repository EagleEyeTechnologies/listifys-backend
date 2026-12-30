import { describe, expect, it } from "vitest";
import { keywordRegex } from "./keywordSearch.js";

describe("keywordRegex", () => {
  it("matches the word cat without matching catering", () => {
    const rx = keywordRegex("cat");
    expect(rx.test("Lego CAT D11")).toBe(true);
    expect(rx.test("two cats or two small dogs")).toBe(true);
    expect(rx.test("Authentic Indian Food Catering Services")).toBe(false);
    expect(rx.test("category browse")).toBe(false);
  });
});
