import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";

export default defineConfig({
  // sql.js probes the browser script URL even when we supply a compiled Wasm module.
  define: { "self.location.href": JSON.stringify("file:///worker.mjs") },
  lint: { extends: [recommended], options: { typeCheck: true } },
  build: {
    ssr: "src/worker.ts",
    target: "es2024",
    rolldownOptions: {
      external: [/^cloudflare:/, /^node:/, "./sqlite.wasm"],
      output: { entryFileNames: "worker.mjs", codeSplitting: false },
    },
  },
  ssr: { noExternal: true, resolve: { conditions: ["workerd", "browser", "module"] } },
  run: {
    tasks: {
      deploy: { command: "vp build && alchemy deploy", cache: false },
      poc: { command: "vp build && node test/poc.mjs", cache: false },
    },
  },
});
