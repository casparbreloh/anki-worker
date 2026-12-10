import { createHash, randomUUID } from "node:crypto";
import { Effect, Schema, Semaphore } from "effect";
import {
  MAX_MEDIA_FILES_IN_ZIP,
  MEDIA_SYNC_TARGET_ZIP_BYTES,
  type UploadedChange,
  unzipAndValidateUpload,
  validateMediaFilename,
  zipFilesForDownload,
} from "./media-zip.ts";
import type { MediaTool } from "./tool.ts";
import { reject, SyncError } from "./protocol.ts";

// Server media state mirrors upstream's media.db: one row per filename, size 0 marks a
// deletion, and the last USN plus nonempty file count are kept alongside. Blob bytes live
// in R2 under a fresh immutable key per upload, so a published row never points at a key
// that is later overwritten.
//
// Crash safety: a key is recorded in media_gc before its R2 put. Publishing a row removes
// the key from media_gc in the same transaction that updates the metadata, and replacing
// or deleting a row adds the old key. Anything left in media_gc (failed puts, lost
// processes, superseded blobs) is deleted from R2 by a later upload, unless still referenced.
// Uploads and downloads hold a per-object permit so collection never races staging/reads.

const metaKey = "media/meta";
const changesLimit = 1000;
const gcLimit = 100;
const concurrency = 6;

interface Meta {
  readonly usn: number;
  readonly files: number;
}

interface Entry {
  readonly csum: string;
  readonly size: number;
  readonly blob: string | null;
}

const locks = new WeakMap<DurableObjectStorage, Semaphore.Semaphore>();
const exclusive = (storage: DurableObjectStorage) => {
  let lock = locks.get(storage);
  if (!lock) locks.set(storage, (lock = Semaphore.makeUnsafe(1)));
  return <A, E, R>(effect: Effect.Effect<A, E, R>) => lock.withPermit(effect);
};

const readMeta = (storage: DurableObjectStorage): Meta =>
  storage.kv.get<Meta>(metaKey) ?? { usn: 0, files: 0 };

export function mediaUsn(storage: DurableObjectStorage): number {
  return readMeta(storage).usn;
}

function ensureSchema(storage: DurableObjectStorage) {
  storage.sql.exec(`
    CREATE TABLE IF NOT EXISTS media (
      fname TEXT NOT NULL PRIMARY KEY,
      csum TEXT NOT NULL,
      size INTEGER NOT NULL,
      usn INTEGER NOT NULL,
      blob TEXT
    );
    CREATE INDEX IF NOT EXISTS media_usn ON media (usn);
    CREATE INDEX IF NOT EXISTS media_blob ON media (blob);
    CREATE TABLE IF NOT EXISTS media_gc (key TEXT NOT NULL PRIMARY KEY);
  `);
}

/** Nonempty entry, or undefined. Callers check meta first, so the table exists. */
const liveEntry = (storage: DurableObjectStorage, fname: string): Entry | undefined =>
  storage.sql
    .exec<Entry & Record<string, SqlStorageValue>>(
      "SELECT csum, size, blob FROM media WHERE fname = ? AND size > 0",
      fname,
    )
    .toArray()[0];

const sql = <A>(message: string, f: () => A) =>
  Effect.try({ try: f, catch: () => reject(500, message) });

const r2 = <A>(message: string, f: () => Promise<A>) =>
  Effect.tryPromise({ try: f, catch: () => reject(500, message) });

const json = <S extends Schema.Codec<any, string>>(schema: S, body: Uint8Array, what: string) =>
  Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(body),
    catch: () => reject(400, `Invalid ${what} request`),
  }).pipe(
    Effect.flatMap(Schema.decodeEffect(schema)),
    Effect.mapError(() => reject(400, `Invalid ${what} request`)),
  );

const ok = (data: unknown) => new TextEncoder().encode(JSON.stringify({ data, err: "" }));

const Begin = Schema.fromJsonString(Schema.Struct({ v: Schema.NonEmptyString }));
const Changes = Schema.fromJsonString(Schema.Struct({ lastUsn: Schema.Int }));
const Download = Schema.fromJsonString(Schema.Struct({ files: Schema.Array(Schema.String) }));
const Sanity = Schema.fromJsonString(
  Schema.Struct({ local: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)) }),
);

