import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Alchemy from "alchemy";
import { Config, Effect } from "effect";
import type { Collection } from "./src/worker.ts";

const env = {
  COLLECTION: Cloudflare.DurableObject<Collection>("Collection"),
  MEDIA: Cloudflare.R2.Bucket("Media"),
  ANKI_SECRET: Config.Redacted("ANKI_SECRET"),
};
export type Env = Cloudflare.InferEnv<typeof env>;

export default Alchemy.Stack(
  "anki-worker",
  { providers: Cloudflare.providers(), state: Alchemy.localState() },
  Effect.gen(function* () {
    const stage = yield* Alchemy.Stage;
    const worker = yield* Cloudflare.Worker("api", {
      name: stage === "prod" ? "anki" : undefined,
      domain:
        stage === "prod"
          ? yield* Config.String("ANKI_DOMAIN").pipe(Config.withDefault(undefined))
          : undefined,
      main: "dist/worker.mjs",
      bundle: false,
      compatibility: { date: "2026-09-25", flags: ["nodejs_compat"] },
      env,
    });
    return { url: worker.url };
  }),
);
