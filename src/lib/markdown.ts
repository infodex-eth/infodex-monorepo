import { marked } from "marked";
import DOMPurify from "dompurify";
import { getLocalMarkdown } from "./content-registry";

// Security Hook: Prevent Tabnabbing & enforce secure external links
DOMPurify.addHook("afterSanitizeAttributes", function (node) {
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
});

export function processMarkdown(rawText: string): string {
  let text = rawText;

  // 1. Convert Obsidian block ids: "Some text ^12345" -> "Some text <span id="block-12345"></span>"
  // Prefixing with "block-" prevents DOM clobbering (overriding window/document globals)
  text = text.replace(/ \^([a-zA-Z0-9-]+)$/gm, ' <span id="block-$1"></span>');

  // 2. Convert [[Page#^blockid|Alias]] or [[Page]]
  text = text.replace(/\[\[([^\]]+)\]\]/g, (_match, inner) => {
    const [linkTarget, display] = inner.split("|");
    let [page, hash] = linkTarget.split("#");

    let cleanHash = hash ? hash.replace("^", "") : "";

    const textDisplay = display || linkTarget;
    // Prevents breaking out of the href attribute
    const href = encodeURI(`/notes/${page}`);

    // Prevents breaking out of the data-block attribute
    const safeHash = cleanHash.replace(/"/g, "&quot;");

    // Prefix the target lookup to match our safe block IDs
    const blockAttr = safeHash ? `data-block="block-${safeHash}"` : "";

    return `<a href="${href}" data-internal="true" ${blockAttr}>${textDisplay}</a>`;
  });

  const rawHtml = marked.parse(text, { breaks: true, gfm: true }) as string;

  return DOMPurify.sanitize(rawHtml, {
    ADD_ATTR: ["data-internal", "data-block", "id"],
    FORBID_ATTR: ["style"], // Prevent CSS overlay injection (Phishing/UI Redressing)
  });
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
