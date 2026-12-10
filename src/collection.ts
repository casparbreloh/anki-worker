import { zstdDecompressSync } from "node:zlib";
import emptyCollection from "./empty.anki2.zst?url&inline";
import { DurableObject } from "cloudflare:workers";
import { Effect, type Schema } from "effect";
import type { Env } from "../alchemy.run.ts";
import { handleMcp } from "./mcp/server.ts";
import type { AnkiTool } from "./mcp/tool.ts";
import { createMediaTables, handleMedia, mediaUsn } from "./sync/media.ts";
import {
  authenticate,
  hostKey,
  jsonReply,
  matches,
  maxPayloadBytes,
  readBody,
  readBytes,
  readHeader,
  readJson,
  reject,
  reply,
  SyncError,
} from "./sync/protocol.ts";
import { SyncSession } from "./sync/session.ts";
import { type Database, type Engine, engine, metadata } from "./sqlite.ts";
import { CollectionStore } from "./storage.ts";

const empty = { mod: 0, scm: 0, usn: 0, empty: true };

export class Collection extends DurableObject<Env> {
  private readonly store = new CollectionStore(this.ctx.storage);
  private active: SyncSession | undefined;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    createMediaTables(ctx.storage);
  }

  private endSession() {
    this.active?.db.close();
    this.active = undefined;
  }

  private collectionMeta() {
    return jsonReply({
      ...(this.store.meta ?? empty),
      ts: Math.floor(Date.now() / 1000),
      msg: "",
      cont: true,
      hostNum: 0,
      media_usn: mediaUsn(this.ctx.storage),
    });
  }

  private openCollection(sql: Engine) {
    const bytes = this.store.read();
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
    return db;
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
        if (db.rows("PRAGMA integrity_check(1)")[0]?.[0] !== "ok") throw new Error();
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
      const db = this.openCollection(sql);
      try {
        if (method === "download") {
          db.run("UPDATE col SET usn=usn+1 WHERE id=1");
          const info = metadata(db);
          const data = db.export();
          this.store.save(data, info);
          return reply(data);
        }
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
      const result = active.handle(method, input);
      if (active.state === "committed") this.store.save(active.db.export(), metadata(active.db));
      return jsonReply(result);
    } finally {
      if (active.state !== "active") this.endSession();
    }
  }

  private async executeTool<S extends Schema.Top>(tool: AnkiTool<S>, input: S["Type"]) {
    if ("runMedia" in tool) return tool.runMedia(this.ctx.storage, this.env.MEDIA, input);
    const sql = await engine();
    const db = this.openCollection(sql);
    try {
      const changes = () => db.rows("SELECT total_changes()")[0]?.[0];
      const before = tool.write && changes();
      const result = tool.run(db, input);
      if (tool.write && changes() !== before) {
        db.run("UPDATE col SET usn=usn+1, mod=max(mod+1, ?) WHERE id=1", [Date.now()]);
        this.store.save(db.export(), metadata(db));
        this.endSession();
      }
      return result;
    } finally {
      db.close();
    }
  }

  override fetch(request: Request) {
    const run = Effect.gen({ self: this }, function* () {
      const url = new URL(request.url);
      if (url.pathname === "/mcp") {
        if (request.method === "POST") {
          const body = yield* readBytes(request, 1024 * 1024);
          request = new Request(request.url, {
            method: "POST",
            headers: request.headers,
            body: new Uint8Array(body),
          });
        }
        return yield* Effect.tryPromise({
          try: () => handleMcp(request, (tool, input) => this.executeTool(tool, input)),
          catch: () => reject(500, "MCP request failed"),
        });
      }
      const [, family, method, extra] = url.pathname.split("/");
      if ((family !== "sync" && family !== "msync") || !method || extra !== undefined)
        return yield* reject(404, "Unknown route");
      const secret = this.env.ANKI_SECRET;
      if (!secret) return yield* reject(503, "Missing server secret");
      const key = hostKey(secret);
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
      if (method === "meta") return this.collectionMeta();
      const input = method === "upload" ? body : yield* readJson(body);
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
