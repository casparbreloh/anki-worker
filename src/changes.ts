// Server half of /sync/applyChanges: notetypes, decks, deck config, tags and collection
// config, exchanged as Anki's legacy "schema 11" JSON. Ported from Anki 26.11
// rslib/src/sync/collection/changes.rs, the schema11.rs converters for decks, deck config
// and notetypes, and the storage SQL they call. The JSON readers follow the serde
// attributes upstream: missing required keys and wrongly typed strict keys reject the
// whole request, `default_on_invalid` keys fall back like upstream, and keys the server
// does not know are kept in each object's `other` JSON so they round-trip.
import { Schema } from "effect";
import { parseSyncJson, stringifySyncJson } from "./json.ts";
import * as P from "./proto.ts";
import { reject } from "./protocol.ts";
import type { Database, SqlValue } from "./snapshot.ts";

type Json = unknown;
type JsonObject = Record<string, Json>;

// Wire envelope ---------------------------------------------------------------

const UnchunkedChanges = Schema.Struct({
  models: Schema.Array(Schema.Unknown),
  decks: Schema.Tuple([Schema.Array(Schema.Unknown), Schema.Array(Schema.Unknown)]),
  tags: Schema.Array(Schema.String),
  conf: Schema.optionalKey(Schema.Record(Schema.String, Schema.Unknown)),
  crt: Schema.optionalKey(Schema.Int),
});

class Invalid extends Error {}
const fail = (message: string): never => {
  throw new Invalid(message);
};

/** JSON.parse already rounded integers beyond 2^53; refuse rather than store them. */
function assertLossless(value: Json, path: string) {
  if (typeof value === "number") {
    if (Number.isInteger(value) && !Number.isSafeInteger(value))
      fail(`${path}: integer exceeds JavaScript precision`);
  } else if (Array.isArray(value)) {
    value.forEach((item, i) => assertLossless(item, `${path}[${i}]`));
  } else if (value !== null && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) assertLossless(v, `${path}.${k}`);
  }
}
const parseJson = (text: string, path: string): Json => {
  const value = parseSyncJson(text);
  assertLossless(value, path);
  return value;
};

// serde-equivalent field readers ---------------------------------------------

type Read<T> = (value: Json) => T;

const isObject = (v: Json): v is JsonObject =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const object: Read<JsonObject> = (v) => (isObject(v) ? v : fail("expected object"));
const string: Read<string> = (v) => (typeof v === "string" ? v : fail("expected string"));
const boolean: Read<boolean> = (v) => (typeof v === "boolean" ? v : fail("expected bool"));
const integer =
  (min: number, max: number): Read<number> =>
  (v) =>
    typeof v === "number" && Number.isInteger(v) && v >= min && v <= max
      ? v
      : fail(`expected integer in ${min}..${max}`);
const u8 = integer(0, 0xff);
const u16 = integer(0, 0xffff);
const u32 = integer(0, 0xffffffff);
const i32 = integer(-0x80000000, 0x7fffffff);
/** Database ids, timestamps and USNs: must also be exact JavaScript numbers. */
const safeInt = integer(Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER);
const minI64 = -(2n ** 63n);
const maxI64 = 2n ** 63n - 1n;
/** i64 kept in protobuf blobs: unsafe values stay BigInt. */
const i64: Read<number | bigint> = (v) => {
  if (typeof v === "bigint") {
    if (v < minI64 || v > maxI64) fail("expected i64");
    return Number.isSafeInteger(Number(v)) && BigInt(Number(v)) === v ? Number(v) : v;
  }
  return safeInt(v);
};
/** serde_json deserialises f32 from any JSON number. */
const f32: Read<number> = (v) => (typeof v === "number" ? Math.fround(v) : fail("expected number"));
const array =
  <T>(item: Read<T>): Read<T[]> =>
  (v) =>
    Array.isArray(v) ? v.map(item) : fail("expected array");
const nullable =
  <T>(item: Read<T>): Read<T | undefined> =>
  (v) =>
    v === null ? undefined : item(v);
/** serde_aux deserialize_number_from_string for i64. */
const numberFromString: Read<number | bigint> = (v) =>
  typeof v === "string" && /^[+-]?\d+$/.test(v) ? i64(BigInt(v)) : i64(v);
/** The same for ids and timestamps that live in SQL columns. */
const idFromString: Read<number> = (v) => {
  const n = numberFromString(v);
  return typeof n === "number" ? n : fail("id exceeds JavaScript precision");
};
/** serde_aux deserialize_bool_from_anything. */
const boolFromAnything: Read<boolean> = (v) => {
  if (typeof v === "boolean") return v;
  if (v === 1 || v === "1" || v === "true") return true;
  if (v === 0 || v === "0" || v === "false") return false;
  return fail("expected bool-like value");
};
const oneOf =
  (...allowed: number[]): Read<number> =>
  (v) =>
    allowed.includes(v as number) ? (v as number) : fail(`expected one of ${allowed.join(", ")}`);

/** Plain field (no `default`): missing is an error, except `Option` fields which read as None. */
const req = <T>(o: JsonObject, key: string, read: Read<T>): T => {
  if (!(key in o)) fail(`missing field ${key}`);
  return within(key, () => read(o[key]));
};
const opt = <T>(o: JsonObject, key: string, read: Read<T>): T | undefined =>
  o[key] === undefined || o[key] === null ? undefined : within(key, () => read(o[key]));
/** `#[serde(default)]`. */
const def = <T>(o: JsonObject, key: string, read: Read<T>, fallback: T): T =>
  key in o ? within(key, () => read(o[key])) : fallback;
/** `#[serde(deserialize_with = "default_on_invalid")]` without `default`: must be present. */
const lenient = <T>(o: JsonObject, key: string, read: Read<T>, fallback: T): T => {
  if (!(key in o)) fail(`missing field ${key}`);
  return orDefault(read, o[key], fallback);
};
/** `#[serde(default, deserialize_with = "default_on_invalid")]`. */
const lenientDef = <T>(o: JsonObject, key: string, read: Read<T>, fallback: T): T =>
  key in o ? orDefault(read, o[key], fallback) : fallback;
