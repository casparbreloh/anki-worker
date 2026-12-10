import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect } from "effect";
import type { Collection } from "./src/worker.ts";

const env = {
  COLLECTION: Cloudflare.DurableObject<Collection>("Collection"),
  ANKI_SECRET: Config.Redacted("ANKI_SECRET"),
};
export type Env = Cloudflare.InferEnv<typeof env>;

export default Alchemy.Stack(
  "anki-worker",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const worker = yield* Cloudflare.Worker("api", {
      main: "dist/worker.mjs",
      bundle: false,
      compatibility: { date: "2026-09-25", flags: ["nodejs_compat"] },
      env,
    });
    return { url: worker.url };
  }),
);
