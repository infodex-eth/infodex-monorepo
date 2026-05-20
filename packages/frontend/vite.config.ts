import path from "path";
import tailwindcss from "@tailwindcss/vite";
import preact from "@preact/preset-vite";
import ViteMinifyPlugin from "vite-plugin-html-minifier-terser";
import { defineConfig } from "vite";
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

export default defineConfig({
  // ARWEAVE REQUIREMENT: Relative paths for assets
  base: "./",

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
    ],
  },

  resolve: {
    alias: [{ find: "@", replacement: path.resolve(__dirname, "./src") }],
  },

  build: {
    target: "esnext",
    minify: true, // Let's turn minification on for production size testing
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    sourcemap: false, // Turn off sourcemap for actual size measurement
    rollupOptions: {
      output: {
        // Split the Zama relayer SDK and the Turbo bundler into their own
        // dynamically-loaded chunks so the publish page is the only place
        // that pays their weight (FHE = ~MB JS + two WASM blobs; Turbo =
        // ~MB JS via the @dha-team/arbundles ANS-104 codec).
        manualChunks: (id) => {
          if (id.includes("@zama-fhe/relayer-sdk")) return "fhe-sdk";
          if (id.includes("@ardrive/turbo-sdk") || id.includes("@dha-team/arbundles")) return "turbo-sdk";
          return undefined;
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
    terserOptions: {
      compress: {
        drop_console: true,
        drop_debugger: true,
        pure_funcs: ["console.log", "console.info"], // extra
        passes: 2, // extra compression pass
      },
      format: {
        comments: true, // strip ALL comments (including @license if you want)
      },
    },
  },

  // 3. OPTIONAL: Explicitly tell esbuild to use Preact's JSX factory
  // (The plugin usually handles this, but this is a safety net)
  esbuild: {
    jsxFactory: "h",
    jsxFragment: "Fragment",
  },
});