const orDefault = <T>(read: Read<T>, value: Json, fallback: T): T => {
  try {
    return read(value);
  } catch (error) {
    if (error instanceof Invalid) return fallback;
    throw error;
  }
};
const within = <T>(key: string, run: () => T): T => {
  try {
    return run();
  } catch (error) {
    if (error instanceof Invalid && !error.message.startsWith(key))
      throw new Invalid(`${key}: ${error.message}`);
    throw error;
  }
};
/** serde `#[serde(flatten)] other: HashMap<String, Value>`. */
const otherKeys = (o: JsonObject, known: ReadonlySet<string>): JsonObject =>
  Object.fromEntries(Object.entries(o).filter(([k]) => !known.has(k)));

// Rust numeric casts and f32 output -------------------------------------------

const wrapI32 = (n: number | bigint) => Number(BigInt.asIntN(32, BigInt(n)));
const wrapU32 = (n: number) => Number(BigInt.asUintN(32, BigInt(n)));
const wrapU16 = (n: number) => n & 0xffff;
const wrapU8 = (n: number) => n & 0xff;
/** `f32 as u32` / `as u16` saturate and map NaN to 0. */
const saturate = (n: number, max: number) =>
  Number.isNaN(n) ? 0 : Math.min(max, Math.max(0, Math.trunc(n)));
/** serde_json writes f32 with the shortest digits that round-trip; non-finite as null. */
function f32Json(value: number): number | null {
  const x = Math.fround(value);
  if (!Number.isFinite(x)) return null;
  for (let digits = 1; digits <= 9; digits++) {
    const candidate = Number(x.toPrecision(digits));
    if (Math.fround(candidate) === x) return candidate;
  }
  return x;
}
const f32sJson = (values: unknown) => (values as number[]).map(f32Json);

// `other` JSON blobs -----------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const otherToBytes = (other: JsonObject) =>
  Object.keys(other).length ? encoder.encode(stringifySyncJson(other)) : new Uint8Array();
/** parse_other_fields(): unreadable JSON is dropped upstream too, but we refuse instead. */
function parseOther(bytes: unknown, reserved: ReadonlySet<string>): JsonObject {
  const raw = bytes as Uint8Array;
  if (!raw.length) return {};
  const parsed = parseJson(decoder.decode(raw), "other");
  if (!isObject(parsed)) throw new Error("Stored extra JSON is not an object");
  return otherKeys(parsed, reserved);
}
/** Later keys win, so known fields override stray duplicates kept in `other`. */
const withOther = (other: JsonObject, known: JsonObject) => ({ ...other, ...known });

// Names -------------------------------------------------------------------------

const isAsciiControl = (c: string) => c < " " || c === "\x7f";
const whitespace = /^[\p{White_Space}]+|[\p{White_Space}]+$/gu;

/** NativeDeckName::from_human_name(). */
export function nativeDeckName(human: string) {
  return human
    .split("::")
    .map((component) => {
      const out = component
        .normalize("NFC")
        .split("")
        .filter((c) => !isAsciiControl(c))
        .join("");
      const trimmed = out.replace(/^[\p{White_Space}:]+|[\p{White_Space}:]+$/gu, "");
      return trimmed || "blank";
    })
    .join("\x1f");
}

/** normalize_tag_name(). */
export function normalizeTagName(name: string) {
  const normalized = name
    .split("::")
    .map((component) => {
      const out = component
        .normalize("NFC")
        .split("")
        .filter((c) => !isAsciiControl(c) && c !== " " && c !== "　")
        .join("");
      return out.replace(whitespace, "") || "blank";
    })
    .join("::");
  if (!normalized) fail("blank tag");
  return normalized;
}

// SQL helpers ---------------------------------------------------------------------

const first = (db: Database, sql: string, params: SqlValue[] = []) => db.rows(sql, params)[0];
export const blob = (value: SqlValue | undefined) => {
  if (value instanceof Uint8Array) return value;
  if (typeof value === "string") return encoder.encode(value);
  throw new Error("Expected blob column");
};
const nowSecs = () => Math.floor(Date.now() / 1000);
const pending = (minUsn: number) => (minUsn === -1 ? "usn = ?" : "usn >= ?");

// Decks -------------------------------------------------------------------------------

const deckReserved = new Set([
  "usn",
  "revToday",
  "newLimit",
  "dyn",
  "reviewLimit",
  "newToday",
  "timeToday",
  "reviewLimitToday",
  "extendNew",
  "mod",
  "newLimitToday",
  "desc",
  "name",
  "lrnToday",
  "conf",
  "browserCollapsed",
  "extendRev",
  "id",
  "collapsed",
  "desiredRetention",
]);
const deckCommonKeys = [
  "id",
  "mod",
  "name",
  "usn",
  "lrnToday",
  "revToday",
  "newToday",
  "timeToday",
  "collapsed",
  "browserCollapsed",
  "desc",
  "md",
  "dyn",
];
const normalDeckKeys = new Set([
  ...deckCommonKeys,
  "conf",
  "extendNew",
  "extendRev",
  "reviewLimit",
  "newLimit",
  "reviewLimitToday",
  "newLimitToday",
  "desiredRetention",
]);
const filteredDeckKeys = new Set([
  ...deckCommonKeys,
  "resched",
  "terms",
  "separate",
  "delays",
  "previewDelay",
  "previewAgainSecs",
  "previewHardSecs",
  "previewGoodSecs",
]);

interface StoredDeck {
  id: number;
  name: string;
  mtime: number;
  usn: number;
  common: P.Decoded;
  kind: P.Decoded;
}

