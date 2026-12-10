// Just enough proto3 to read and write the config blobs Anki keeps in schema 18 tables.
// Message layouts mirror proto/anki/{decks,deck_config,notetypes}.proto from Anki 26.11.
// The wire format itself is @bufbuild/protobuf's BinaryReader/BinaryWriter; this file
// only maps those descriptors onto them. Fields are written in ascending field number
// order like prost-derive; unknown fields are skipped on decode, as prost does.
import { BinaryReader, BinaryWriter, WireType } from "@bufbuild/protobuf/wire";

type Scalar = "bool" | "uint32" | "int32" | "int64" | "sint32" | "float" | "string" | "bytes";
interface Field {
  readonly name: string;
  readonly no: number;
  readonly type: Scalar | Message;
  readonly repeated?: boolean;
  /** Explicit presence (`optional` scalars and message fields): absent is `undefined`. */
  readonly optional?: boolean;
}
export interface Message {
  readonly fields: readonly Field[];
}

const message = (...fields: Field[]): Message => ({ fields });
const f = (no: number, name: string, type: Field["type"], extra: Partial<Field> = {}): Field => ({
  no,
  name,
  type,
  ...extra,
});
const repeated = { repeated: true } as const;
const optional = { optional: true } as const;

export const DeckCommon = message(
  f(1, "studyCollapsed", "bool"),
  f(2, "browserCollapsed", "bool"),
  f(3, "lastDayStudied", "uint32"),
  f(4, "newStudied", "int32"),
  f(5, "reviewStudied", "int32"),
  f(7, "millisecondsStudied", "int32"),
  f(6, "learningStudied", "int32"),
  f(255, "other", "bytes"),
);
const DayLimit = message(f(1, "limit", "uint32"), f(2, "today", "uint32"));
const NormalDeck = message(
  f(1, "configId", "int64"),
  f(2, "extendNew", "uint32"),
  f(3, "extendReview", "uint32"),
  f(4, "description", "string"),
  f(5, "markdownDescription", "bool"),
  f(6, "reviewLimit", "uint32", optional),
  f(7, "newLimit", "uint32", optional),
  f(8, "reviewLimitToday", DayLimit, optional),
  f(9, "newLimitToday", DayLimit, optional),
  f(10, "desiredRetention", "float", optional),
);
const SearchTerm = message(
  f(1, "search", "string"),
  f(2, "limit", "uint32"),
  f(3, "order", "int32"),
);
const FilteredDeck = message(
  f(1, "reschedule", "bool"),
  f(2, "searchTerms", SearchTerm, repeated),
  f(3, "delays", "float", repeated),
  f(4, "previewDelay", "uint32"),
  f(7, "previewAgainSecs", "uint32"),
  f(5, "previewHardSecs", "uint32"),
  f(6, "previewGoodSecs", "uint32"),
);
/** Deck.KindContainer: a oneof, so exactly one of these is set. */
export const DeckKind = message(
  f(1, "normal", NormalDeck, optional),
  f(2, "filtered", FilteredDeck, optional),
);

