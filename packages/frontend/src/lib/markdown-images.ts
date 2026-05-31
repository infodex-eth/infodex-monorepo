// Inline-image token collapsing for the publish markdown editor.
//
// A pasted / dropped / picked image is embedded into `/public.md` as a
// `data:<mime>;base64,<...payload...>` URL — often multiple KB. Showing that
// blob verbatim in the editor textarea drowns out the actual prose, so the
// editor inserts a short COLLAPSED token instead and keeps the real data URL
// in a side-map (`InlineImageMap`) held in form state. The token is expanded
// back to the full data URL at the two read points that need real bytes:
// the in-editor Markdown preview, and the `TextEncoder().encode(...)` that
// produces the uploaded `/public.md`. The published artifact is therefore
// byte-identical to inlining the data URL directly.
//
// Token shape: `data:<mime>;base64,...#<n>` — the literal `...` the user sees,
// plus a numeric id so several images on the page stay distinct (and so the
// expand step can look each one up). The `data:<mime>;base64,` prefix is
// cosmetic (it lets the author still see it's e.g. an svg); expansion replaces
// the WHOLE token with the mapped data URL.

export type InlineImageMap = Record<string, string>; // id (digits) -> full data URL

// Anchored on the literal `...#<digits>` sentinel. The mime run uses
// `[^()\s]` so it can never cross a markdown image URL's closing `)` or a
// space into an adjacent token — `(\d+)` captures the full id, so `...#1`
// and `...#10` never collide.
const TOKEN_RE = /data:[^()\s]*;base64,\.\.\.#(\d+)/g;

/** Build the collapsed token that goes in the editor text for image `id`. */
export function inlineImageToken(id: number, mime: string): string {
  return `data:${mime};base64,...#${id}`;
}

/** Replace every collapsed token in `md` with its full data URL from `images`.
 *  A token with no map entry (e.g. the author hand-edited or broke it) is
 *  left untouched rather than dropped. */
export function expandInlineImages(md: string, images: InlineImageMap): string {
  return md.replace(TOKEN_RE, (whole, id: string) => images[id] ?? whole);
}