/** TodayAmountSchema11 from Vec<Value>: last item is the amount, the one before the day. */
const todayAmount: Read<{ day: number; amount: number }> = (v) => {
  const items = [...array((x) => x)(v)];
  // serde_json Value::as_i64(): integers within i64, else 0
  const int = (x: Json) =>
    (typeof x === "number" && Number.isSafeInteger(x)) ||
    (typeof x === "bigint" && x >= minI64 && x <= maxI64)
      ? wrapI32(x)
      : 0;
  const amount = int(items.pop());
  const day = int(items.pop());
  return { day, amount };
};
/** serde-derived structs also accept the sequence form `[limit, today]`. */
const dayLimit: Read<P.Decoded> = (v) => {
  if (Array.isArray(v)) {
    if (v.length !== 2) fail("expected [limit, today]");
    return { limit: u32(v[0]), today: u32(v[1]) };
  }
  const o = object(v);
  return { limit: req(o, "limit", u32), today: req(o, "today", u32) };
};
const searchTerm: Read<P.Decoded> = (v) => {
  if (Array.isArray(v)) {
    if (v.length !== 3) fail("expected [search, limit, order]");
    return termFields(v[0], v[1], v[2]);
  }
  const o = object(v);
  return termFields(
    req(o, "search", (x) => x),
    req(o, "limit", (x) => x),
    req(o, "order", (x) => x),
  );
};
const termFields = (search: Json, limit: Json, order: Json) => ({
  search: string(search),
  limit: Math.max(
    0,
    within("limit", () => {
      const n = numberFromString(limit);
      return i32(typeof n === "bigint" ? fail("limit out of range") : n);
    }),
  ),
  order: i32(order),
});

/** DeckSchema11 deserialisation plus From<DeckSchema11> for Deck. */
function deckFromWire(value: Json): StoredDeck {
  const o = { ...object(value) };
  const dyn = o.dyn;
  let filtered: boolean;
  if (typeof dyn === "boolean") {
    filtered = dyn;
    o.dyn = dyn ? 1 : 0;
  } else if (typeof dyn === "number") {
    filtered = dyn === 1;
  } else return fail(dyn === undefined ? "missing field dyn" : "dyn was wrong type");
  delete o.return;

  const id = req(o, "id", idFromString);
  const today = {
    lrn: req(o, "lrnToday", todayAmount),
    rev: req(o, "revToday", todayAmount),
    new: req(o, "newToday", todayAmount),
    time: req(o, "timeToday", todayAmount),
  };
  const deck = {
    id,
    mtime: def(o, "mod", idFromString, 0),
    name: req(o, "name", string),
    usn: req(o, "usn", i32),
    collapsed: req(o, "collapsed", boolean),
    browserCollapsed: def(o, "browserCollapsed", boolean, false),
    desc: def(o, "desc", string, ""),
    md: def(o, "md", boolean, false),
  };
  req(o, "dyn", u8);
  const other = otherKeys(o, filtered ? filteredDeckKeys : normalDeckKeys);

  // Combine per-counter days into one; counters from an earlier day reset.
  const maxDay = Math.max(today.time.day, today.new.day, today.rev.day);
  const amount = (t: { day: number; amount: number }) => (t.day === maxDay ? t.amount : 0);
  const common: P.Decoded = {
    studyCollapsed: deck.collapsed,
    browserCollapsed: deck.browserCollapsed,
    lastDayStudied: wrapU32(maxDay),
    newStudied: amount(today.new),
    reviewStudied: amount(today.rev),
    learningStudied: amount(today.lrn),
    millisecondsStudied: today.time.amount,
    other: otherToBytes(other),
  };

  let kind: P.Decoded;
  if (filtered) {
    kind = {
      filtered: {
        reschedule: req(o, "resched", boolFromAnything),
        searchTerms: req(o, "terms", array(searchTerm)),
        delays: lenientDef(o, "delays", nullable(array(f32)), undefined) ?? [],
        previewDelay: def(o, "previewDelay", u32, 0),
        previewAgainSecs: def(o, "previewAgainSecs", u32, 0),
        previewHardSecs: def(o, "previewHardSecs", u32, 0),
        previewGoodSecs: def(o, "previewGoodSecs", u32, 0),
      },
    };
    def(o, "separate", boolean, false);
  } else {
    const retention = lenientDef(o, "desiredRetention", nullable(u32), undefined);
    kind = {
      normal: {
        configId: req(o, "conf", numberFromString),
        extendNew: Math.max(0, lenientDef(o, "extendNew", i32, 0)),
        extendReview: Math.max(0, lenientDef(o, "extendRev", i32, 0)),
        description: deck.desc,
        markdownDescription: deck.md,
        reviewLimit: lenientDef(o, "reviewLimit", nullable(u32), undefined),
        newLimit: lenientDef(o, "newLimit", nullable(u32), undefined),
        reviewLimitToday: lenientDef(o, "reviewLimitToday", nullable(dayLimit), undefined),
        newLimitToday: lenientDef(o, "newLimitToday", nullable(dayLimit), undefined),
        desiredRetention:
          retention === undefined ? undefined : Math.fround(Math.fround(retention) / 100),
      },
    };
  }
  return {
    id,
    name: nativeDeckName(deck.name),
    mtime: deck.mtime,
    usn: deck.usn,
    common,
    kind,
  };
}

