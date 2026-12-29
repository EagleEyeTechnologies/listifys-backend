export const LISTING_TITLE_MIN = 3;

const DUMMY_TITLES = new Set([
  "abc",
  "abcd",
  "abcde",
  "abcdef",
  "asdf",
  "asdfg",
  "asdfgh",
  "qwer",
  "qwerty",
  "test",
  "testing",
  "dummy",
  "sample",
  "title",
  "listing",
  "xxx",
  "xyz",
  "aaa",
  "none",
  "na",
]);

/** Reject short, repeated, or placeholder listing titles. */
export function listingTitleError(value: string): string | null {
  const title = String(value || "")
    .trim()
    .replace(/\s+/g, " ");
  if (title.length < LISTING_TITLE_MIN) {
    return `Add a title of at least ${LISTING_TITLE_MIN} characters`;
  }

  const compact = title.toLowerCase().replace(/[^a-z0-9]/g, "");
  if (compact.length < LISTING_TITLE_MIN) {
    return "Enter a clear title with letters or numbers";
  }
  if (/^(.)\1+$/.test(compact) || /(.)\1{4,}/.test(compact)) {
    return "Enter a meaningful title instead of repeated characters";
  }

  const counts = new Map<string, number>();
  for (const ch of compact) counts.set(ch, (counts.get(ch) || 0) + 1);
  let top = 0;
  for (const count of counts.values()) {
    if (count > top) top = count;
  }
  if (compact.length >= 6 && top / compact.length >= 0.75) {
    return "Enter a meaningful title instead of repeated characters";
  }
  if (DUMMY_TITLES.has(compact) || DUMMY_TITLES.has(title.toLowerCase())) {
    return "Enter a clear listing title";
  }
  return null;
}
