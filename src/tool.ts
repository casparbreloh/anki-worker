import type { Schema } from "effect";
import type { Database } from "./snapshot.ts";

export interface CollectionTool<S extends Schema.Top> {
  readonly description: string;
  readonly parameters: S;
  readonly write: boolean;
  readonly run: (db: Database, input: S["Type"]) => Schema.Json;
}

export const defineTool = <S extends Schema.Top>(tool: CollectionTool<S>) => tool;

export interface MediaTool<S extends Schema.Top> {
  readonly description: string;
  readonly parameters: S;
  readonly write: true;
  readonly runMedia: (
    storage: DurableObjectStorage,
    bucket: R2Bucket,
    input: S["Type"],
  ) => Promise<Schema.Json>;
}

export type AnkiTool<S extends Schema.Top> = CollectionTool<S> | MediaTool<S>;

export type ExecuteTool = <S extends Schema.Top>(
  tool: AnkiTool<S>,
  input: S["Type"],
) => Promise<Schema.Json>;