export const DeckConfigInner = message(
  f(1, "learnSteps", "float", repeated),
  f(2, "relearnSteps", "float", repeated),
  f(3, "fsrsParams4", "float", repeated),
  f(5, "fsrsParams5", "float", repeated),
  f(6, "fsrsParams6", "float", repeated),
  f(9, "newPerDay", "uint32"),
  f(10, "reviewsPerDay", "uint32"),
  f(35, "newPerDayMinimum", "uint32"),
  f(11, "initialEase", "float"),
  f(12, "easyMultiplier", "float"),
  f(13, "hardMultiplier", "float"),
  f(14, "lapseMultiplier", "float"),
  f(15, "intervalMultiplier", "float"),
  f(16, "maximumReviewInterval", "uint32"),
  f(17, "minimumLapseInterval", "uint32"),
  f(18, "graduatingIntervalGood", "uint32"),
  f(19, "graduatingIntervalEasy", "uint32"),
  f(20, "newCardInsertOrder", "int32"),
  f(34, "newCardGatherPriority", "int32"),
  f(32, "newCardSortOrder", "int32"),
  f(30, "newMix", "int32"),
  f(33, "reviewOrder", "int32"),
  f(31, "interdayLearningMix", "int32"),
  f(21, "leechAction", "int32"),
  f(22, "leechThreshold", "uint32"),
  f(23, "disableAutoplay", "bool"),
  f(24, "capAnswerTimeToSecs", "uint32"),
  f(25, "showTimer", "bool"),
  f(38, "stopTimerOnAnswer", "bool"),
  f(41, "secondsToShowQuestion", "float"),
  f(42, "secondsToShowAnswer", "float"),
  f(36, "questionAction", "int32"),
  f(43, "answerAction", "int32"),
  f(44, "waitForAudio", "bool"),
  f(26, "skipQuestionWhenReplayingAnswer", "bool"),
  f(27, "buryNew", "bool"),
  f(28, "buryReviews", "bool"),
  f(29, "buryInterdayLearning", "bool"),
  f(37, "desiredRetention", "float"),
  f(46, "ignoreRevlogsBeforeDate", "string"),
  f(4, "easyDaysPercentages", "float", repeated),
  f(40, "historicalRetention", "float"),
  f(45, "paramSearch", "string"),
  f(255, "other", "bytes"),
);

const CardRequirement = message(
  f(1, "cardOrd", "uint32"),
  f(2, "kind", "int32"),
  f(3, "fieldOrds", "uint32", repeated),
);
export const NotetypeConfig = message(
  f(1, "kind", "int32"),
  f(2, "sortFieldIdx", "uint32"),
  f(3, "css", "string"),
  f(4, "targetDeckIdUnused", "int64"),
  f(5, "latexPre", "string"),
  f(6, "latexPost", "string"),
  f(7, "latexSvg", "bool"),
  f(8, "reqs", CardRequirement, repeated),
  f(9, "originalStockKind", "int32"),
  f(10, "originalId", "int64", optional),
  f(255, "other", "bytes"),
);
export const FieldConfig = message(
  f(1, "sticky", "bool"),
  f(2, "rtl", "bool"),
  f(3, "fontName", "string"),
  f(4, "fontSize", "uint32"),
  f(5, "description", "string"),
  f(6, "plainText", "bool"),
  f(7, "collapsed", "bool"),
  f(8, "excludeFromSearch", "bool"),
  f(9, "id", "int64", optional),
  f(10, "tag", "uint32", optional),
  f(11, "preventDeletion", "bool"),
  f(255, "other", "bytes"),
);
export const TemplateConfig = message(
  f(1, "qFormat", "string"),
  f(2, "aFormat", "string"),
  f(3, "qFormatBrowser", "string"),
  f(4, "aFormatBrowser", "string"),
  f(5, "targetDeckId", "int64"),
  f(6, "browserFontName", "string"),
  f(7, "browserFontSize", "uint32"),
  f(8, "id", "int64", optional),
  f(255, "other", "bytes"),
);

// Decoding ----------------------------------------------------------------------

export type Decoded = Record<string, unknown>;

const defaultOf = (field: Field): unknown => {
  if (field.repeated) return [];
  if (field.optional || typeof field.type !== "string") return undefined;
  switch (field.type) {
    case "bool":
      return false;
    case "string":
      return "";
    case "bytes":
      return new Uint8Array();
    default:
      return 0;
  }
};

/** int64 values beyond 2^53 (eg random field ids) stay BigInt so nothing is rounded. */
const int64 = (n: bigint) =>
  n > BigInt(Number.MAX_SAFE_INTEGER) || n < BigInt(Number.MIN_SAFE_INTEGER) ? n : Number(n);

const wireTypeOf = (type: Field["type"]) =>
  typeof type !== "string" || type === "string" || type === "bytes"
    ? WireType.LengthDelimited
    : type === "float"
      ? WireType.Bit32
      : WireType.Varint;

