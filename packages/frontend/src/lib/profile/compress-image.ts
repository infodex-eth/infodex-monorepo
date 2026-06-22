// Client-side image compression for profile avatars/backdrops (M23.11).
//
// The publish/upload story for profile images deliberately mirrors the text
// manifest: ALWAYS free-tier. A profile image is run through this canvas
// pipeline first so the resulting bytes sit comfortably under Turbo's ~100 KiB
// free gate — no wallet top-up popup, no credit poll, the same path as
// `uploadProfileManifest`. `uploadProfileImage`'s `getCost` guard is the hard
// backstop: if compression somehow overshoots, the upload throws rather than
// silently funding.
//
// Pipeline: decode the File → draw onto a `<canvas>` scaled so the longest edge
// is within a cap (avatar 512px, backdrop 1600px) → `toBlob('image/webp', q)`,
// stepping quality (and, if still too big, dimensions) down until the blob fits
// `targetBytes`. No new dependency — the Canvas API is built in. Throws a
// friendly error for inputs too detailed to fit (or a non-image File).
//
// Not unit-tested: happy-dom has no real canvas encoder, so this is exercised
// only in a real browser (the manual Sepolia walkthrough).

export interface CompressImageOptions {
  /** Longest-edge pixel cap before quality stepping begins. */
  readonly maxEdge: number;
  /** Output size ceiling in bytes. Defaults to `DEFAULT_TARGET_BYTES`. */
  readonly targetBytes?: number;
}

export interface CompressedImage {
  readonly bytes: Uint8Array;
  /** The actual encoder output type — `image/webp` where supported, else
   *  whatever the browser fell back to (older Safari emits PNG). */
  readonly contentType: string;
}

/** Comfortably below the ~100 KiB free-upload gate (`FREE_UPLOAD_MAX_BYTES`),
 *  leaving margin for the ANS-104 data-item envelope (owner + signature + tags)
 *  that rides on top of these raw bytes. */
export const DEFAULT_TARGET_BYTES = 90 * 1024;

/** Square-ish, small — an avatar is rendered at ~80px, so 512px is generous. */
export const AVATAR_COMPRESS: CompressImageOptions = { maxEdge: 512 };

/** A wide banner — 1600px covers typical full-width hero displays. */
export const BACKDROP_COMPRESS: CompressImageOptions = { maxEdge: 1600 };

/** Quality ladder for the WebP encoder, high→low. */
const QUALITY_STEPS = [0.85, 0.7, 0.55, 0.45] as const;

/** Extra dimension fallbacks if the quality ladder alone can't fit a very
 *  detailed image at the requested `maxEdge`. `1` is the requested cap. */
const SCALE_STEPS = [1, 0.75, 0.5] as const;

/** Decode a `File` to a drawable source. Prefers `createImageBitmap` (fast,
 *  off-thread) and falls back to an `<img>` + object URL for browsers without
 *  it. Throws a friendly error if the bytes aren't a decodable image. */
async function decodeImage(file: File): Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === "function") {
    try {
      const bitmap = await createImageBitmap(file);
      return { source: bitmap, width: bitmap.width, height: bitmap.height, release: () => bitmap.close() };
    } catch {
      // Fall through to the <img> path (some browsers reject certain types here).
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("That file isn't a readable image."));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

/** Scale `(w, h)` so the longest edge is ≤ `maxEdge`, never upscaling. */
function fit(w: number, h: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(w, h);
  const ratio = longest > maxEdge ? maxEdge / longest : 1;
  return { width: Math.max(1, Math.round(w * ratio)), height: Math.max(1, Math.round(h * ratio)) };
}

/** Promisified `canvas.toBlob`. Resolves null if the browser can't encode. */
function canvasToBlob(canvas: HTMLCanvasElement, type: string, quality: number): Promise<Blob | null> {
  return new Promise((resolve) => canvas.toBlob((b) => resolve(b), type, quality));
}

/** Compress `file` to WebP bytes under `targetBytes`, capping the longest edge
 *  at `opts.maxEdge`. Steps quality — and, only if needed, dimensions — down
 *  until it fits; throws a friendly error if even the smallest/lowest-quality
 *  render can't. */
export async function compressImage(
  file: File,
  opts: CompressImageOptions
): Promise<CompressedImage> {
  const targetBytes = opts.targetBytes ?? DEFAULT_TARGET_BYTES;
  const decoded = await decodeImage(file);
  try {
    if (!decoded.width || !decoded.height) {
      throw new Error("That image has no dimensions to compress.");
    }
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("Couldn't process the image — your browser blocked canvas access.");

    for (const scale of SCALE_STEPS) {
      const { width, height } = fit(
        Math.round(decoded.width * scale),
        Math.round(decoded.height * scale),
        opts.maxEdge
      );
      canvas.width = width;
      canvas.height = height;
      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(decoded.source, 0, 0, width, height);

      for (const quality of QUALITY_STEPS) {
        const blob = await canvasToBlob(canvas, "image/webp", quality);
        if (blob && blob.size <= targetBytes) {
          return {
            bytes: new Uint8Array(await blob.arrayBuffer()),
            // Use the real output type — older Safari ignores the webp request
            // and emits PNG; mis-tagging would still render but be inaccurate.
            contentType: blob.type || "image/webp",
          };
        }
      }
    }
    throw new Error(
      "This image is too detailed to fit the free upload limit — try a smaller or simpler image, or paste an image URL instead."
    );
  } finally {
    decoded.release();
  }
}
