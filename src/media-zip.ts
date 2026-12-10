import { createHash } from "node:crypto";
import { Effect, Schema } from "effect";
import {
  ZipReader,
  ZipWriter,
  Uint8ArrayReader,
  Uint8ArrayWriter,
} from "@zip.js/zip.js/lib/zip-core-custom.js";

import { maxPayloadBytes, reject, SyncError } from "./protocol.ts";

const MAX_MEDIA_FILENAME_BYTES = 255;
export const MAX_MEDIA_FILES_IN_ZIP = 25;
export const MEDIA_SYNC_TARGET_ZIP_BYTES = 2_621_440; // 2.5 MiB
const MAX_META_BYTES = 50 * 1024;
const MAX_INDIVIDUAL_MEDIA_FILE_BYTES = 12 * 1024 * 1024;

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

const UploadMetaSchema = Schema.fromJsonString(
  Schema.Array(Schema.Tuple([Schema.String, Schema.NullOr(Schema.String)])),
);

export type UploadedChange =
  | {
      readonly kind: "add";
      readonly fname: string;
      readonly data: Uint8Array;
      readonly sha1: string;
    }
  | {
      readonly kind: "delete";
      readonly fname: string;
    };

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export const validateMediaFilename = Effect.fnUntraced(function* (
  fname: string,
): Effect.fn.Return<string, SyncError> {
  if (fname.length === 0) {
    return yield* reject(400, "Empty media filename");
  }
  if (fname === "." || fname === "..") {
    return yield* reject(400, "Invalid media filename");
  }
  if (fname.includes("/") || fname.includes("\\")) {
    return yield* reject(400, "Media filename must not contain path separators");
  }
  if (hasControlChars(fname)) {
    return yield* reject(400, "Media filename contains control characters");
  }
  if (utf8Encoder.encode(fname).length > MAX_MEDIA_FILENAME_BYTES) {
    return yield* reject(400, "Media filename exceeds maximum length");
  }
  if (fname.normalize("NFC") !== fname) {
    return yield* reject(400, "Media filename must be UTF-8 NFC normalized");
  }
  return fname;
});

async function readArchive(data: Uint8Array) {
  const zip = new ZipReader(new Uint8ArrayReader(data), {
    useWebWorkers: false,
    strictness: "strict",
    checkSignature: true,
    checkOverlappingEntry: true,
  });
  const files = new Map<string, Uint8Array>();
  let remaining = maxPayloadBytes;
  try {
    for await (const entry of zip.getEntriesGenerator()) {
      if (files.size >= MAX_MEDIA_FILES_IN_ZIP + 1 || entry.directory || entry.encrypted)
        throw reject(400, "Invalid ZIP entry");
      const limit = Math.min(
        remaining,
        entry.filename === "_meta" ? MAX_META_BYTES : MAX_INDIVIDUAL_MEDIA_FILE_BYTES,
      );
      if (entry.uncompressedSize > limit) throw reject(413, "Media upload exceeds size limit");
      const bytes = new Uint8Array(entry.uncompressedSize);
      let offset = 0;
      await entry.getData(
        new WritableStream<Uint8Array>({
          write(chunk) {
            if (offset + chunk.length > bytes.length) throw reject(400, "ZIP size mismatch");
            bytes.set(chunk, offset);
            offset += chunk.length;
          },
        }),
      );
      if (bytes.length !== offset) throw reject(400, "ZIP size mismatch");
      files.set(entry.filename, bytes);
      remaining -= bytes.length;
    }
  } finally {
    await zip.close();
  }
  return files;
}

export const unzipAndValidateUpload = Effect.fn("unzipAndValidateUpload")(function* (
  zipData: Uint8Array,
): Effect.fn.Return<readonly UploadedChange[], SyncError> {
  const extracted = yield* Effect.tryPromise({
    try: () => readArchive(zipData),
    catch: (error) => (error instanceof SyncError ? error : reject(400, "Invalid media ZIP")),
  });
  const metaBytes = extracted.get("_meta");
  if (!metaBytes) {
    return yield* reject(400, "Upload ZIP missing _meta entry");
  }
  const metaText = yield* Effect.try({
    try: () => utf8Decoder.decode(metaBytes),
    catch: () => reject(400, "Upload _meta is not valid UTF-8"),
  });
  const metaEntries = yield* Schema.decodeEffect(UploadMetaSchema)(metaText).pipe(
    Effect.mapError(() => reject(400, "Invalid upload _meta JSON")),
  );

  if (metaEntries.length > MAX_MEDIA_FILES_IN_ZIP) {
    return yield* reject(400, "Too many media changes in upload batch");
  }

  const referencedZipNames = new Set<string>();
  const changes: UploadedChange[] = [];

  for (const [actualFilename, zipEntryName] of metaEntries) {
    const fname = yield* validateMediaFilename(actualFilename);
    if (zipEntryName === null || zipEntryName === "") {
      changes.push({ kind: "delete", fname });
      continue;
    }
    if (zipEntryName === "_meta") {
      return yield* reject(400, "Upload entry cannot reference _meta");
    }
    const fileData = extracted.get(zipEntryName);
    if (!fileData) {
      return yield* reject(400, `Missing file entry in upload ZIP: ${zipEntryName}`);
    }
    if (fileData.length === 0) {
      return yield* reject(400, "Zero-byte media file is not allowed");
    }
    referencedZipNames.add(zipEntryName);
    const sha1 = createHash("sha1").update(fileData).digest("hex");
    changes.push({
      kind: "add",
      fname,
      data: fileData,
      sha1,
    });
  }

  for (const name of extracted.keys()) {
    if (name !== "_meta" && !referencedZipNames.has(name)) {
      return yield* reject(400, `Unreferenced entry in upload ZIP: ${name}`);
    }
  }

  return changes;
});

export const zipFilesForDownload = Effect.fn("zipFilesForDownload")(function* (
  files: ReadonlyArray<{ readonly fname: string; readonly data: Uint8Array }>,
): Effect.fn.Return<Uint8Array, SyncError> {
  return yield* Effect.tryPromise({
    try: async () => {
      const zip = new ZipWriter(new Uint8ArrayWriter(), { level: 0, useWebWorkers: false });
      const names: Record<string, string> = {};
      for (const [i, file] of files.entries()) {
        const key = String(i);
        await zip.add(key, new Uint8ArrayReader(file.data));
        names[key] = file.fname;
      }
      await zip.add("_meta", new Uint8ArrayReader(utf8Encoder.encode(JSON.stringify(names))));
      return zip.close();
    },
    catch: () => reject(500, "Failed to write media ZIP"),
  });
});
