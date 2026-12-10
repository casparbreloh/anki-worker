import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";
import { sqliteWorkerd } from "./sqlite-workerd.ts";

export default defineConfig({
  plugins: [sqliteWorkerd()],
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
      deploy: { command: "vp build && alchemy deploy --stage prod", cache: false },
      "test:sync": { command: "vp build && node test/sync.mjs", cache: false },
    },
  },
});