function readScalar(reader: BinaryReader, type: Scalar): unknown {
  switch (type) {
    case "bool":
      return reader.bool();
    case "uint32":
      return reader.uint32();
    case "int32":
      return reader.int32();
    case "sint32":
      return reader.sint32();
    case "int64":
      return int64(BigInt(reader.int64()));
    case "float":
      return reader.float();
    case "string":
      // prost rejects invalid UTF-8 rather than substituting U+FFFD.
      return reader.string(true);
    case "bytes":
      return reader.bytes().slice();
  }
}

export function decode(spec: Message, bytes: Uint8Array): Decoded {
  const out: Decoded = {};
  for (const field of spec.fields) out[field.name] = defaultOf(field);
  const byNumber = new Map(spec.fields.map((field) => [field.no, field]));
  const reader = new BinaryReader(bytes);
  while (reader.pos < reader.len) {
    const [no, wire] = reader.tag();
    const field = byNumber.get(no);
    if (!field) {
      reader.skip(wire, no);
      continue;
    }
    const { type } = field;
    const values: unknown[] = [];
    if (wire === wireTypeOf(type)) {
      values.push(
        typeof type === "string" ? readScalar(reader, type) : decode(type, reader.bytes()),
      );
    } else if (wire === WireType.LengthDelimited && typeof type === "string") {
      // Packed numeric scalars; repeated fields accept packed and unpacked input alike.
      const packed = new BinaryReader(reader.bytes());
      while (packed.pos < packed.len) values.push(readScalar(packed, type));
    } else {
      throw new Error(`Protobuf field ${field.name} has wrong wire type`);
    }
    if (field.repeated) (out[field.name] as unknown[]).push(...values);
    else out[field.name] = values[values.length - 1];
  }
  return out;
}

// Encoding ----------------------------------------------------------------------

const isDefault = (type: Scalar, value: unknown) =>
  type === "bytes"
    ? (value as Uint8Array).length === 0
    : value === defaultOf({ name: "", no: 0, type });

function writeScalar(writer: BinaryWriter, type: Scalar, value: unknown) {
  switch (type) {
    case "bool":
      return writer.bool(Boolean(value));
    // 32-bit integers wrap like `as u32` / `as i32`, rather than throwing.
    case "uint32":
      return writer.uint32((value as number) >>> 0);
    case "int32":
      return writer.int32((value as number) | 0);
    case "sint32":
      return writer.sint32((value as number) | 0);
    case "int64":
      return writer.int64(value as number | bigint);
    case "float":
      // Out-of-range values round to infinity like `as f32`, rather than throwing.
      return writer.float(Math.fround(value as number));
    case "string":
      return writer.string(value as string);
    case "bytes":
      return writer.bytes(value as Uint8Array);
  }
}

const byTag = (a: Field, b: Field) => a.no - b.no;

function writeMessage(writer: BinaryWriter, spec: Message, value: Decoded) {
  for (const field of spec.fields.toSorted(byTag)) {
    const v = value[field.name];
    const { type } = field;
    const wire = wireTypeOf(type);
    if (field.repeated) {
      const items = (v ?? []) as unknown[];
      if (!items.length) continue;
      if (wire !== WireType.LengthDelimited) {
        // proto3 packs repeated numeric scalars.
        writer.tag(field.no, WireType.LengthDelimited).fork();
        for (const item of items) writeScalar(writer, type as Scalar, item);
        writer.join();
      } else {
        for (const item of items) writeField(writer, field, item);
      }
    } else if (v !== undefined) {
      if (typeof type === "string" && !field.optional && isDefault(type, v)) continue;
      writeField(writer, field, v);
    }
  }
}

function writeField(writer: BinaryWriter, field: Field, value: unknown) {
  const { type } = field;
  writer.tag(field.no, wireTypeOf(type));
  if (typeof type === "string") writeScalar(writer, type, value);
  else {
    writer.fork();
    writeMessage(writer, type, value as Decoded);
    writer.join();
  }
}

export function encode(spec: Message, value: Decoded): Uint8Array {
  const writer = new BinaryWriter();
  writeMessage(writer, spec, value);
  return writer.finish();
}
