// Server side of Anki's stateful v11 normal sync (rslib/src/sync/collection/*.rs and
// sync/http_server/{handlers,user}.rs). A session owns one staged database from /sync/start
// until `finish` commits it or an abort, failed operation or bad sanity check discards it.
// The caller persists `db` when `handle` reports "committed" and closes it otherwise.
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
import type { Database } from "./snapshot.ts";
import { exchangeChanges } from "./changes.ts";

type SessionState = "active" | "committed" | "discarded";

const StartRequest = Schema.Struct({
  minUsn: Schema.Int,
  lnewer: Schema.Boolean,
  // Used by old clients, and still by AnkiDroid.
  graves: Schema.optionalKey(LegacyGraves),
});
const ApplyGravesRequest = Schema.Struct({ chunk: Graves });
const ApplyChangesRequest = Schema.Struct({ changes: Schema.Unknown });
const ApplyChunkRequest = Schema.Struct({ chunk: Chunk });
const SanityCheckRequest = Schema.Struct({ client: SanityCounts });
/** Rust serializes its empty PhantomData field as {"_pad":null}. */
const EmptyInput = Schema.Struct({ _pad: Schema.optionalKey(Schema.Null) });

/** SyncRequest::json(): a malformed body is a 400 that leaves the session alone. */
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

// Day rollover ---------------------------------------------------------------------------

/** Config values are JSON blobs; a missing, non-blob or invalid value reads as None. */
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

/** Collection::set_config(): stamped with the collection USN, skipped when unchanged. */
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
/** Minutes west of UTC, if FixedOffset::west_opt accepts it. */
function utcOffset(db: Database, key: string) {
  const minutes = configInt(db, key, -i32Max - 1, i32Max);
  return minutes !== undefined && Math.abs(minutes * 60) < 86_400 ? minutes * 60 : undefined;
}

/** scheduler/timing.rs sched_timing_today(): days elapsed since collection creation. */
function daysElapsed(db: Database, usn: number, now: number) {
  const crt = Number(db.rows("select crt from col")[0]?.[0]);
  // On the server the configured offset wins, falling back to UTC.
  const west = utcOffset(db, "localOffset") ?? 0;
  const localDay = (secs: number, offsetWest: number) => Math.floor((secs - offsetWest) / 86_400);

  if (configInt(db, "schedVer", 1, 2) !== 2) return Math.trunc((now - crt) / 86_400) >>> 0;
  let rollover = configInt(db, "rollover", 0, 0xff);
  if (rollover === undefined) {
    // An older Anki version failed to set this.
    setConfig(db, "rollover", 4, usn, now);
    rollover = 4;
  }
  const rolloverSecs = Math.min(rollover, 23) * 3600;
  const creationWest = utcOffset(db, "creationOffset");
  if (creationWest === undefined) {
    // Legacy cutoff: the creation day's rollover, measured in the current offset.
    const crtRollover = localDay(crt, west) * 86_400 + rolloverSecs + west;
    return Math.trunc((now - crtRollover) / 86_400) >>> 0;
  }
  const today = localDay(now, west);
  const rolloverPassed = today * 86_400 + rolloverSecs <= now - west;
  const days = today - localDay(crt, creationWest) - (rolloverPassed ? 0 : 1);
  return Math.max(days, 0);
}

/**
 * Collection::unbury_if_day_rolled_over(), run by server_start. Buried cards return to the
 * queue their type implies without being marked modified; rslib's card write still
 * normalises their `data`.
 */
function unburyIfDayRolledOver(db: Database, usn: number) {
  const now = Math.floor(Date.now() / 1000);
  const today = daysElapsed(db, usn, now);
  const lastUnburied = configInt(db, "lastUnburied", 0, 0xffffffff) ?? 0;
  if (!(lastUnburied < today || today + 7 < lastUnburied)) return;
  for (const [id, type, due, data] of db.rows(
    "select id, type, due, data from cards where queue in (-2, -3)",
  )) {
    // Card::restore_queue_from_type(): learning cards due as a timestamp go to the intraday
    // learn queue, otherwise to day learn.
    const queue =
      type === 1 || type === 3 ? (Number(due) > 1_000_000_000 ? 1 : 3) : type === 2 ? 2 : 0;
    db.run("update cards set queue = ?, data = ? where id = ?", [
      queue,
      cardData(typeof data === "string" ? data : ""),
      id ?? null,
    ]);
  }
  setConfig(db, "lastUnburied", today, usn, now);
}

// Session --------------------------------------------------------------------------------

export class SyncSession {
  /** Response body for /sync/start: server tombstones the client has not seen. */
  readonly start: Graves;
  readonly db: Database;
  readonly key: string;
  /** col.usn at start; stamps everything this session writes. */
  private readonly serverUsn: number;
  /** The client's USN at its last sync; server rows at or above it are pending. */
  private readonly clientUsn: number;
  private readonly clientIsNewer: boolean;
  private chunkIds: ChunkableIds | undefined;
  private state: SessionState = "active";
  get active() {
    return this.state === "active";
  }

  /** server_start(). `db` must be a private copy of the stored collection. */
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

  /**
   * One stateful sync request. Status codes follow the upstream handlers: 400 for a
   * malformed body or failed operation (clients show "check database"), 409 when no
   * session with this key is active. A failed operation also discards the session.
   */
  handle(
    key: string,
    method: string,
    payload: unknown,
  ): { readonly reply: unknown; readonly state: SessionState } {
    if (method === "abort") {
      decode(EmptyInput, payload, true);
      this.state = "discarded";
      return { reply: null, state: this.state };
    }
    const run = this.operation(method, payload);
    if (!key) throw reject(400, "missing skey");
    if (this.state !== "active") throw reject(409, "no active sync");
    if (key !== this.key) throw reject(409, "active sync with different key");
    try {
      return { reply: run() ?? null, state: this.state };
    } catch (error) {
      this.state = "discarded";
      throw failed(error);
    }
  }

  /** Decodes the request body, returning the operation to run once the key is checked. */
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
          // Upstream drops the open collection without waiting for the client's abort.
          if (result.status === "bad") this.state = "discarded";
          return result;
        };
      }
      case "finish":
        decode(EmptyInput, payload, true);
        return () => {
          // server_finish(): last sync time, next USN and modification time.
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

/** with_sync_state(): an operation error becomes "op failed" (400). */
const failed = (error: unknown) =>
  error instanceof SyncError
    ? error
    : reject(
        400,
        `op failed in sync_state: ${error instanceof Error ? error.message : String(error)}`,
      );