/** Deletes unreferenced queued blobs. Best effort; leftovers retry on the next upload. */
const collect = (storage: DurableObjectStorage, bucket: R2Bucket) =>
  Effect.gen(function* () {
    const keys = yield* sql("Failed to read media GC queue", () =>
      storage.sql
        .exec<{ key: string }>(
          `SELECT key FROM media_gc
           WHERE NOT EXISTS (SELECT 1 FROM media WHERE blob = media_gc.key)
           LIMIT ?`,
          gcLimit,
        )
        .toArray()
        .map((row) => row.key),
    );
    if (keys.length === 0) return;
    yield* r2("Failed to delete media blobs", () => bucket.delete(keys));
    yield* sql("Failed to update media GC queue", () =>
      storage.transactionSync(() => {
        for (const key of keys) storage.sql.exec("DELETE FROM media_gc WHERE key = ?", key);
      }),
    );
  }).pipe(Effect.ignore);

const publish = Effect.fnUntraced(function* (
  storage: DurableObjectStorage,
  bucket: R2Bucket,
  changes: readonly UploadedChange[],
): Effect.fn.Return<Uint8Array, SyncError> {
  if (changes.length === 0) return ok([0, mediaUsn(storage)]);

  // Stage only additions that differ from the current row; the transaction below replays
  // the batch in order like upstream, so any staged key it ends up not using stays queued.
  const staged = yield* sql("Failed to stage media upload", () => {
    ensureSchema(storage);
    type Addition = Extract<(typeof changes)[number], { kind: "add" }>;
    const staged = new Map<Addition, string>();
    const seen = new Set<string>();
    for (const change of changes) {
      if (
        change.kind === "add" &&
        (seen.has(change.fname) || liveEntry(storage, change.fname)?.csum !== change.sha1)
      )
        staged.set(change, `media/${randomUUID()}`);
      seen.add(change.fname);
    }
    if (staged.size > 0)
      storage.transactionSync(() => {
        for (const key of staged.values())
          storage.sql.exec("INSERT INTO media_gc (key) VALUES (?)", key);
      });
    return staged;
  });
  if (staged.size > 0) {
    yield* r2("Failed to persist media staging", () => storage.sync());
    // Finish each immutable put before cleanup can remove a staged key on failure.
    for (const [change, key] of staged)
      yield* r2("Failed to write media blob", () =>
        bucket.put(key, change.data, { sha1: change.sha1 }),
      );
  }

  const usn = yield* sql("Failed to commit media metadata", () =>
    storage.transactionSync(() => {
      let { usn, files } = readMeta(storage);
      for (const change of changes) {
        const existing = liveEntry(storage, change.fname);
        if (change.kind === "delete" ? !existing : existing?.csum === change.sha1) continue;
        usn += 1;
        if (existing?.blob)
          storage.sql.exec("INSERT OR IGNORE INTO media_gc (key) VALUES (?)", existing.blob);
        if (change.kind === "delete") {
          files -= 1;
          storage.sql.exec(
            "UPDATE media SET size = 0, usn = ?, blob = NULL WHERE fname = ?",
            usn,
            change.fname,
          );
        } else {
          if (!existing) files += 1;
          const key = staged.get(change)!;
          storage.sql.exec("DELETE FROM media_gc WHERE key = ?", key);
          storage.sql.exec(
            "INSERT OR REPLACE INTO media (fname, csum, size, usn, blob) VALUES (?, ?, ?, ?, ?)",
            change.fname,
            change.sha1,
            change.data.length,
            usn,
            key,
          );
        }
      }
      storage.kv.put(metaKey, { usn, files } satisfies Meta);
      return usn;
    }),
  );
  return ok([changes.length, usn]);
});

const StoreMedia = Schema.Struct({
  filename: Schema.NonEmptyString,
  base64: Schema.NonEmptyString,
});

export const storeMediaFile = {
  description:
    "Store one image or audio file (up to 512 KiB, standard base64) for use in Anki note fields. Reusing the same name and bytes is safe. Choose a new name to change the contents.",
  parameters: StoreMedia,
  write: true,
  runMedia(storage, bucket, { filename, base64 }) {
    return Effect.runPromise(
      Effect.gen(function* () {
        const fname = yield* validateMediaFilename(filename);
        const data = Buffer.from(base64, "base64");
        if (!data.length || data.length > 512 * 1024 || data.toString("base64") !== base64)
          return yield* reject(400, "Provide standard base64 for a file of 1 byte to 512 KiB.");
        const sha1 = createHash("sha1").update(data).digest("hex");
        const existing = readMeta(storage).files ? liveEntry(storage, fname) : undefined;
        if (existing && existing.csum !== sha1)
          return yield* reject(
            409,
            "That filename already has different contents. Choose a new name.",
          );
        if (!existing)
          yield* publish(storage, bucket, [{ kind: "add", fname, data, sha1 }]).pipe(
            Effect.ensuring(collect(storage, bucket)),
          );
        return { filename: fname, size: data.length };
      }).pipe(exclusive(storage)),
    );
  },
} satisfies MediaTool<typeof StoreMedia>;