/** From<Deck> for DeckSchema11. */
function deckToWire(row: SqlValue[]): JsonObject {
  const [id, name, mtime, usn, commonBlob, kindBlob] = row;
  const c = P.decode(P.DeckCommon, blob(commonBlob));
  const k = P.decode(P.DeckKind, blob(kindBlob));
  const normal = k.normal as P.Decoded | undefined;
  const filtered = k.filtered as P.Decoded | undefined;
  if (!normal && !filtered) throw new Error(`invalid deck kind: ${String(id)}`);
  const day = wrapI32(c.lastDayStudied as number);
  const common: JsonObject = {
    id,
    mod: mtime,
    name: String(name).replaceAll("\x1f", "::"),
    usn,
    lrnToday: [day, c.learningStudied],
    revToday: [day, c.reviewStudied],
    newToday: [day, c.newStudied],
    timeToday: [day, c.millisecondsStudied],
    collapsed: c.studyCollapsed,
    browserCollapsed: c.browserCollapsed,
    desc: normal ? normal.description : "",
    ...(normal?.markdownDescription ? { md: true } : {}),
    dyn: filtered ? 1 : 0,
  };
  const other = parseOther(c.other, deckReserved);
  if (normal) {
    const dayLimitJson = (d: unknown) =>
      d ? { limit: (d as P.Decoded).limit, today: (d as P.Decoded).today } : null;
    const retention = normal.desiredRetention as number | undefined;
    return withOther(other, {
      ...common,
      conf: normal.configId,
      extendNew: wrapI32(normal.extendNew as number),
      extendRev: wrapI32(normal.extendReview as number),
      reviewLimit: normal.reviewLimit ?? null,
      newLimit: normal.newLimit ?? null,
      reviewLimitToday: dayLimitJson(normal.reviewLimitToday),
      newLimitToday: dayLimitJson(normal.newLimitToday),
      desiredRetention:
        retention === undefined ? null : saturate(Math.fround(retention * 100), 0xffffffff),
    });
  }
  const f = filtered!;
  const delays = f.delays as number[];
  return withOther(other, {
    ...common,
    resched: f.reschedule,
    terms: (f.searchTerms as P.Decoded[]).map((t) => [
      t.search,
      wrapI32(t.limit as number),
      t.order,
    ]),
    separate: true,
    delays: delays.length ? f32sJson(delays) : null,
    previewDelay: f.previewDelay,
    previewAgainSecs: f.previewAgainSecs,
    previewHardSecs: f.previewHardSecs,
    previewGoodSecs: f.previewGoodSecs,
  });
}

// Deck config ------------------------------------------------------------------------

const deckConfigKeys = new Set([
  "id",
  "mod",
  "name",
  "usn",
  "maxTaken",
  "autoplay",
  "timer",
  "replayq",
  "new",
  "rev",
  "lapse",
  "dyn",
  "newMix",
  "newPerDayMinimum",
  "interdayLearningMix",
  "reviewOrder",
  "newSortOrder",
  "newGatherPriority",
  "buryInterdayLearning",
  "fsrsWeights",
  "fsrsParams5",
  "fsrsParams6",
  "desiredRetention",
  "ignoreRevlogsBeforeDate",
  "easyDaysPercentages",
  "stopTimerOnAnswer",
  "secondsToShowQuestion",
  "secondsToShowAnswer",
  "questionAction",
  "answerAction",
  "waitForAudio",
  "sm2Retention",
  "weightSearch",
]);
const deckConfigReserved = new Set([
  ...[...deckConfigKeys].filter((k) => !["new", "rev", "lapse"].includes(k)),
  "replayq",
]);
const newKeys = new Set(["bury", "delays", "initialFactor", "ints", "order", "perDay"]);
const revKeys = new Set(["bury", "ease4", "ivlFct", "maxIvl", "perDay", "hardFactor"]);
const lapseKeys = new Set(["delays", "leechAction", "leechFails", "minInt", "mult"]);

interface NewConf {
  bury: boolean;
  delays: number[];
  initialFactor: number;
  good: number;
  easy: number;
  order: number;
  perDay: number;
  other: JsonObject;
}
const newConfDefault: NewConf = {
  bury: false,
  delays: [1, 10],
  initialFactor: 2500,
  good: 1,
  easy: 4,
  order: 1,
  perDay: 20,
  other: {},
};
const newConf: Read<NewConf> = (v) => {
  const o = object(v);
  const ints = (() => {
    if (!("ints" in o)) return fail("missing field ints");
    const values = orDefault(array(u16), o.ints, []);
    return values.length >= 2 ? { good: values[0]!, easy: values[1]! } : { good: 1, easy: 4 };
  })();
  return {
    bury: def(o, "bury", boolean, false),
    delays: lenient(o, "delays", array(f32), []),
    initialFactor: req(o, "initialFactor", u16),
    ...ints,
    order: lenient(o, "order", oneOf(0, 1), 1),
    perDay: lenient(o, "perDay", u32, 0),
    other: otherKeys(o, newKeys),
  };
};
const revConfDefault = {
  bury: false,
  ease4: Math.fround(1.3),
  ivlFct: 1,
  maxIvl: 36500,
  perDay: 200,
  hardFactor: Math.fround(1.2),
  other: {} as JsonObject,
};
const revConf: Read<typeof revConfDefault> = (v) => {
  const o = object(v);
  return {
    bury: def(o, "bury", boolean, false),
    ease4: req(o, "ease4", f32),
    ivlFct: req(o, "ivlFct", f32),
    maxIvl: req(o, "maxIvl", u32),
    perDay: lenient(o, "perDay", u32, 0),
    hardFactor: def(o, "hardFactor", f32, Math.fround(1.2)),
    other: otherKeys(o, revKeys),
  };
};
const lapseConfDefault = {
  delays: [10],
  leechAction: 1,
  leechFails: 8,
  minInt: 1,
  mult: 0,
  other: {} as JsonObject,
};
const lapseConf: Read<typeof lapseConfDefault> = (v) => {
  const o = object(v);
  return {
    delays: lenient(o, "delays", array(f32), []),
    leechAction: lenient(o, "leechAction", oneOf(0, 1), 1),
    leechFails: req(o, "leechFails", u32),
    minInt: req(o, "minInt", u32),
    mult: req(o, "mult", f32),
    other: otherKeys(o, lapseKeys),
  };
};

interface StoredDeckConfig {
  id: number;
  name: string;
  mtime: number;
  usn: number;
  inner: P.Decoded;
}

