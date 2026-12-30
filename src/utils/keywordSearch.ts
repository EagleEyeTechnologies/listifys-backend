export function escapeRegex(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Match a whole word so "cat" finds "cat" / "cats", not "catering" or "category".
 * Optional plural covers everyday listing titles.
 */
export function keywordPattern(form: string) {
  const escaped = escapeRegex(form);
  if (form.endsWith("s") || form.endsWith("x") || form.length <= 2) {
    return `\\b${escaped}\\b`;
  }
  return `\\b${escaped}(?:s|es)?\\b`;
}

export function keywordForms(word: string, synonyms: Record<string, string[]> = {}) {
  const lower = word.toLowerCase();
  const forms = [lower];
  if (lower.length > 3 && lower.endsWith("s") && !lower.endsWith("ss")) {
    forms.push(lower.slice(0, -1));
  }
  for (const form of [...forms]) forms.push(...(synonyms[form] || []));
  return [...new Set(forms)];
}

export function keywordRegex(word: string, synonyms: Record<string, string[]> = {}) {
  return new RegExp(keywordForms(word, synonyms).map(keywordPattern).join("|"), "i");
}
