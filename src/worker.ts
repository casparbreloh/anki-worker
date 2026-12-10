import { DurableObject } from "cloudflare:workers";
import { createHash, timingSafeEqual } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { Effect, Schema } from "effect";
import { z } from "zod";
import type { Env } from "../alchemy.run.ts";
import { addBasic, baseRevision, stampRevision, engine, maxBytes, metadata } from "./snapshot.ts";

class RequestError extends Schema.TaggedError<RequestError, { readonly brand: unique symbol }>()(
  "RequestError",
  {
    status: Schema.Int,
    message: Schema.String,
  },
) {}
const invalid = (message: string, status = 400) => new RequestError({ status, message });
const header = Schema.fromJsonString(Schema.Struct({ v: Schema.Int, k: Schema.String }));
const credentials = Schema.fromJsonString(Schema.Struct({ u: Schema.String, p: Schema.String }));
const digest = (s: string) => createHash("sha256").update(s).digest();
const matches = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));
const syncReply = (data: Uint8Array | string) => {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Response(new Uint8Array(zstdCompressSync(bytes)), {
    headers: { "anki-original-size": String(bytes.length) },
  });
};

const readBody = Effect.fn("readAnkiRequest")(function* (request: Request) {
  const reader = request.body?.getReader();
  if (!reader) return yield* invalid("Missing request body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = yield* Effect.tryPromise({
      try: () => reader.read(),
      catch: () => invalid("Incomplete request"),
    });
    if (part.done) break;
    length += part.value.length;
    if (length > maxBytes + 1024) {
      yield* Effect.promise(() => reader.cancel());
      return yield* invalid("Collection exceeds proof-of-concept limit", 413);
    }
    chunks.push(part.value);
  }
  return yield* Effect.try({
    try: () => zstdDecompressSync(Buffer.concat(chunks), { maxOutputLength: maxBytes }),
    catch: () => invalid("Invalid or oversized zstd body"),
  });
});

export class Collection extends DurableObject<Env> {
  private snapshot() {
    return this.ctx.storage.kv.get<Uint8Array>("snapshot");
  }
  private save(bytes: Uint8Array, revision: string) {
    if (bytes.length > maxBytes) throw invalid("Collection exceeds proof-of-concept limit", 413);
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.kv.put("snapshot", bytes);
      this.ctx.storage.kv.put("revision", revision);
    });
  }
  // No await between reading and committing the snapshot. An exception discards the in-memory edit.
  private changeNote(front: string, back: string) {
    const perform = Effect.fn("addBasicNote")(function* (self: Collection) {
      const sql = yield* Effect.promise(engine);
      const bytes = self.snapshot();
      if (!bytes) return yield* invalid("Upload a test collection first", 409);
      return yield* Effect.try({
        try() {
          const db = new sql.Database(bytes);
          try {
            const id = addBasic(db, front, back);
            const revision = stampRevision(db);
            self.save(db.export(), revision);
            return id;
          } finally {
            db.close();
          }
        },
        catch: (e) => invalid(e instanceof Error ? e.message : "Could not add note"),
      });
    });
    return Effect.runPromise(perform(this));
  }

  private mcp(request: Request) {
    const server = new McpServer({ name: "anki-worker", version: "0.1.0" });
    const text = z
      .string()
      .trim()
      .min(1)
      .max(2048)
      .refine((value) => !/\p{Cc}/u.test(value), "Expected single-line plain text");
    server.registerTool(
      "add_basic_note",
      {
        description:
          "Create a Basic note and one new card in the Default deck. Both fields are plain text.",
        inputSchema: { front: text, back: text },
      },
      ({ front, back }) =>
        this.changeNote(front, back).then((id) => ({
          content: [{ type: "text" as const, text: String(id) }],
        })),
    );
    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    return Effect.promise(() =>
      server.connect(transport).then(() => transport.handleRequest(request)),
    );
  }

  private route = Effect.fn("collectionRequest")(function* (self: Collection, request: Request) {
    const path = new URL(request.url).pathname;
    const secret = self.env.ANKI_SECRET;
    if (!secret) return yield* invalid("Missing server secret", 503);
    if (path === "/mcp") {
      if (!matches(request.headers.get("authorization") ?? "", "Bearer " + secret))
        return yield* invalid("Unauthorized", 401);
      return yield* self.mcp(request);
    }
    if (!path.startsWith("/sync/") && !path.startsWith("/msync/"))
      return yield* invalid("Unknown route", 404);
    if (request.method !== "POST") return yield* invalid("Expected POST", 405);
    const auth = yield* Schema.decodeUnknownEffect(header)(request.headers.get("anki-sync")).pipe(
      Effect.mapError(() => invalid("Invalid Anki-Sync header")),
    );
    if (auth.v !== 11) return yield* invalid("Only sync protocol v11 is supported", 501);
    const key = digest("anki-sync\0" + secret).toString("hex");
    if (path === "/sync/hostKey") {
      const body = yield* readBody(request);
      const login = yield* Schema.decodeEffect(credentials)(body.toString("utf8")).pipe(
        Effect.mapError(() => invalid("Invalid login")),
      );
      if (login.u !== "anki" || !matches(login.p, secret))
        return yield* invalid("Invalid credentials", 403);
      return syncReply(JSON.stringify({ key }));
    }
    if (!matches(auth.k, key)) return yield* invalid("Invalid sync key", 403);
    if (path === "/sync/download") {
      const bytes = self.snapshot();
      if (!bytes) return yield* invalid("No collection uploaded", 409);
      return syncReply(bytes);
    }
    if (path === "/sync/upload") {
      const bytes = yield* readBody(request);
      const sql = yield* Effect.promise(engine);
      const message = yield* Effect.try({
        try() {
          const db = new sql.Database(bytes);
          try {
            metadata(db);
            const current = self.ctx.storage.kv.get<string>("revision");
            if (current && current !== baseRevision(db))
              return "Upload refused: another device or agent changed the collection. Export local edits before downloading.";
            const revision = stampRevision(db);
            self.save(db.export(), revision);
            return "OK";
          } finally {
            db.close();
          }
        },
        catch: (e) =>
          e instanceof RequestError ? e : invalid("Invalid schema-18 Anki collection"),
      });
      return syncReply(message);
    }
    if (path === "/sync/meta") {
      const sql = yield* Effect.promise(engine);
      const bytes = self.snapshot();
      let info = { mod: 0, scm: 0, usn: 0, empty: true };
      if (bytes) {
        const db = new sql.Database(bytes);
        try {
          info = metadata(db);
        } finally {
          db.close();
        }
      }
      return syncReply(
        JSON.stringify({
          ...info,
          ts: Math.floor(Date.now() / 1000),
          msg: "",
          cont: true,
          hostNum: 0,
          media_usn: 0,
        }),
      );
    }
    return yield* invalid("This prototype supports full transfers only", 501);
  });

  override fetch(request: Request) {
    return Effect.runPromise(
      this.route(this, request).pipe(
        Effect.catchTag("RequestError", (e) =>
          Effect.succeed(new Response(e.message, { status: e.status })),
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
