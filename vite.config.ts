import path from "path";
import tailwindcss from "@tailwindcss/vite";
import preact from "@preact/preset-vite";
import { viteSingleFile } from "vite-plugin-singlefile";
import ViteMinifyPlugin from "vite-plugin-html-minifier-terser";
import { defineConfig } from "vite";
import { visualizer } from "rollup-plugin-visualizer";
import { nodePolyfills } from "vite-plugin-node-polyfills";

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

    viteSingleFile(),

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
    alias: [
      { find: "@", replacement: path.resolve(__dirname, "./src") },
      //{ find: /^@solana\/web3\.js$/, replacement: path.resolve(__dirname, "./empty.js") },
      //// { find: /^ethers$/, replacement: path.resolve(__dirname, "./empty.js") }, // required by turbo
      //{ find: /^@cosmjs\/.*$/, replacement: path.resolve(__dirname, "./empty.js") },
      //{ find: /^tweetnacl$/, replacement: path.resolve(__dirname, "./empty.js") },
      //{ find: /^cli-progress$/, replacement: path.resolve(__dirname, "./empty.js") },
      //{ find: /^commander$/, replacement: path.resolve(__dirname, "./empty.js") },
      //{ find: /^prompts$/, replacement: path.resolve(__dirname, "./empty.js") },
      //// crypto and stream are polyfilled instead of aliased
      //// { find: /^@ethersproject\/.*$/, replacement: path.resolve(__dirname, "./empty.js") }, // required by turbo
      //{ find: /^@solana-program\/.*$/, replacement: path.resolve(__dirname, "./empty.js") },
      //{ find: /^@solana\/.*$/, replacement: path.resolve(__dirname, "./empty.js") },
      //{ find: /^@permaweb\/aoconnect$/, replacement: path.resolve(__dirname, "./empty.js") },
    ],
  },

  build: {
    target: "esnext",
    minify: true, // Let's turn minification on for production size testing
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    sourcemap: false, // Turn off sourcemap for actual size measurement
    rollupOptions: {
      output: {
        inlineDynamicImports: true, // forces everything into one chunk (singlefile likes this)
      },
      treeshake: {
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
