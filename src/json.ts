// Anki field and template IDs are signed 64-bit integers on the JSON wire.
export const parseSyncJson = (text: string): unknown =>
  JSON.parse(text, (_key: string, value: unknown, context: { source?: string }) =>
    typeof value === "number" &&
    !Number.isSafeInteger(value) &&
    context.source !== undefined &&
    /^-?\d+$/.test(context.source)
      ? BigInt(context.source)
      : value,
  );

export const stringifySyncJson = (value: unknown) =>
  JSON.stringify(value, (_key, item: unknown) =>
    typeof item === "bigint" ? JSON.rawJSON(item.toString()) : item,
  );
