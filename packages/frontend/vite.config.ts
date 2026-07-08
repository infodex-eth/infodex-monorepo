import path from "path";
import { createHash } from "node:crypto";
import tailwindcss from "@tailwindcss/vite";
import preact from "@preact/preset-vite";
import ViteMinifyPlugin from "vite-plugin-html-minifier-terser";
import { defineConfig, type Plugin } from "vite";
import { visualizer } from "rollup-plugin-visualizer";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// M6 deviation from prior single-file build: large, page-scoped libraries
// (the Zama relayer SDK + its WASM, Turbo bundler in M7) are split into
// their own dynamically-imported chunks so the base bundle stays small and
// these payloads only load when the publish page is exercised. The Arweave
// constraint is preserved by uploading each emitted asset and uniting them
// under a single ANS-104 manifest at deploy time — the relative `base: "./"`
// keeps asset paths manifest-friendly. Static assets that ship with every
// page (CSS, the main app JS) remain inlined into index.html so the home /
// listing pages still resolve from a single fetch.

// Build-only Content-Security-Policy backstop (H2). The app ships as a static
// Arweave bundle with no header-capable origin, so the portable channel is a
// `<meta http-equiv>` — which CANNOT be hardcoded in index.html because a fixed
// CSP breaks `vite dev` (HMR needs inline scripts, eval, and ws:). This plugin
// therefore injects it ONLY into the production `dist/index.html`.
//
// It runs in `generateBundle` with `enforce:"post"` AFTER
// vite-plugin-html-minifier-terser (which also minifies in a post
// `generateBundle`), so it hashes the inline theme-init script in its FINAL,
// minified form. That sha256 lets `script-src` omit `'unsafe-inline'`/`'eval'`,
// so an injected `javascript:`/inline `<script>` cannot execute — an
// independent backstop for the dispute-evidence (H1) and image vectors.
// `'wasm-unsafe-eval'` is required for the Zama FHE WASM. NOTE: the FHE
// wasm-bindgen glue (fhe-sdk/web/workerHelpers chunks) contains `new Function`
// host shims, which `'wasm-unsafe-eval'` does NOT permit. If the live Sepolia
// FHE test reports a CSP `new Function`/eval violation (encrypt or userDecrypt),
// add `'unsafe-eval'` to `scriptSrc` below — it does NOT re-open H1 (the
// `javascript:`/inline vectors stay blocked by the absence of `'unsafe-inline'`),
// and the app has no attacker-reachable `eval()` sink. `img-src` is
// `'self' data: blob:` (no remote: markdown defangs untrusted remote images,
// profile images are permaweb→blob:, ArweaveImage renders blob:). `connect-src`
// stays permissive (`https: wss:`) for the dynamic RPC/relayer/Turbo/gateway/
// EIP-6963 origins. Header-only directives (frame-ancestors, X-Content-Type-
// Options: nosniff, Referrer-Policy) can't be set via <meta> — a header-capable
// host/CDN should add `frame-ancestors 'none'` + nosniff + a Referrer-Policy.
function injectCspMeta(): Plugin {
  const policy = (scriptSrc: string) =>
    [
      "default-src 'self'",
      `script-src ${scriptSrc}`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self' https: wss:",
      "worker-src 'self' blob:",
      "object-src 'none'",
      "base-uri 'self'",
      "form-action 'self'",
      "frame-src 'none'",
    ].join("; ");

  return {
    name: "inject-csp-meta",
    apply: "build",
    enforce: "post",
    generateBundle(_options, bundle) {
      for (const asset of Object.values(bundle)) {
        if (asset.type !== "asset" || !/\.html$/i.test(asset.fileName)) continue;
        const html =
          typeof asset.source === "string"
            ? asset.source
            : Buffer.from(asset.source).toString("utf8");

        // Hash every inline (src-less, non-empty) <script> so a strict
        // script-src admits them without 'unsafe-inline'. Only the theme-init
        // script is inline today; hashing all of them is future-proof.
        const hashes: string[] = [];
        const re = /<script(?![^>]*\bsrc[=\s>])[^>]*>([\s\S]+?)<\/script>/gi;
        for (let m = re.exec(html); m; m = re.exec(html)) {
          const body = m[1];
          if (!body.trim()) continue;
          hashes.push(`'sha256-${createHash("sha256").update(body, "utf8").digest("base64")}'`);
        }
        const scriptSrc = ["'self'", "'wasm-unsafe-eval'", ...hashes].join(" ");
        const meta =
          `<meta http-equiv="Content-Security-Policy" content="${policy(scriptSrc)}">` +
          `<meta name="referrer" content="strict-origin-when-cross-origin">`;

        // Inject as the FIRST <head> children so the policy governs every
        // element after it (including the inline theme script we just hashed).
        if (!/<head[^>]*>/i.test(html)) {
          this.warn(`inject-csp-meta: no <head> in ${asset.fileName}; CSP not injected`);
          continue;
        }
        asset.source = html.replace(/<head[^>]*>/i, (head) => `${head}${meta}`);
      }
    },
  };
}

