import { useEffect, useState } from "preact/hooks";
import { processMarkdown } from "../lib/markdown";
import LinkPreviewWrapper from "./link-preview-wrapper";

interface Props {
  markdown: string;
  /** Untrusted publisher content. Defangs links to non-clickable text and
   *  renders WITHOUT the hover-preview wrapper so no preview / setLocation
   *  fires on attacker-controlled hrefs. */
  safe?: boolean;
}

export default function MarkdownViewer({ markdown, safe = false }: Props) {
  const [html, setHtml] = useState("");

  useEffect(() => {
    setHtml(processMarkdown(markdown, { safe }));
  }, [markdown, safe]);

  // The `prose` marker class is what the `.prose img[height]` rules in
  // index.css hook onto, so every render site (public listing page, buy panel,
  // editor preview, notes) sizes `![alt|H]` images identically. No Typography
  // plugin is installed, so `prose` carries no other styling here.

  // In safe mode there are no internal links to preview, and we must not let
  // LinkPreviewWrapper hover/navigate on attacker hrefs — render the sanitized
  // HTML bare.
  if (safe) {
    return <div class="prose max-w-none" dangerouslySetInnerHTML={{ __html: html }} />;
  }

  return (
    <LinkPreviewWrapper>
      <div class="prose max-w-none" dangerouslySetInnerHTML={{ __html: html }} />
    </LinkPreviewWrapper>
  );
}
