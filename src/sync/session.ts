import { Schema } from "effect";
import {
  applyChunk,
  applyGraves,
  cardData,
  Chunk,
  chunkableIds,
  type ChunkableIds,
  Graves,
  LegacyGraves,
  nextChunk,
  pendingGraves,
  SanityCounts,
  sanityCheck,
} from "./chunks.ts";
import { reject, SyncError } from "./protocol.ts";
import type { Database } from "../sqlite.ts";
import { restoredQueue } from "../mcp/cards.ts";
import { exchangeChanges } from "./changes.ts";

type SessionState = "active" | "committed" | "discarded";

const StartRequest = Schema.Struct({
  minUsn: Schema.Int,
  lnewer: Schema.Boolean,
  graves: Schema.optionalKey(LegacyGraves),
});
const ApplyGravesRequest = Schema.Struct({ chunk: Graves });
const ApplyChangesRequest = Schema.Struct({ changes: Schema.Unknown });
const ApplyChunkRequest = Schema.Struct({ chunk: Chunk });
const SanityCheckRequest = Schema.Struct({ client: SanityCounts });
const EmptyInput = Schema.Struct({ _pad: Schema.optionalKey(Schema.Null) });

function decode<S extends Schema.Decoder<unknown>>(
  schema: S,
  input: unknown,
  strict = false,
): S["Type"] {
  try {
    return Schema.decodeUnknownSync(schema)(
      input,
      strict ? { onExcessProperty: "error" } : undefined,
    );
  } catch {
    throw reject(400, "invalid json");
  }
}

function usnOf(db: Database) {
  const usn = db.rows("select usn from col")[0]?.[0];
  if (typeof usn !== "number") throw new Error("unsupported collection");
  return usn;
}

function configInt(db: Database, key: string, min: number, max: number) {
  const value = db.rows("select val from config where key = ?", [key])[0]?.[0];
  if (!(value instanceof Uint8Array)) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(value),
    );
    return typeof parsed === "number" && Number.isInteger(parsed) && parsed >= min && parsed <= max
      ? parsed
      : undefined;
  } catch {
    return undefined;
  }
}

function setConfig(db: Database, key: string, value: number, usn: number, now: number) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const current = db.rows("select val from config where key = ?", [key])[0]?.[0];
  if (current instanceof Uint8Array && Buffer.from(current).equals(bytes)) return;
  db.run("insert or replace into config (key, usn, mtime_secs, val) values (?, ?, ?, ?)", [
    key,
    usn,
    now,
    bytes,
  ]);
}

const i32Max = 2 ** 31 - 1;
function utcOffset(db: Database, key: string) {
  const minutes = configInt(db, key, -i32Max - 1, i32Max);
  return minutes !== undefined && Math.abs(minutes * 60) < 86_400 ? minutes * 60 : undefined;
}

function daysElapsed(db: Database, usn: number, now: number) {
  const crt = Number(db.rows("select crt from col")[0]?.[0]);
  const west = utcOffset(db, "localOffset") ?? 0;
  const localDay = (secs: number, offsetWest: number) => Math.floor((secs - offsetWest) / 86_400);

  if (configInt(db, "schedVer", 1, 2) !== 2) return Math.trunc((now - crt) / 86_400) >>> 0;
  let rollover = configInt(db, "rollover", 0, 0xff);
  if (rollover === undefined) {
    setConfig(db, "rollover", 4, usn, now);
    rollover = 4;
  }
  const rolloverSecs = Math.min(rollover, 23) * 3600;
  const creationWest = utcOffset(db, "creationOffset");
  if (creationWest === undefined) {
    const crtRollover = localDay(crt, west) * 86_400 + rolloverSecs + west;
    return Math.trunc((now - crtRollover) / 86_400) >>> 0;
  }
  const today = localDay(now, west);
  const rolloverPassed = today * 86_400 + rolloverSecs <= now - west;
  const days = today - localDay(crt, creationWest) - (rolloverPassed ? 0 : 1);
  return Math.max(days, 0);
}

function unburyIfDayRolledOver(db: Database, usn: number) {
  const now = Math.floor(Date.now() / 1000);
  const today = daysElapsed(db, usn, now);
  const lastUnburied = configInt(db, "lastUnburied", 0, 0xffffffff) ?? 0;
  if (!(lastUnburied < today || today + 7 < lastUnburied)) return;
  for (const [id, type, due, data] of db.rows(
    "select id, type, due, data from cards where queue in (-2, -3)",
  )) {
    const queue = restoredQueue(Number(type), Number(due));
    db.run("update cards set queue = ?, data = ? where id = ?", [
      queue,
      cardData(typeof data === "string" ? data : ""),
      id ?? null,
    ]);
  }
  setConfig(db, "lastUnburied", today, usn, now);
}

export class SyncSession {
  readonly start: Graves;
  readonly db: Database;
  readonly key: string;
  private readonly serverUsn: number;
  private readonly clientUsn: number;
  private readonly clientIsNewer: boolean;
  private chunkIds: ChunkableIds | undefined;
  private state: SessionState = "active";
  get active() {
    return this.state === "active";
  }

  constructor(db: Database, payload: unknown, key: string) {
    if (!key) throw reject(400, "missing skey");
    const request = decode(StartRequest, payload);
    this.db = db;
    this.key = key;
    this.clientUsn = request.minUsn;
    this.clientIsNewer = request.lnewer;
    try {
      this.serverUsn = usnOf(db);
      unburyIfDayRolledOver(db, this.serverUsn);
      this.start = pendingGraves(db, this.clientUsn);
      if (request.graves) applyGraves(db, request.graves, this.serverUsn);
    } catch (error) {
      throw failed(error);
    }
  }

  handle(
    method: string,
    payload: unknown,
  ): { readonly reply: unknown; readonly state: SessionState } {
    const run = this.operation(method, payload);
    try {
      return { reply: run() ?? null, state: this.state };
    } catch (error) {
      this.state = "discarded";
      throw failed(error);
    }
  }

  private operation(method: string, payload: unknown): () => unknown {
    switch (method) {
      case "applyGraves": {
        const { chunk } = decode(ApplyGravesRequest, payload);
        return () => applyGraves(this.db, chunk, this.serverUsn);
      }
      case "applyChanges": {
        const { changes } = decode(ApplyChangesRequest, payload);
        return () =>
          exchangeChanges(this.db, changes, this.clientUsn, this.serverUsn, this.clientIsNewer);
      }
      case "chunk":
        decode(EmptyInput, payload, true);
        return () => {
          this.chunkIds ??= chunkableIds(this.db, this.clientUsn);
          return nextChunk(this.db, this.chunkIds);
        };
      case "applyChunk": {
        const { chunk } = decode(ApplyChunkRequest, payload);
        return () => applyChunk(this.db, chunk, this.clientUsn);
      }
      case "sanityCheck2": {
        const { client } = decode(SanityCheckRequest, payload);
        return () => {
          const result = sanityCheck(this.db, client);
          if (result.status === "bad") this.state = "discarded";
          return result;
        };
      }
      case "finish":
        decode(EmptyInput, payload, true);
        return () => {
          const now = Date.now();
          this.db.run("update col set ls = ?, usn = usn + 1, mod = ?", [now, now]);
          this.state = "committed";
          return now;
        };
      default:
        throw reject(404, "unknown sync method");
    }
  }
}

const failed = (error: unknown) =>
  error instanceof SyncError
    ? error
    : reject(
        400,
        `op failed in sync_state: ${error instanceof Error ? error.message : String(error)}`,
      );
