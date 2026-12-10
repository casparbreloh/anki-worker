import { recommended } from "@effect/tsgo/oxlint-presets";
import { defineConfig } from "vite-plus";
import { sqliteWorkerd } from "./sqlite-workerd.ts";

export default defineConfig(({ command }) => ({
  plugins: [sqliteWorkerd()],
  lint: { extends: [recommended], options: { typeCheck: true } },
  build: {
    ssr: "src/worker.ts",
    rolldownOptions: {
      external: [/^cloudflare:/, "./sqlite.wasm"],
      output: { entryFileNames: "worker.mjs", codeSplitting: false },
    },
  },
  ssr:
    command === "build"
      ? { noExternal: true, resolve: { conditions: ["workerd", "browser", "module"] } }
      : undefined,
  test: { testTimeout: 600_000, hookTimeout: 600_000 },
  run: { tasks: { deploy: { command: "vp build && alchemy deploy --stage prod", cache: false } } },
}));
