import path from "path"
import tailwindcss from "@tailwindcss/vite"
import preact from "@preact/preset-vite"
import { viteSingleFile } from "vite-plugin-singlefile"
import ViteMinifyPlugin from "vite-plugin-html-minifier-terser"
import { defineConfig, type PluginOption } from "vite"
import { visualizer } from "rollup-plugin-visualizer"

export default defineConfig({
  // 1. ARWEAVE REQUIREMENT: Relative paths for assets
  base: "./",

  plugins: [
    // 2. CHANGED: Use the Preact preset
    // This automatically aliases react -> preact/compat for you
    preact(),

    tailwindcss(),

    // 3. Bundle JS/CSS into index.html
    viteSingleFile() as PluginOption,

    // 4. Minify HTML aggressively
    ViteMinifyPlugin({
      removeComments: true,
      collapseWhitespace: true,
      removeAttributeQuotes: true,
      minifyCSS: true,
      minifyJS: true,
    }),

    visualizer({
      filename: "bundle-analysis.html",
      open: true,
      gzipSize: true,
      brotliSize: true,
    }),
  ],

  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./src"),
    },
  },

  build: {
    target: "esnext",
    minify: "terser",
    cssCodeSplit: false,
    modulePreload: { polyfill: false },
    sourcemap: false, // add (default is true in some cases)
    rollupOptions: {
      output: {
        inlineDynamicImports: true, // forces everything into one chunk (singlefile likes this)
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
        comments: false, // strip ALL comments (including @license if you want)
      },
    },
  },

  // 3. OPTIONAL: Explicitly tell esbuild to use Preact's JSX factory
  // (The plugin usually handles this, but this is a safety net)
  esbuild: {
    jsxFactory: "h",
    jsxFragment: "Fragment",
  },
})
