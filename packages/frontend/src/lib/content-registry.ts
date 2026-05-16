import { get } from "idb-keyval";

// 1. Load static markdown files at build-time using Vite (No network requests!)
// This bundles all .md files in src/content directly into your app.
const staticFiles = import.meta.glob("../content/*.md", {
  query: "?raw",
  import: "default",
  eager: true,
});

const fileRegistry: Record<string, string> = {};

for (const path in staticFiles) {
  const slug = path.split("/").pop()?.replace(".md", "");
  if (slug) {
    fileRegistry[slug] = staticFiles[path] as string;
  }
}

// 2. Hybrid fetcher: Checks IndexedDB first (user-edited files), then falls back to static bundle
export async function getLocalMarkdown(slug: string): Promise<string> {
  try {
    // Check if the user has a modified version saved locally via idb-keyval
    const userSavedFile = await get(`md_${slug}`);
    if (userSavedFile) return userSavedFile;
  } catch (err) {
    console.error("Failed to read from IndexedDB", err);
  }

  // Fallback to the bundled static files
  return fileRegistry[slug] || "";
}