/** DeckConfSchema11 deserialisation plus From<DeckConfSchema11> for DeckConfig. */
function deckConfigFromWire(value: Json): StoredDeckConfig {
  const o = object(value);
  const id = req(o, "id", idFromString);
  const mtime = req(o, "mod", idFromString);
  const name = req(o, "name", string);
  const usn = req(o, "usn", i32);
  const maxTaken = req(o, "maxTaken", i32);
  const autoplay = req(o, "autoplay", boolean);
  const timer = lenient(o, "timer", u8, 0);
  const n = lenient(o, "new", newConf, newConfDefault);
  const r = lenient(o, "rev", revConf, revConfDefault);
  const l = lenient(o, "lapse", lapseConf, lapseConfDefault);
  lenientDef(o, "dyn", boolean, false);
  const other = otherKeys(o, deckConfigKeys);
  if (Object.keys(n.other).length) other.new = n.other;
  if (Object.keys(r.other).length) other.rev = r.other;
  if (Object.keys(l.other).length) other.lapse = l.other;
  const inner: P.Decoded = {
    learnSteps: n.delays,
    relearnSteps: l.delays,
    newPerDay: n.perDay,
    reviewsPerDay: r.perDay,
    newPerDayMinimum: def(o, "newPerDayMinimum", u32, 0),
    initialEase: Math.fround(n.initialFactor / 1000),
    easyMultiplier: r.ease4,
    hardMultiplier: r.hardFactor,
    lapseMultiplier: l.mult,
    intervalMultiplier: r.ivlFct,
    maximumReviewInterval: r.maxIvl,
    minimumLapseInterval: l.minInt,
    graduatingIntervalGood: n.good,
    graduatingIntervalEasy: n.easy,
    // schema 11 Random=0/Due=1; protobuf Due=0/Random=1
    newCardInsertOrder: n.order === 0 ? 1 : 0,
    newCardGatherPriority: def(o, "newGatherPriority", i32, 0),
    newCardSortOrder: def(o, "newSortOrder", i32, 0),
    reviewOrder: def(o, "reviewOrder", i32, 0),
    newMix: def(o, "newMix", i32, 0),
    interdayLearningMix: def(o, "interdayLearningMix", i32, 0),
    leechAction: l.leechAction,
    leechThreshold: l.leechFails,
    disableAutoplay: !autoplay,
    capAnswerTimeToSecs: Math.max(0, maxTaken),
    showTimer: timer !== 0,
    stopTimerOnAnswer: def(o, "stopTimerOnAnswer", boolean, false),
    secondsToShowQuestion: def(o, "secondsToShowQuestion", f32, 0),
    secondsToShowAnswer: def(o, "secondsToShowAnswer", f32, 0),
    questionAction: def(o, "questionAction", oneOf(0, 1), 0),
    answerAction: def(o, "answerAction", oneOf(0, 1, 2, 3, 4), 0),
    waitForAudio: def(o, "waitForAudio", boolean, true),
    skipQuestionWhenReplayingAnswer: !def(o, "replayq", boolean, false),
    buryNew: n.bury,
    buryReviews: r.bury,
    buryInterdayLearning: def(o, "buryInterdayLearning", boolean, false),
    fsrsParams4: def(o, "fsrsWeights", array(f32), []),
    fsrsParams5: def(o, "fsrsParams5", array(f32), []),
    fsrsParams6: def(o, "fsrsParams6", array(f32), []),
    desiredRetention: def(o, "desiredRetention", f32, 0),
    ignoreRevlogsBeforeDate: def(o, "ignoreRevlogsBeforeDate", string, ""),
    easyDaysPercentages: def(o, "easyDaysPercentages", array(f32), []),
    historicalRetention: def(o, "sm2Retention", f32, 0),
    paramSearch: def(o, "weightSearch", string, ""),
    other: otherToBytes(other),
  };
  return { id, name, mtime, usn, inner };
}

/** ensure_deck_config_values_valid(), applied when upstream reads deck config rows. */
export function fixDeckConfig(c: P.Decoded) {
  const u = (key: string, fallback: number, min: number, max: number) => {
    const v = c[key] as number;
    if (v < min || v > max) c[key] = fallback;
  };
  const f = (key: string, fallback: number, min: number, max: number) => {
    const v = c[key] as number;
    if (Number.isNaN(v) || v < Math.fround(min) || v > Math.fround(max))
      c[key] = Math.fround(fallback);
  };
  u("newPerDay", 20, 0, 9999);
  u("reviewsPerDay", 200, 0, 9999);
  u("newPerDayMinimum", 0, 0, 9999);
  f("initialEase", 2.5, 1.31, 5.0);
  f("easyMultiplier", 1.3, 1.0, 5.0);
  f("hardMultiplier", 1.2, 0.5, 1.3);
  f("lapseMultiplier", 0, 0, 1);
  f("intervalMultiplier", 1, 0.5, 2);
  u("maximumReviewInterval", 36_500, 1, 36_500);
  u("minimumLapseInterval", 1, 1, 36_500);
  u("graduatingIntervalGood", 1, 1, 36_500);
  u("graduatingIntervalEasy", 4, 1, 36_500);
  u("leechThreshold", 8, 1, 9999);
  u("capAnswerTimeToSecs", 60, 1, 9999);
  f("desiredRetention", 0.9, 0.7, 0.99);
  f("historicalRetention", 0.9, 0.7, 0.97);
}

