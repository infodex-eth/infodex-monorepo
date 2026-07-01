import { Marked, type Tokens } from "marked";
import DOMPurify, { type Config } from "dompurify";
import { getLocalMarkdown } from "./content-registry";

// Sanitize config for UNTRUSTED (safe-mode) markdown. The `UNTRUSTED_RENDER` flag
// is threaded PER-CALL — it rides on the sanitize config object, which DOMPurify
// hands to every hook as the 3rd argument (see the IMG hook below). This replaces
// the old module-global `untrustedRender` boolean, which was correct only because
// nothing awaited between setting it and the synchronous sanitize; a per-call flag
// on the config can never desync from the in-flight render (L4).
type SafeSanitizeConfig = Config & { UNTRUSTED_RENDER?: boolean };

// Security Hook: Prevent Tabnabbing & enforce secure external links
DOMPurify.addHook("afterSanitizeAttributes", function (node, _event, config) {
  // Read the untrusted flag off THIS sanitize call's config (threaded per-call,
  // never a module global) so it always matches the in-flight render.
  const untrustedRender = (config as SafeSanitizeConfig).UNTRUSTED_RENDER === true;
  // Untrusted (safe-mode) content: strip every remote resource reference from any
  // surviving element so only inline data: images can load. This backstops the tag
  // allow-list at the ATTRIBUTE level — a tag that slips through (e.g. a <source>
  // re-parented out of <picture>) still cannot auto-fetch a URL, and it closes
  // raw-HTML <img>/<video>/… that bypass safeImageRenderer.
  if (untrustedRender && node.nodeType === 1) {
    for (const attr of ["src", "srcset", "poster", "data", "href", "xlink:href", "background"]) {
      const v = node.getAttribute(attr);
      if (v && !/^data:image\//i.test(v)) node.removeAttribute(attr);
    }
  }

  if (node.tagName === "A") {
    const href = node.getAttribute("href");
    if (!href) return;

    try {
      // Evaluate the actual destination of the link relative to our app's origin
      const url = new URL(href, window.location.origin);
      const isExternal = url.origin !== window.location.origin;

      if (isExternal) {
        // Force secure external link behavior
        node.setAttribute("target", "_blank");
        node.setAttribute("rel", "noopener noreferrer");

        // If an attacker tried to spoof this to bypass routing, strip it
        node.removeAttribute("data-internal");
      }
    } catch (e) {
      // If the URL fails to parse entirely, it's safer to strip the href
      // or leave it to standard DOMPurify sanitization.
      node.removeAttribute("href");
      node.removeAttribute("data-internal");
    }
  }

  // Per-image sizing: `![alt|H]` reaches here as `<img height="H">` — a
  // presentational attr that Tailwind preflight's `img{height:auto}` defeats.
  // Translate the validated height into an inline `max-height`, which outranks
  // preflight in every browser (a CSS rule can't, since it can't read the
  // per-image px value). Width stays auto (preflight supplies `max-width:100%`)
  // so aspect ratio is preserved and the image caps to its container. The value
  // is digits-only, so there's no style-injection surface; any author-supplied
  // `style` was already stripped by FORBID_ATTR (this hook runs after attribute
  // sanitization, so the `style` we add here sticks).
  if (node.tagName === "IMG") {
    const h = node.getAttribute("height");
    if (h && /^\d+$/.test(h)) {
      const px = Math.min(parseInt(h, 10), 2000);
      node.setAttribute("style", `max-height:${px}px`);
    }
  }
});

/** Escape for both HTML text content and double-quoted attribute values. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** Image renderer shared by both modes. Supports `![alt|H](url)` where a
 *  trailing `|<digits>` in the alt is a max display height in px, emitted here
 *  as a `height` attribute and turned into an inline `max-height` by the
 *  `afterSanitizeAttributes` hook above (width stays auto so aspect ratio is
 *  preserved and the image caps to its container). The `|H` suffix is anchored
 *  at the end so a literal `|` elsewhere in the alt is preserved. src/alt/title
 *  are HTML-escaped; DOMPurify still sanitizes the final `src` against its URI
 *  allow-list. */
function imageRenderer({ href, title, text }: Tokens.Image): string {
  let alt = text ?? "";
  let height: string | null = null;
  const m = alt.match(/\|(\d+)$/);
  if (m && m.index !== undefined) {
    height = m[1];
    alt = alt.slice(0, m.index);
  }
  const titleAttr = title ? ` title="${escapeHtml(title)}"` : "";
  const heightAttr = height ? ` height="${height}"` : "";
  return `<img src="${escapeHtml(href ?? "")}" alt="${escapeHtml(alt)}"${titleAttr}${heightAttr}>`;
}

/** Safe-mode link renderer: render untrusted publisher links as NON-clickable
 *  `label (url)` plain text instead of an `<a>`. gfm autolinks (where
 *  `text === href`) collapse to just the URL once. */
function safeLinkRenderer({ href, text }: Tokens.Link): string {
  const url = href ?? "";
  if (text === url) return escapeHtml(url);
  return `${escapeHtml(text ?? "")} (${escapeHtml(url)})`;
}

/** Safe-mode image renderer: an inline `data:image/...` image (the only kind the
 *  publish editor produces — see markdown-images.ts) renders normally; any remote
 *  or other-scheme image is defanged to NON-clickable `[img] alt (url)` text,
 *  never an `<img>` that would auto-fetch the URL and leak the viewer's IP. Mirrors
 *  safeLinkRenderer; the raw-HTML `<img>` bypass is closed by the IMG hook above. */
function safeImageRenderer(token: Tokens.Image): string {
  const href = token.href ?? "";
  if (/^data:image\//i.test(href)) return imageRenderer(token); // inline screenshot — safe
  const alt = (token.text ?? "").replace(/\|\d+$/, ""); // drop the trailing |H height suffix
  const label = alt ? `${escapeHtml(alt)} ` : "";
  return `[img] ${label}(${escapeHtml(href)})`;
}

const MARKED_OPTS = { breaks: true, gfm: true } as const;

// Two parser instances. The default (trusted) parser keeps clickable links and
// remote images; the safe parser defangs both links and remote images to plain
// text (only inline data: images survive). Built once at module load.
const markedDefault = new Marked(MARKED_OPTS);
markedDefault.use({ renderer: { image: imageRenderer } });

const markedSafe = new Marked(MARKED_OPTS);
markedSafe.use({ renderer: { image: safeImageRenderer, link: safeLinkRenderer } });

// Strict allow-list for UNTRUSTED (safe-mode) markdown: the only resource-bearing
// tag permitted is <img> (and the IMG hook gates its src to inline data: only), so
// no <a>/<svg>/<video>/<audio>/<source>/<picture>/<iframe>/<object>/<form>/<input>
// can survive to auto-load a remote URL. Benign formatting + GFM tables are kept.
const SAFE_TAGS = [
  "p", "br", "hr", "h1", "h2", "h3", "h4", "h5", "h6",
  "strong", "em", "b", "i", "del", "s", "code", "pre", "blockquote",
  "ul", "ol", "li", "table", "thead", "tbody", "tfoot", "tr", "th", "td",
  "img", "span",
];
const SAFE_ATTR = ["id", "alt", "title", "width", "height", "src", "colspan", "rowspan", "scope", "align"];

/** Render markdown to sanitized HTML.
 *
 *  `opts.safe` (default false) is for UNTRUSTED publisher content: links are
 *  rendered as non-clickable `label (url)` text (both `[md](links)` and
 *  `[[wikilinks]]`), remote images are defanged to `[img] alt (url)` text, and a
 *  strict tag allow-list (only formatting + `<img>`, with `<img src>` gated to
 *  inline `data:` by the hook) drops any raw-HTML anchor, media, embed, or SVG so
 *  nothing remote can auto-load. Trusted local notes use the default permissive
 *  mode with live links and remote images. */
export function processMarkdown(rawText: string, opts: { safe?: boolean } = {}): string {
  const safe = opts.safe ?? false;
  let text = rawText;

  // 1. Convert Obsidian block ids: "Some text ^12345" -> "Some text <span id="block-12345"></span>"
  // Prefixing with "block-" prevents DOM clobbering (overriding window/document globals)
  text = text.replace(/ \^([a-zA-Z0-9-]+)$/gm, ' <span id="block-$1"></span>');

  // 2. Convert [[Page#^blockid|Alias]] or [[Page]]
  text = text.replace(/\[\[([^\]]+)\]\]/g, (_match, inner) => {
    const [linkTarget, display] = inner.split("|");
    const [page, hash] = linkTarget.split("#");
    const cleanHash = hash ? hash.replace("^", "") : "";
    const textDisplay = display || linkTarget;
    // Prevents breaking out of the href attribute
    const href = encodeURI(`/notes/${page}`);

    if (safe) {
      // Untrusted source: emit non-clickable `label (url)` text, never an <a>.
      return `${textDisplay} (${href})`;
    }

    // Prevents breaking out of the data-block attribute
    const safeHash = cleanHash.replace(/"/g, "&quot;");
    // Prefix the target lookup to match our safe block IDs
    const blockAttr = safeHash ? `data-block="block-${safeHash}"` : "";

    return `<a href="${href}" data-internal="true" ${blockAttr}>${textDisplay}</a>`;
  });

  const rawHtml = (safe ? markedSafe : markedDefault).parse(text) as string;

  if (!safe) {
    // Trusted (local notes) content keeps the permissive default. The IMG hook
    // re-adds a validated max-height AFTER sanitization, so FORBID_ATTR:["style"]
    // still lets the per-image size through.
    return DOMPurify.sanitize(rawHtml, {
      ADD_ATTR: ["data-internal", "data-block", "id", "width", "height"],
      FORBID_ATTR: ["style"], // Prevent CSS overlay injection (Phishing/UI Redressing)
    });
  }

  // Untrusted content: strict allow-list so the ONLY tag that can reference a
  // resource is <img> (gated to data: by the hook). Sanitize TWICE — DOMPurify keeps
  // the *content* of a removed wrapper (e.g. a <source> re-parented out of
  // <picture>) without re-sanitizing it in the same pass; the second pass iterates
  // the flattened tree so the hook's attribute strip runs on every surviving node
  // and any disallowed tag is dropped.
  // `UNTRUSTED_RENDER: true` rides on the config so the IMG hook (which strips every
  // remote resource ref) fires for THIS render only — threaded per-call, not global.
  const safeConfig: SafeSanitizeConfig = {
    ALLOWED_TAGS: SAFE_TAGS,
    ALLOWED_ATTR: SAFE_ATTR,
    FORBID_ATTR: ["style"],
    UNTRUSTED_RENDER: true,
  };
  return DOMPurify.sanitize(DOMPurify.sanitize(rawHtml, safeConfig), safeConfig);
}

// Generates the preview snippet using our local registry
export async function getPreviewContent(pageSlug: string, blockId: string | null): Promise<string> {
  const markdownText = await getLocalMarkdown(pageSlug);

  if (!markdownText) {
    return '<div><p class="text-error font-medium">Not found</p></div>';
  }

  const html = processMarkdown(markdownText);
  const doc = new DOMParser().parseFromString(html, "text/html");

  if (blockId) {
    // blockId here is already safely prefixed as "block-12345" from the Wrapper
    const el = doc.getElementById(blockId);
    if (el) {
      if (el.tagName === "SPAN" && el.parentElement) {
        return el.parentElement.outerHTML;
      }
      return el.outerHTML;
    }
    return '<div><p class="text-warning font-medium">Referenced section not found</p></div>';
  }

  const firstPara = doc.querySelector("p");
  return firstPara ? firstPara.outerHTML : '<div class="opacity-50 italic">No content</div>';
}
