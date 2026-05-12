import { useEffect, useState } from "preact/hooks";
import { processMarkdown } from "../lib/markdown";
import LinkPreviewWrapper from "./link-preview-wrapper";

interface Props {
  markdown: string;
}

export default function MarkdownViewer({ markdown }: Props) {
  const [html, setHtml] = useState("");

  useEffect(() => {
    setHtml(processMarkdown(markdown));
  }, [markdown]);

  return (
    <LinkPreviewWrapper>
      <div dangerouslySetInnerHTML={{ __html: html }} />
    </LinkPreviewWrapper>
  );
}