/** From<DeckConfig> for DeckConfSchema11. */
function deckConfigToWire(row: SqlValue[]): JsonObject {
  const [id, name, mtime, usn, config] = row;
  const i = P.decode(P.DeckConfigInner, blob(config));
  fixDeckConfig(i);
  const raw = i.other as Uint8Array;
  let top: JsonObject = {};
  let nested: Record<"new" | "rev" | "lapse", JsonObject> = { new: {}, rev: {}, lapse: {} };
  if (raw.length) {
    const parsed = parseJson(decoder.decode(raw), "deck config other");
    if (!isObject(parsed)) throw new Error("Stored deck config extra JSON is not an object");
    top = { ...parsed };
    const split = (key: "new" | "rev" | "lapse", reserved: ReadonlySet<string>) => {
      if (!(key in top)) return;
      const value = top[key];
      delete top[key];
      nested[key] = isObject(value) ? otherKeys(value, reserved) : {};
    };
    split("new", newKeys);
    split("rev", revKeys);
    split("lapse", lapseKeys);
    top = otherKeys(top, deckConfigReserved);
  }
  const action = i.answerAction as number;
  return withOther(top, {
    id,
    mod: mtime,
    name,
    usn,
    maxTaken: wrapI32(i.capAnswerTimeToSecs as number),
    autoplay: !i.disableAutoplay,
    timer: i.showTimer ? 1 : 0,
    replayq: !i.skipQuestionWhenReplayingAnswer,
    new: withOther(nested.new, {
      bury: i.buryNew,
      delays: f32sJson(i.learnSteps),
      initialFactor: saturate(Math.fround((i.initialEase as number) * 1000), 0xffff),
      ints: [
        wrapU16(i.graduatingIntervalGood as number),
        wrapU16(i.graduatingIntervalEasy as number),
        0,
      ],
      order: i.newCardInsertOrder === 1 ? 0 : 1,
      perDay: i.newPerDay,
    }),
    rev: withOther(nested.rev, {
      bury: i.buryReviews,
      ease4: f32Json(i.easyMultiplier as number),
      ivlFct: f32Json(i.intervalMultiplier as number),
      maxIvl: i.maximumReviewInterval,
      perDay: i.reviewsPerDay,
      hardFactor: f32Json(i.hardMultiplier as number),
    }),
    lapse: withOther(nested.lapse, {
      delays: f32sJson(i.relearnSteps),
      leechAction: i.leechAction === 1 ? 1 : 0,
      leechFails: i.leechThreshold,
      minInt: i.minimumLapseInterval,
      mult: f32Json(i.lapseMultiplier as number),
    }),
    dyn: false,
    newMix: i.newMix,
    newPerDayMinimum: i.newPerDayMinimum,
    interdayLearningMix: i.interdayLearningMix,
    reviewOrder: i.reviewOrder,
    newSortOrder: i.newCardSortOrder,
    newGatherPriority: i.newCardGatherPriority,
    buryInterdayLearning: i.buryInterdayLearning,
    fsrsWeights: f32sJson(i.fsrsParams4),
    fsrsParams5: f32sJson(i.fsrsParams5),
    fsrsParams6: f32sJson(i.fsrsParams6),
    desiredRetention: f32Json(i.desiredRetention as number),
    ignoreRevlogsBeforeDate: i.ignoreRevlogsBeforeDate,
    easyDaysPercentages: f32sJson(i.easyDaysPercentages),
    stopTimerOnAnswer: i.stopTimerOnAnswer,
    secondsToShowQuestion: f32Json(i.secondsToShowQuestion as number),
    secondsToShowAnswer: f32Json(i.secondsToShowAnswer as number),
    questionAction: i.questionAction === 1 ? 1 : 0,
    answerAction: action >= 1 && action <= 4 ? action : 0,
    waitForAudio: i.waitForAudio,
    sm2Retention: f32Json(i.historicalRetention as number),
    weightSearch: i.paramSearch,
  });
}

// Notetypes ------------------------------------------------------------------------------

const notetypeKeys = new Set([
  "id",
  "name",
  "type",
  "mod",
  "usn",
  "sortf",
  "did",
  "tmpls",
  "flds",
  "css",
  "latexPre",
  "latexPost",
  "latexsvg",
  "req",
  "originalStockKind",
  "originalId",
]);
const fieldKeys = new Set([
  "name",
  "ord",
  "sticky",
  "rtl",
  "font",
  "size",
  "description",
  "plainText",
  "collapsed",
  "excludeFromSearch",
  "id",
  "tag",
  "preventDeletion",
]);
const templateKeys = new Set([
  "name",
  "ord",
  "qfmt",
  "afmt",
  "bqfmt",
  "bafmt",
  "did",
  "bfont",
  "bsize",
  "id",
]);
const requirementKinds = ["none", "any", "all"] as const;

interface StoredNotetype {
  id: number;
  name: string;
  mtime: number;
  usn: number;
  config: P.Decoded;
  fields: { name: string; config: P.Decoded }[];
  templates: { name: string; config: P.Decoded }[];
}

const requirement: Read<P.Decoded> = (v) => {
  const [cardOrd, kind, fieldOrds] = Array.isArray(v)
    ? v.length === 3
      ? v
      : fail("expected [ord, kind, fields]")
    : (() => {
        const o = object(v);
        return [
          req(o, "card_ord", (x) => x),
          req(o, "kind", (x) => x),
          req(o, "field_ords", (x) => x),
        ];
      })();
  const k = requirementKinds.indexOf(string(kind) as (typeof requirementKinds)[number]);
  if (k < 0) fail("unknown requirement kind");
  return { cardOrd: u16(cardOrd), kind: k, fieldOrds: array(u16)(fieldOrds) };
};
const deckId = nullable(i64);

const fieldFromWire: Read<{ name: string; config: P.Decoded }> = (v) => {
  const o = object(v);
  const name = req(o, "name", string);
  opt(o, "ord", u16);
  return {
    name,
    config: {
      sticky: req(o, "sticky", boolFromAnything),
      rtl: req(o, "rtl", boolFromAnything),
      fontName: req(o, "font", string),
      fontSize: req(o, "size", u16),
      description: lenientDef(o, "description", string, ""),
      plainText: lenientDef(o, "plainText", boolean, false),
      collapsed: lenientDef(o, "collapsed", boolean, false),
      excludeFromSearch: lenientDef(o, "excludeFromSearch", boolean, false),
      id: lenientDef(o, "id", nullable(i64), undefined),
      tag: lenientDef(o, "tag", nullable(u32), undefined),
      preventDeletion: lenientDef(o, "preventDeletion", boolean, false),
      other: otherToBytes(otherKeys(o, fieldKeys)),
    },
  };
};
const templateFromWire: Read<{ name: string; config: P.Decoded }> = (v) => {
  const o = object(v);
  const name = req(o, "name", string);
  opt(o, "ord", u16);
  return {
    name,
    config: {
      qFormat: req(o, "qfmt", string),
      aFormat: def(o, "afmt", string, ""),
      qFormatBrowser: def(o, "bqfmt", string, ""),
      aFormatBrowser: def(o, "bafmt", string, ""),
      targetDeckId: lenientDef(o, "did", deckId, undefined) ?? 0,
      browserFontName: lenientDef(o, "bfont", string, ""),
      browserFontSize: lenientDef(o, "bsize", u8, 0),
      id: lenientDef(o, "id", nullable(i64), undefined),
      other: otherToBytes(otherKeys(o, templateKeys)),
    },
  };
};

