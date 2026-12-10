import { createHash, timingSafeEqual } from "node:crypto";
import { zstdCompressSync, zstdDecompressSync } from "node:zlib";
import { Effect, Schema } from "effect";

import { parseSyncJson, stringifySyncJson } from "./json.ts";

export class SyncError extends Schema.TaggedError<SyncError, { readonly brand: unique symbol }>()(
  "SyncError",
  { status: Schema.Int, message: Schema.String },
) {}
export const reject = (status: number, message: string) => new SyncError({ status, message });

const Header = Schema.fromJsonString(
  Schema.Struct({
    v: Schema.Int,
    k: Schema.String,
    s: Schema.String,
  }),
);
const Login = Schema.Struct({ u: Schema.String, p: Schema.String });
const digest = (value: string) => createHash("sha256").update(value).digest();
export const hostKey = (secret: string) => digest("anki-sync\0" + secret).toString("hex");
export const matches = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

export const readHeader = (request: Request) =>
  Schema.decodeUnknownEffect(Header)(request.headers.get("anki-sync")).pipe(
    Effect.mapError(() => reject(400, "Invalid Anki-Sync header")),
    Effect.filterOrFail(
      (header) => header.v === 11,
      () => reject(501, "Sync protocol v11 required"),
    ),
  );

export const readJson = (bytes: Uint8Array) =>
  Effect.try({
    try: () => parseSyncJson(new TextDecoder().decode(bytes)),
    catch: () => reject(400, "Invalid JSON payload"),
  });

export const authenticate = Effect.fnUntraced(function* (body: Uint8Array, secret: string) {
  const login = yield* Schema.decodeUnknownEffect(Login)(yield* readJson(body)).pipe(
    Effect.mapError(() => reject(400, "Invalid login payload")),
  );
  if (login.u !== "anki" || !matches(login.p, secret))
    return yield* reject(403, "Invalid credentials");
  return { key: hostKey(secret) };
});

export const maxPayloadBytes = 16 * 1024 * 1024;
export const readBytes = Effect.fnUntraced(function* (request: Request, limit: number) {
  const reader = request.body?.getReader();
  if (!reader) return yield* reject(400, "Missing request body");
  const chunks: Uint8Array[] = [];
  let length = 0;
  while (true) {
    const part = yield* Effect.tryPromise({
      try: () => reader.read(),
      catch: () => reject(400, "Incomplete body"),
    });
    if (part.done) break;
    length += part.value.length;
    if (length > limit) {
      yield* Effect.promise(() => reader.cancel());
      return yield* reject(413, "Request exceeds size limit");
    }
    chunks.push(part.value);
  }
  return Buffer.concat(chunks, length);
});

export const readBody = Effect.fnUntraced(function* (request: Request, limit: number) {
  const bytes = yield* readBytes(request, limit + 64 * 1024);
  return yield* Effect.try({
    try: () => zstdDecompressSync(bytes, { maxOutputLength: limit }),
    catch: (error) =>
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ERR_BUFFER_TOO_LARGE"
        ? reject(413, "Request exceeds size limit")
        : reject(400, "Invalid Zstandard payload"),
  });
});

export function reply(data: Uint8Array | string): Response {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Response(new Uint8Array(zstdCompressSync(bytes)), {
    headers: { "anki-original-size": String(bytes.length), "cache-control": "no-store" },
  });
}
export const jsonReply = (data: unknown) => reply(stringifySyncJson(data));
