// Generic URL guards shared across unrelated features (publisher profiles,
// dispute evidence links). Kept in a neutral module so e.g. court code does not
// have to import from `lib/profile`.

/** Accept a string only if it parses as an `http:`/`https:` URL, returning the
 *  normalised form; otherwise `undefined`. Rejects `javascript:`, `data:`,
 *  `vbscript:`, `ar://`, relative paths, whitespace-only, and anything
 *  non-string — the one defence between an attacker-controlled string and a
 *  viewer's `<img src>` / `<a href>`. */
export function safeHttpUrl(u: unknown): string | undefined {
  if (typeof u !== "string") return undefined;
  const s = u.trim();
  if (!s) return undefined;
  try {
    const url = new URL(s);
    return url.protocol === "http:" || url.protocol === "https:" ? url.toString() : undefined;
  } catch {
    return undefined;
  }
}