/** NotetypeSchema11 deserialisation plus From<NotetypeSchema11> for Notetype. */
function notetypeFromWire(value: Json): StoredNotetype {
  const o = object(value);
  const id = req(o, "id", idFromString);
  const name = req(o, "name", string);
  const kind = req(o, "type", oneOf(0, 1));
  const mtime = req(o, "mod", safeInt);
  const usn = req(o, "usn", i32);
  const sortf = req(o, "sortf", u16);
  const did = lenient(o, "did", deckId, undefined);
  const templates = req(o, "tmpls", array(templateFromWire));
  const fields = req(o, "flds", array(fieldFromWire));
  return {
    id,
    name,
    mtime,
    usn,
    config: {
      kind,
      sortFieldIdx: sortf,
      css: lenient(o, "css", string, ""),
      targetDeckIdUnused: did ?? 0,
      latexPre: def(o, "latexPre", string, ""),
      latexPost: def(o, "latexPost", string, ""),
      latexSvg: lenientDef(o, "latexsvg", boolean, false),
      reqs: lenientDef(o, "req", array(requirement), []),
      originalStockKind: def(o, "originalStockKind", i32, 0),
      originalId: def(o, "originalId", nullable(i64), undefined),
      other: otherToBytes(otherKeys(o, notetypeKeys)),
    },
    fields,
    templates,
  };
}

/** From<Notetype> for NotetypeSchema11. */
function notetypeToWire(db: Database, row: SqlValue[]): JsonObject {
  const [id, name, mtime, usn, config] = row;
  const c = P.decode(P.NotetypeConfig, blob(config));
  const flds = db
    .rows("select ord, name, config from fields where ntid = ? order by ord", [id!])
    .map(([ord, fieldName, fieldConfig]) => {
      const f = P.decode(P.FieldConfig, blob(fieldConfig));
      return withOther(parseOther(f.other, fieldKeys), {
        name: fieldName,
        ord: wrapU16(ord as number),
        sticky: f.sticky,
        rtl: f.rtl,
        font: f.fontName,
        size: wrapU16(f.fontSize as number),
        description: f.description,
        plainText: f.plainText,
        collapsed: f.collapsed,
        excludeFromSearch: f.excludeFromSearch,
        id: f.id ?? null,
        tag: f.tag ?? null,
        preventDeletion: f.preventDeletion,
      });
    });
  const tmpls = db
    .rows("select ord, name, config from templates where ntid = ? order by ord", [id!])
    .map(([ord, templateName, templateConfig]) => {
      const t = P.decode(P.TemplateConfig, blob(templateConfig));
      const target = t.targetDeckId as number;
      return withOther(parseOther(t.other, templateKeys), {
        name: templateName,
        ord: wrapU16(ord as number),
        qfmt: t.qFormat,
        afmt: t.aFormat,
        bqfmt: t.qFormatBrowser,
        bafmt: t.aFormatBrowser,
        did: target > 0 ? target : null,
        bfont: t.browserFontName,
        bsize: wrapU8(t.browserFontSize as number),
        id: t.id ?? null,
      });
    });
  const target = c.targetDeckIdUnused as number;
  return withOther(parseOther(c.other, notetypeKeys), {
    id,
    name,
    type: c.kind === 1 ? 1 : 0,
    mod: mtime,
    usn,
    sortf: wrapU16(c.sortFieldIdx as number),
    did: target === 0 ? null : target,
    tmpls,
    flds,
    css: c.css,
    latexPre: c.latexPre,
    latexPost: c.latexPost,
    latexsvg: c.latexSvg,
    req: (c.reqs as P.Decoded[]).map((r) => [
      wrapU16(r.cardOrd as number),
      requirementKinds[r.kind as number] ?? "none",
      (r.fieldOrds as number[]).map(wrapU16),
    ]),
    ...(c.originalStockKind ? { originalStockKind: c.originalStockKind } : {}),
    ...(c.originalId !== undefined ? { originalId: c.originalId } : {}),
  });
}

// Merging client changes ---------------------------------------------------------------

function mergeNotetypes(db: Database, notetypes: readonly StoredNotetype[], latestUsn: number) {
  for (const nt of notetypes) {
    const existing = first(db, "select mtime_secs from notetypes where id = ?", [nt.id]);
    if (existing) {
      if ((existing[0] as number) > nt.mtime) continue;
      const [fieldCount] = first(db, "select count() from fields where ntid = ?", [nt.id])!;
      const [templateCount] = first(db, "select count() from templates where ntid = ?", [nt.id])!;
      if (fieldCount !== nt.fields.length || templateCount !== nt.templates.length)
        throw reject(400, "notetype schema changed; a full sync is required");
    }
    for (;;) {
      const clash = first(db, "select id from notetypes where name = ?", [nt.name]);
      if (!clash || clash[0] === nt.id) break;
      nt.name += "+";
      nt.mtime = nowSecs();
      nt.usn = latestUsn;
    }
    db.run(
      "insert or replace into notetypes (id, name, mtime_secs, usn, config) values (?, ?, ?, ?, ?)",
      [nt.id, nt.name, nt.mtime, nt.usn, P.encode(P.NotetypeConfig, nt.config)],
    );
    db.run("delete from fields where ntid = ?", [nt.id]);
    nt.fields.forEach((field, ord) =>
      db.run("insert into fields (ntid, ord, name, config) values (?, ?, ?, ?)", [
        nt.id,
        ord,
        field.name,
        P.encode(P.FieldConfig, field.config),
      ]),
    );
    db.run("delete from templates where ntid = ?", [nt.id]);
    nt.templates.forEach((template, ord) =>
      db.run(
        "insert into templates (ntid, ord, name, mtime_secs, usn, config) values (?, ?, ?, 0, 0, ?)",
        [nt.id, ord, template.name, P.encode(P.TemplateConfig, template.config)],
      ),
    );
  }
}