export default defineConfig({
  // ARWEAVE REQUIREMENT: Relative paths for assets
  base: "./",

  // Remote-dev (REMOTE_DEV.md): allow the dev server to answer requests whose Host is a
  // Reverse-proxy MagicDNS name (<node>.<tailnet>.ts.net) — browsed directly over the tailnet or
  // fronted by `reverse-proxy serve` for HTTPS. Since Vite 5.4.12 / 6.0.9 the dev server rejects
  // non-localhost Host headers absent from server.allowedHosts (DNS-rebinding guard); the
  // leading-dot ".ts.net" scopes the allowance to the private tailnet (safer than `true`).
  // No effect on local/CI dev — localhost and IP hosts are always allowed.
  server: {
    // Bind 0.0.0.0 (IPv4) so `reverse-proxy serve` — which proxies to 127.0.0.1:5173 — can reach the
    // dev server. Without this Vite binds `localhost` only, which on Ubuntu resolves to IPv6
    // `[::1]`, unreachable from Serve's IPv4 127.0.0.1 → HTTP 502. Setting it here (not just via a
    // CLI `--host`) is the robust fix: `pnpm run dev -- --host` forwards the `--` literally so Vite
    // ignores the flag — config always wins. See REMOTE_DEV.md "Troubleshooting".
    host: true,
    allowedHosts: [".ts.net"],
  },

  plugins: [
    preact(),

    tailwindcss(),

    nodePolyfills({
      // Enable polyfills for specific globals and modules
      include: ["buffer", "process", "util", "crypto", "stream"],
      globals: {
        Buffer: true,
        global: true,
        process: true,
      },
      protocolImports: true, // Polyfill node: protocol imports
    }),

    // Minify HTML aggressively
    ViteMinifyPlugin({
      removeComments: true,
      collapseWhitespace: true,
      removeAttributeQuotes: true,
      minifyCSS: true,
      minifyJS: true,
    }),

    // Inject the production CSP (+ referrer) <meta> AFTER the minifier above, so
    // the inline theme script is hashed in its final minified form. Build-only.
    injectCspMeta(),

    visualizer({
      filename: "bundle-analysis.html",
      open: false,
      gzipSize: true,
      brotliSize: true,
    }),
  ],
  optimizeDeps: {
    include: [
      "vite-plugin-node-polyfills/shims/buffer",
      "vite-plugin-node-polyfills/shims/global",
      "vite-plugin-node-polyfills/shims/process",
      // arbundles' web ESM does `import base64url from "base64url"` (and
      // same-shape default imports against `secp256k1`, `keccak`, `bs58`).
      // Those leaves are CJS-only — `module.exports = X; module.exports.default
      // = X;`. Vite's on-demand transform of a CJS file reached via a raw
      // importer does not synthesize an ESM `default` export, so the browser
      // rejects the import with `does not provide an export named 'default'`.
      // Pre-bundling the arbundles web entry forces esbuild to inline the
      // leaves with proper CJS→ESM default interop. Defensive — Turbo's
      // pre-bundle (below) already transitively reaches arbundles via the bare
      // `@dha-team/arbundles` specifier and Turbo's `lib/esm/web/signer.js`
      // import; this entry guarantees `arweave-bundle.ts`'s own dynamic
      // `import("@dha-team/arbundles/web")` resolves to a pre-bundled chunk
      // even if Turbo is never touched first.
      "@dha-team/arbundles/web",
    ],
    // The Zama relayer SDK loads `tfhe_bg.wasm` / `kms_lib_bg.wasm` via
    // `new URL(..., import.meta.url)`. Vite pre-bundles ESM deps into
    // `node_modules/.vite/deps/`, stripping sibling assets — pre-bundling
    // makes the wasm URLs resolve into `.vite/deps/` where they don't exist,
    // the dev server SPA-falls-back to index.html, and `WebAssembly.instantiate`
    // dies on the HTML bytes (`<!do…` magic-word mismatch). Excluding keeps
    // `import.meta.url` pointed at the original package dir where the wasm
    // siblings live. Turbo SDK does **not** use `new URL(..., import.meta.url)`
    // and ships no wasm — leave it pre-bundled so esbuild can apply CJS→ESM
    // default interop to its arbundles transitive (see include comment above).
    // Production is unaffected — Rollup handles `new URL` correctly.
    exclude: ["@zama-fhe/relayer-sdk", "@zama-fhe/relayer-sdk/web"],
  },

  resolve: {
    alias: [{ find: "@", replacement: path.resolve(__dirname, "./src") }],
  },

  // The FHE worker (`src/lib/publish/fhe.worker.ts`) dynamically imports the
  // Zama relayer SDK, which is code-split into the `fhe-sdk` chunk. Code
  // splitting inside a worker requires ES output — the default "iife" worker
  // format can't represent it. Module workers (`{ type: "module" }`) are ESM
  // anyway, so this is consistent.
  worker: {
    format: "es",
  },

  build: {
    target: "esnext",
    minify: true, // esbuild minify (see esbuild.pure below for the console strip)
    cssCodeSplit: false,
    // Disable modulepreload entirely. Vite's default emits
    // `<link rel="modulepreload">` for every dynamically-imported chunk so
    // the browser fetches them in parallel with the entry; this defeats the
    // M13 "no turbo-sdk-*.js request on home" acceptance by hot-loading the
    // ~6 MB FHE + Turbo bundles before the user ever clicks Publish.
    modulePreload: false,
    sourcemap: false, // Turn off sourcemap for actual size measurement
    rollupOptions: {
      output: {
        // Lazy-loading fix: the previous function-form `manualChunks`
        // (fhe-sdk / turbo-sdk by package id) forced the two SDK chunk
        // boundaries but left their SHARED transitive deps (viem internals,
        // @noble/*, ethers, the Buffer polyfill, and Vite's virtual
        // preload-helper) unassigned — Rollup co-located those shared modules
        // INTO the SDK chunks and back-linked the eager entry to them with
        // STATIC import edges, so every page downloaded ~5 MB of publish-only
        // SDK code. Rollup's default reachability-based chunking already keeps
        // dynamically-imported subtrees lazy (and hoists deps shared by two
        // lazy subtrees into their own lazy chunk), so manualChunks is removed
        // rather than patched. `chunkFileNames` only restores stable,
        // self-describing names for the SDK facade chunks — their facade
        // basenames (`web`, `index`, `webIndex`) would otherwise collide with
        // the entry (`index-*`) and each other.
        chunkFileNames: (chunk) => {
          const id = chunk.facadeModuleId ?? "";
          if (id.includes("@zama-fhe/relayer-sdk")) return "assets/fhe-sdk-[hash].js";
          if (id.includes("@ardrive/turbo-sdk")) return "assets/turbo-sdk-[hash].js";
          if (id.includes("@dha-team/arbundles")) return "assets/arbundles-[hash].js";
          return "assets/[name]-[hash].js";
        },
      },
      treeshake: {
        // Marking the Turbo + arbundles modules as side-effect-free still
        // helps shrink the `turbo-sdk` chunk (unused exports can be dropped).
        // Re-evaluated in M7 — kept as load-bearing.
        moduleSideEffects: (id) => {
          if (id.includes("@ardrive/turbo-sdk") || id.includes("@dha-team/arbundles")) return false;
          return true;
        },
      },
    },
  },

  // 3. OPTIONAL: Explicitly tell esbuild to use Preact's JSX factory
  // (The plugin usually handles this, but this is a safety net)
  esbuild: {
    jsxFactory: "h",
    jsxFragment: "Fragment",
    // Strip diagnostic console calls from the production bundle. esbuild's
    // `pure` annotation lets the minifier drop these calls when their result is
    // unused — `console.log`/`info`/`debug` go, while `console.warn` /
    // `console.error` (operationally meaningful: SDK-cache + connect failures)
    // are deliberately retained. Do NOT switch to `drop: ["console"]` — that
    // nukes warn/error too. (Replaces the prior inert terserOptions.drop_console
    // block, which never ran under esbuild minify.)
    pure: ["console.log", "console.info", "console.debug"],
  },
});
