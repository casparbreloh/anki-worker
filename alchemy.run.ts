import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Effect } from "effect";
import type { Collection } from "./src/collection.ts";

const env = {
  COLLECTION: Cloudflare.DurableObject<Collection>("Collection"),
  OAUTH_KV: Cloudflare.KV.Namespace("OAuth"),
  MEDIA: Cloudflare.R2.Bucket("Media"),
};
export type Env = Cloudflare.InferEnv<typeof env> & { ANKI_SECRET?: string; MCP_SECRET?: string };

export default Alchemy.Stack(
  "anki-worker",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const worker = yield* Cloudflare.Worker("api", {
      name: stage === "prod" ? "anki" : undefined,
      main: "dist/worker.mjs",
      bundle: false,
      compatibility: {
        date: "2026-09-25",
        flags: ["nodejs_compat", "global_fetch_strictly_public"],
      },
      env,
    });
    return { url: worker.url };
  }),
);
