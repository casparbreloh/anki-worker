import { createHash, timingSafeEqual } from "node:crypto";
import { gunzipSync, zstdCompressSync, zstdDecompressSync } from "node:zlib";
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

// Snapshot, decompressed input and SQLite's working memory must fit in one isolate.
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

const decompressionError = (error: unknown, format: string) =>
  typeof error === "object" &&
  error !== null &&
  "code" in error &&
  error.code === "ERR_BUFFER_TOO_LARGE"
    ? reject(413, "Request exceeds size limit")
    : reject(400, `Invalid ${format} payload`);

export const readBody = Effect.fnUntraced(function* (request: Request, limit: number) {
  const bytes = yield* readBytes(request, limit + 64 * 1024);
  return yield* Effect.try({
    try: () => zstdDecompressSync(bytes, { maxOutputLength: limit }),
    catch: (error) => decompressionError(error, "Zstandard"),
  });
});

// Some mobile clients use the original media transport even with modern collection sync.
export const readLegacyMedia = Effect.fnUntraced(function* (
  request: Request,
  method: string,
  key: string,
) {
  if (request.method === "GET" && method === "begin") {
    const params = new URL(request.url).searchParams;
    if (!matches(params.get("k") ?? "", key)) return yield* reject(403, "Invalid sync key");
    return Buffer.from(JSON.stringify({ v: params.get("v") ?? "" }));
  }
  if (request.method !== "POST") return yield* reject(405, "Expected POST");
  const type = request.headers.get("content-type") ?? "";
  if (!type.startsWith("multipart/form-data")) return yield* reject(400, "Missing media form");
  const bytes = yield* readBytes(request, maxPayloadBytes + 64 * 1024);
  const form = yield* Effect.tryPromise({
    try: () =>
      new Response(new Uint8Array(bytes), { headers: { "content-type": type } }).formData(),
    catch: () => reject(400, "Malformed media form"),
  });
  const token = form.get("k") ?? form.get("sk");
  if (typeof token !== "string" || !matches(token, key))
    return yield* reject(403, "Invalid sync key");
  const item = form.get("data");
  const data =
    typeof item === "string"
      ? Buffer.from(item)
      : item
        ? Buffer.from(yield* Effect.promise(() => item.arrayBuffer()))
        : Buffer.alloc(0);
  if (!data.length)
    return Buffer.from(method === "begin" ? JSON.stringify({ v: form.get("v") ?? "" }) : "{}");
  if (form.get("c") === "0") {
    if (data.length > maxPayloadBytes) return yield* reject(413, "Request exceeds size limit");
    return data;
  }
  return yield* Effect.try({
    try: () => gunzipSync(data, { maxOutputLength: maxPayloadBytes }),
    catch: (error) => decompressionError(error, "gzip"),
  });
});

export function reply(data: Uint8Array | string): Response {
  const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
  return new Response(new Uint8Array(zstdCompressSync(bytes)), {
    headers: { "anki-original-size": String(bytes.length), "cache-control": "no-store" },
  });
}
export const jsonReply = (data: unknown) => reply(stringifySyncJson(data));
