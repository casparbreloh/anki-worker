import { zstdDecompressSync } from "node:zlib";
import emptyCollection from "./empty.anki2.zst?url&inline";
import { DurableObject } from "cloudflare:workers";
import { Effect, Schema } from "effect";
import type { Env } from "../alchemy.run.ts";
import { handleMedia, mediaUsn } from "./media.ts";
import {
  authenticate,
  hostKey,
  jsonReply,
  matches,
  maxPayloadBytes,
  readBody,
  readHeader,
  readJson,
  readLegacyMedia,
  reject,
  reply,
  SyncError,
} from "./protocol.ts";
import { SyncSession } from "./session.ts";
import { type Database, type Engine, engine, metadata } from "./snapshot.ts";
import { CollectionStore } from "./storage.ts";

const Version = Schema.Struct({ v: Schema.Int });
const empty = { mod: 0, scm: 0, usn: 0, empty: true };

export class Collection extends DurableObject<Env> {
  private readonly store = new CollectionStore(this.ctx.storage);
  private active: SyncSession | undefined;

  private endSession() {
    this.active?.db.close();
    this.active = undefined;
  }

  private async collectionMeta(input: unknown) {
    const version = Schema.decodeUnknownOption(Version)(input);
    if (version._tag === "None" || version.value.v !== 11)
      throw reject(501, "Sync version unsupported");
    let info = this.store.meta;
    if (!info) {
      const previous = this.store.read();
      if (previous) {
        const { Database } = await engine();
        const db = new Database(previous);
        try {
          info = metadata(db);
        } finally {
          db.close();
        }
      }
    }
    return jsonReply({
      ...(info ?? empty),
      ts: Math.floor(Date.now() / 1000),
      msg: "",
      cont: true,
      hostNum: 0,
      media_usn: mediaUsn(this.ctx.storage),
    });
  }

  private handleCollection(sql: Engine, method: string, key: string, input: unknown): Response {
    if (method === "abort") {
      if (this.active?.key === key) this.endSession();
      return jsonReply(null);
    }
    if (method === "upload") {
      this.endSession();
      if (!(input instanceof Uint8Array)) throw reject(400, "Invalid upload");
      let db: Database | undefined;
      let info: ReturnType<typeof metadata>;
      try {
        db = new sql.Database(input);
        info = metadata(db);
        // Verify every b-tree before atomically replacing the last good collection.
        if (db.rows("PRAGMA integrity_check(1)")[0]?.[0] !== "ok") throw new Error();
        // A valid SQLite file can still be missing Anki's required tables.
        db.run(
          "SELECT 1 FROM notes, cards, col, revlog, graves, config, tags, decks, deck_config, notetypes, templates, fields LIMIT 0",
        );
      } catch {
        return reply("Your upload was corrupt. Please use Check Database, or restore from backup.");
      } finally {
        db?.close();
      }
      this.store.save(input, info);
      return reply("OK");
    }
    if (method === "download" || method === "start") {
      this.endSession();
      const bytes = this.store.read();
      // The bundled schema-18 seed was created by Anki 26.11 with an empty profile.
      const db = new sql.Database(
        bytes ??
          zstdDecompressSync(
            Buffer.from(emptyCollection.slice(emptyCollection.indexOf(",") + 1), "base64"),
          ),
      );
      if (!bytes)
        db.run("UPDATE col SET crt=?, scm=? WHERE id=1", [
          Math.floor(Date.now() / 86400000) * 86400,
          Date.now(),
        ]);
      try {
        if (method === "download") {
          db.run("UPDATE col SET usn=usn+1 WHERE id=1");
          const info = metadata(db);
          const data = db.export();
          this.store.save(data, info);
          return reply(data);
        }
        if (!key) throw reject(400, "Missing session key");
        const session = new SyncSession(db, input, key);
        const response = jsonReply(session.start);
        this.active = session;
        return response;
      } finally {
        if (this.active?.db !== db) db.close();
      }
    }
    const active = this.active;
    if (!active || active.key !== key) throw reject(409, "Sync session expired. Sync again.");
    try {
      const { reply: result, state } = active.handle(key, method, input);
      if (state === "committed") {
        const info = metadata(active.db);
        this.store.save(active.db.export(), info);
        this.endSession();
      } else if (state === "discarded") {
        this.endSession();
      }
      return jsonReply(result);
    } catch (error) {
      if (!active.active) this.endSession();
      throw error;
    }
  }

  override fetch(request: Request) {
    const run = Effect.gen({ self: this }, function* () {
      const [, family, method, extra] = new URL(request.url).pathname.split("/");
      if ((family !== "sync" && family !== "msync") || !method || extra !== undefined)
        return yield* reject(404, "Unknown route");
      const secret = this.env.ANKI_SECRET;
      if (!secret) return yield* reject(503, "Missing server secret");
      const key = hostKey(secret);
      if (family === "msync" && !request.headers.has("anki-sync")) {
        const input = yield* readLegacyMedia(request, method, key);
        const output = yield* handleMedia(this.ctx.storage, this.env.MEDIA, method, input, key);
        return new Response(new Uint8Array(output), { headers: { "cache-control": "no-store" } });
      }
      if (request.method !== "POST") return yield* reject(405, "Expected POST");
      const header = yield* readHeader(request);
      if (family === "sync" && method === "hostKey") {
        return jsonReply(yield* authenticate(yield* readBody(request, 4096), secret));
      }
      if (!matches(header.k, key)) return yield* reject(403, "Invalid sync key");
      const body = yield* readBody(request, maxPayloadBytes);
      if (family === "msync") {
        const data = yield* handleMedia(this.ctx.storage, this.env.MEDIA, method, body, key);
        return reply(data);
      }
      const input = method === "upload" ? body : yield* readJson(body);
      if (method === "meta")
        return yield* Effect.tryPromise({
          try: () => this.collectionMeta(input),
          catch: (error) =>
            error instanceof SyncError ? error : reject(500, "Failed to read collection metadata"),
        });
      const sql = yield* Effect.tryPromise({
        try: engine,
        catch: () => reject(500, "Failed to initialize collection database"),
      });
      return yield* Effect.try({
        try: () => this.handleCollection(sql, method, header.s, input),
        catch: (error) =>
          error instanceof SyncError ? error : reject(500, "Collection operation failed"),
      });
    });
    return Effect.runPromise(
      run.pipe(
        Effect.catch((error) =>
          Effect.succeed(
            new Response(error.message, {
              status: error.status,
              headers: { "cache-control": "no-store" },
            }),
          ),
        ),
      ),
    );
  }
}

export default {
  fetch(request, env) {
    return env.COLLECTION.getByName("personal").fetch(request);
  },
} satisfies ExportedHandler<Env>;
