import { useEffect, useState } from "preact/hooks";
import MarkdownViewer from "../markdown-viewer";
import { getLocalMarkdown } from "../../lib/content-registry";

interface Props {
  params: { slug: string };
}

export default function NotePage({ params }: Props) {
  const [markdown, setMarkdown] = useState("");

  useEffect(() => {
    // Fetches from Vite bundle or IndexedDB (Zero network requests)
    getLocalMarkdown(params.slug).then((text) => {
      if (text) {
        setMarkdown(text);
      } else {
        setMarkdown(`# 404\nNote "${params.slug}" not found.`);
      }
    });
  }, [params.slug]);

  if (!markdown) return <div className="loading loading-spinner"></div>;

  return <MarkdownViewer markdown={markdown} />;
}
