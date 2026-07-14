import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import { vanillaExtractPlugin } from "@vanilla-extract/vite-plugin";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// Cross-origin isolation lets bb.js use SharedArrayBuffer for multi-threaded
// proving — and it's also what the sqlite-opfs store's sync-access worker needs.
// Required in dev + preview; in production your host must send these too.
const crossOriginIsolation = {
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Embedder-Policy": "require-corp",
};

// ── sqlite-opfs (the wallet's PXE + walletDB store) support, ported from
//    aztec-kit's @aztec-kit/common/vite. On Vite 8 / Rolldown the worker + wasm
//    pre-bundling is handled natively, so no optimizeDeps excludes are needed —
//    only these two shims. ────────────────────────────────────────────────────

/**
 * Emit `@aztec/sqlite3mc-wasm`'s runtime-loaded files into `assets/` under their
 * original (unhashed) names. The sqlite3mc loader resolves `sqlite3.wasm` and
 * the OPFS async-proxy through a *runtime* `locateFile`/dynamic path — invisible
 * to the bundler — so a production build 404s on them without this. Dev is
 * unaffected (served straight from node_modules), which is why the preview
 * build (e2e + `vite preview`) is the only place this bites.
 */
function sqliteRuntimeAssetsPlugin(): Plugin {
  const RUNTIME_FILES = ["sqlite3.wasm", "sqlite3-opfs-async-proxy.js"];
  return {
    name: "voice-sqlite-runtime-assets",
    apply: "build",
    generateBundle() {
      const require = createRequire(`${process.cwd()}/package.json`);
      for (const file of RUNTIME_FILES) {
        let resolved: string;
        try {
          resolved = require.resolve(`@aztec/sqlite3mc-wasm/vendor/jswasm/${file}`);
        } catch {
          return; // package not installed
        }
        this.emitFile({ type: "asset", fileName: `assets/${file}`, source: readFileSync(resolved) });
      }
    },
  };
}

/**
 * Force `Content-Type: application/wasm` on `.wasm` served by the dev server —
 * Emscripten's `compileStreaming` (sqlite3mc-wasm, bb.js, …) rejects otherwise,
 * and Vite's middleware doesn't set it for files served from @fs/node_modules.
 */
function wasmContentTypePlugin(): Plugin {
  return {
    name: "voice-wasm-content-type",
    configureServer(server) {
      server.middlewares.use((req, res, next) => {
        if (req.url?.endsWith(".wasm") || req.url?.includes(".wasm?")) {
          res.setHeader("Content-Type", "application/wasm");
        }
        next();
      });
    },
  };
}

// Ports are pinned + strict: OPFS storage is keyed by origin (scheme+host+PORT),
// so a drifting port would strand the wallet's sqlite store between sessions
// (and break the OAuth redirect URI, which is exact-match per port).
export default defineConfig({
  base: "./",
  plugins: [
    react(),
    vanillaExtractPlugin(),
    nodePolyfills({ include: ["buffer"] }),
    sqliteRuntimeAssetsPlugin(),
    wasmContentTypePlugin(),
  ],
  server: { port: 5173, strictPort: true, headers: crossOriginIsolation },
  preview: { port: 4173, strictPort: true, headers: crossOriginIsolation },
});