function mergeDecks(db: Database, decks: readonly StoredDeck[], latestUsn: number) {
  for (const deck of decks) {
    const existing = first(db, "select mtime_secs from decks where id = ?", [deck.id]);
    if (existing && (existing[0] as number) > deck.mtime) continue;
    if (deck.id === 0) throw new Error("deck with id 0");
    for (;;) {
      const clash = first(db, "select id from decks where name = ?", [deck.name]);
      if (!clash || clash[0] === deck.id) break;
      deck.name += "+";
      deck.mtime = nowSecs();
      deck.usn = latestUsn;
    }
    db.run(
      "insert or replace into decks (id, name, mtime_secs, usn, common, kind) values (?, ?, ?, ?, ?, ?)",
      [
        deck.id,
        deck.name,
        deck.mtime,
        deck.usn,
        P.encode(P.DeckCommon, deck.common),
        P.encode(P.DeckKind, deck.kind),
      ],
    );
  }
}

function mergeDeckConfig(db: Database, configs: readonly StoredDeckConfig[]) {
  for (const conf of configs) {
    const existing = first(db, "select mtime_secs from deck_config where id = ?", [conf.id]);
    if (existing && (existing[0] as number) > conf.mtime) continue;
    if (conf.id === 0) throw new Error("deck config with id 0");
    db.run(
      "insert or replace into deck_config (id, name, mtime_secs, usn, config) values (?, ?, ?, ?, ?)",
      [conf.id, conf.name, conf.mtime, conf.usn, P.encode(P.DeckConfigInner, conf.inner)],
    );
  }
}

/** Collection::register_tag(): only new tags are added; existing ones keep their USN. */
export function registerTag(db: Database, raw: string, usn: number) {
  const tag = normalizeTagName(raw);
  const existing = first(db, "select tag from tags where tag = ?", [tag]);
  if (existing) return String(existing[0]);
  let name = tag;
  for (let parent = tag; parent.includes("::");) {
    parent = parent.slice(0, parent.lastIndexOf("::"));
    const found = first(db, "select tag from tags where tag = ?", [parent]);
    if (found) {
      const preferred = String(found[0]);
      const depth = preferred.split("::").length;
      name = `${preferred}::${tag.split("::").slice(depth).join("::")}`;
      break;
    }
  }
  db.run("insert into tags (tag, usn, collapsed) values (?, ?, 1)", [name, usn]);
  return name;
}

function setAllConfig(db: Database, config: Readonly<Record<string, Json>>, usn: number) {
  const mtime = nowSecs();
  db.run("delete from config");
  for (const [key, value] of Object.entries(config))
    db.run("insert or replace into config (key, usn, mtime_secs, val) values (?, ?, ?, ?)", [
      key,
      usn,
      mtime,
      encoder.encode(stringifySyncJson(value)),
    ]);
}

// Gathering server changes -----------------------------------------------------------------

function localChanges(db: Database, minUsn: number, includeConfig: boolean) {
  const clause = pending(minUsn);
  const changes: JsonObject = {
    models: db
      .rows(`select id, name, mtime_secs, usn, config from notetypes where ${clause}`, [minUsn])
      .map((row) => notetypeToWire(db, row)),
    decks: [
      db
        .rows(`select id, name, mtime_secs, usn, common, kind from decks where ${clause}`, [minUsn])
        .map(deckToWire),
      db
        .rows(`select id, name, mtime_secs, usn, config from deck_config where ${clause}`, [minUsn])
        .map(deckConfigToWire),
    ],
    tags: db.rows(`select tag from tags where ${clause}`, [minUsn]).map(([tag]) => tag),
  };
  if (includeConfig) {
    changes.conf = Object.fromEntries(
      db
        .rows("select key, val from config")
        .map(([key, val]) => [key, parseJson(decoder.decode(blob(val)), `config ${String(key)}`)]),
    );
    db.run("update config set usn = 0 where usn != 0");
    changes.crt = first(db, "select crt from col")?.[0];
  }
  return changes;
}

const decodeChanges = Schema.decodeUnknownSync(UnchunkedChanges);

/**
 * server_apply_changes(): gather the server's pending notetypes, decks, deck config and
 * tags (plus config and creation time when the server is newer), then merge the client's.
 * Runs synchronously on the session's staged database; any thrown error must discard it.
 */
export function exchangeChanges(
  db: Database,
  clientChanges: unknown,
  minUsn: number,
  serverUsn: number,
  clientNewer: boolean,
): unknown {
  let incoming: {
    notetypes: StoredNotetype[];
    decks: StoredDeck[];
    configs: StoredDeckConfig[];
    tags: readonly string[];
    conf?: Readonly<Record<string, Json>>;
    crt?: number;
  };
  try {
    const changes = decodeChanges(clientChanges);
    assertLossless(changes, "changes");
    const each = <T>(label: string, items: readonly Json[], read: Read<T>) =>
      items.map((item, i) => within(`${label}[${i}]`, () => read(item)));
    incoming = {
      notetypes: each("models", changes.models, notetypeFromWire),
      decks: each("decks", changes.decks[0], deckFromWire),
      configs: each("dconf", changes.decks[1], deckConfigFromWire),
      tags: changes.tags,
      ...(changes.conf ? { conf: changes.conf } : {}),
      ...(changes.crt !== undefined ? { crt: changes.crt } : {}),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw reject(400, `Invalid applyChanges payload: ${detail}`);
  }

  const reply = localChanges(db, minUsn, !clientNewer);
  try {
    mergeNotetypes(db, incoming.notetypes, serverUsn);
    mergeDecks(db, incoming.decks, serverUsn);
    mergeDeckConfig(db, incoming.configs);
    for (const tag of incoming.tags) registerTag(db, tag, serverUsn);
  } catch (error) {
    if (error instanceof Invalid)
      throw reject(400, `Invalid applyChanges payload: ${error.message}`);
    throw error;
  }
  if (incoming.crt !== undefined) db.run("update col set crt = ?", [incoming.crt]);
  if (incoming.conf) setAllConfig(db, incoming.conf, serverUsn);
  return reply;
}
