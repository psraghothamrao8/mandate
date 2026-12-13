import { fileURLToPath } from "node:url";

import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// Koios answers browsers' preflight but not the request itself, so the dev
// server relays it. An absent token arrives as "Bearer undefined" from Mesh:
// drop it so the public tier accepts the call.
const koios: ProxyOptions = {
  target: "https://preprod.koios.rest",
  changeOrigin: true,
  rewrite: (path) => path.replace(/^\/koios/, "/api/v1"),
  configure: (proxy) => {
    proxy.on("proxyReq", (req) => {
      const auth = String(req.getHeader("authorization") ?? "");
      if (!auth || /^Bearer\s*(undefined)?$/.test(auth)) req.removeHeader("authorization");
    });
  },
};

// The console imports the off-chain SDK straight from ../off-chain/src, so it
// rebuilds the exact preprod scripts from the committed blueprint. Its bare
// imports resolve from this package (dedupe), so ../off-chain needs no install.
export default defineConfig({
  plugins: [react(), nodePolyfills({ include: ["buffer", "process", "stream", "util", "events", "crypto"] })],
  resolve: {
    alias: { "@mandate/sdk": fileURLToPath(new URL("../off-chain/src/index.ts", import.meta.url)) },
    dedupe: [
      "@meshsdk/core",
      "@meshsdk/core-cst",
      "@contracts-library/meshjs",
      "@noble/curves",
      "@noble/hashes",
    ],
  },
  server: { port: 5173, fs: { allow: [".."] }, proxy: { "/koios": koios } },
  preview: { port: 5173, proxy: { "/koios": koios } },
  // Some Cardano libraries ship CommonJS with circular requires; strict mode
  // keeps their evaluation order right in the production bundle.
  build: { target: "es2022", commonjsOptions: { strictRequires: true, transformMixedEsModules: true } },
  optimizeDeps: { esbuildOptions: { target: "es2022" } },
});