const download = Effect.fnUntraced(function* (
  storage: DurableObjectStorage,
  bucket: R2Bucket,
  body: Uint8Array,
): Effect.fn.Return<Uint8Array, SyncError> {
  const { files } = yield* json(Download, body, "downloadFiles");
  if (files.length > MAX_MEDIA_FILES_IN_ZIP) return yield* reject(400, "Too many files requested");
  for (const fname of files) yield* validateMediaFilename(fname);

  const selected: Array<Entry & { fname: string; blob: string }> = [];
  let bytes = 0;
  const hasMedia = storage.kv.get<Meta>(metaKey) !== undefined;
  for (const fname of files) {
    const entry = hasMedia
      ? yield* sql("Failed to look up media entries", () => liveEntry(storage, fname))
      : undefined;
    if (!entry?.blob) return yield* reject(409, `Missing or deleted media file: ${fname}`);
    selected.push({ ...entry, fname, blob: entry.blob });
    bytes += entry.size;
    if (bytes > MEDIA_SYNC_TARGET_ZIP_BYTES) break;
  }

  const data = yield* Effect.forEach(
    selected,
    (entry) =>
      Effect.gen(function* () {
        const object = yield* r2(`Failed to fetch media blob for ${entry.fname}`, () =>
          bucket.get(entry.blob),
        );
        if (!object) {
          // Like upstream: forget the row without a deletion record so it cannot propagate.
          yield* sql("Failed to forget missing media file", () =>
            storage.transactionSync(() => {
              const { usn, files } = readMeta(storage);
              const deleted = storage.sql.exec(
                "DELETE FROM media WHERE fname = ? AND blob = ?",
                entry.fname,
                entry.blob,
              ).rowsWritten;
              if (deleted > 0) storage.kv.put(metaKey, { usn, files: files - 1 } satisfies Meta);
            }),
          );
          return yield* reject(409, `Requested media file does not exist: ${entry.fname}`);
        }
        const data = new Uint8Array(
          yield* r2(`Failed to read media blob for ${entry.fname}`, () => object.arrayBuffer()),
        );
        if (data.length !== entry.size)
          return yield* reject(500, `Stored media blob size mismatch: ${entry.fname}`);
        return { fname: entry.fname, data };
      }),
    { concurrency },
  );
  return yield* zipFilesForDownload(data);
});

export const handleMedia = Effect.fn("handleMedia")(function* (
  storage: DurableObjectStorage,
  bucket: R2Bucket,
  method: string,
  body: Uint8Array,
  hostKey: string,
): Effect.fn.Return<Uint8Array, SyncError> {
  switch (method) {
    case "begin":
      yield* json(Begin, body, "media begin");
      return ok({ usn: mediaUsn(storage), sk: hostKey });
    case "mediaChanges": {
      const { lastUsn } = yield* json(Changes, body, "mediaChanges");
      if (!storage.kv.get(metaKey)) return ok([]);
      return ok(
        yield* sql("Failed to query media changes", () =>
          Array.from(
            storage.sql
              .exec(
                `SELECT fname, usn, CASE WHEN size > 0 THEN csum ELSE '' END
               FROM media WHERE usn > ? ORDER BY usn LIMIT ?`,
                lastUsn,
                changesLimit,
              )
              .raw(),
          ),
        ),
      );
    }
    case "uploadChanges":
      return yield* unzipAndValidateUpload(body).pipe(
        Effect.flatMap((changes) => publish(storage, bucket, changes)),
        Effect.ensuring(collect(storage, bucket)),
        exclusive(storage),
      );
    case "downloadFiles":
      return yield* exclusive(storage)(download(storage, bucket, body));
    case "mediaSanity": {
      const { local } = yield* json(Sanity, body, "mediaSanity");
      return ok(readMeta(storage).files === local ? "OK" : "mediaSanity");
    }
    default:
      return yield* reject(404, `Unknown media sync method: ${method}`);
  }
});
