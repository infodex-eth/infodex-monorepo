// Generate the infodex PNG/ICO asset kit from the committed SVG sources
// (scripts/branding/{icon,icon-maskable,og}.svg) into public/. Committed script so
// the kit is reproducible; run with `pnpm branding:gen`.
//
// Requires the `sharp` (SVG→PNG rasteriser) + `png-to-ico` (multi-size .ico)
// devDeps. No SVG→PNG converter ships with the repo otherwise, so this is the one
// source of truth for the generated raster assets. Re-run after editing any source
// SVG (e.g. an accent-color change).

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import sharp from "sharp";
import pngToIco from "png-to-ico";

const here = dirname(fileURLToPath(import.meta.url));
const brandingDir = join(here, "branding");
const publicDir = join(here, "..", "public");

const iconSvg = await readFile(join(brandingDir, "icon.svg"));
const maskableSvg = await readFile(join(brandingDir, "icon-maskable.svg"));
const ogSvg = await readFile(join(brandingDir, "og.svg"));

// Rasterise SVGs at a high density so the downscaled PNGs stay crisp.
const DENSITY = 384;

/** Rasterise an SVG buffer to a `w`×`h` PNG file under public/. */
async function png(svg, out, width, height = width) {
  await sharp(svg, { density: DENSITY })
    .resize(width, height, { fit: "fill" })
    .png()
    .toFile(join(publicDir, out));
  console.log(`  ✓ ${out} (${width}×${height})`);
}

/** Rasterise the icon SVG to a raw square PNG buffer (for the .ico assembly). */
function iconPngBuffer(size) {
  return sharp(iconSvg, { density: DENSITY }).resize(size, size).png().toBuffer();
}

console.log("Generating infodex asset kit → public/");

// Square icons cut from the rounded-square mark.
await png(iconSvg, "apple-touch-icon.png", 180);
await png(iconSvg, "icon-192.png", 192);
await png(iconSvg, "icon-512.png", 512);
await png(iconSvg, "avatar-512.png", 512); // X / Discord / GitHub profile pic

// Maskable (full-bleed azure so the launcher mask can crop it safely).
await png(maskableSvg, "icon-512-maskable.png", 512);

// Social card (1200×630).
await png(ogSvg, "og-image.png", 1200, 630);

// Multi-size favicon.ico (16/32/48) — resolves the /favicon.ico health-ping in
// network-status-provider.tsx (only favicon.svg shipped before).
const icoSizes = [16, 32, 48];
const icoBuffers = await Promise.all(icoSizes.map(iconPngBuffer));
await writeFile(join(publicDir, "favicon.ico"), await pngToIco(icoBuffers));
console.log(`  ✓ favicon.ico (${icoSizes.join("/")})`);

console.log("Done.");
