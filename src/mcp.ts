// The MCP APIs are still marked unstable in the pinned Effect release.
/* oxlint-disable effecttsgo/unstable-api-usage */
import { Context, Effect, Layer, Schema, SchemaAST } from "effect";
import { McpProtocol, type McpSchema, McpServer, Tool, Toolkit } from "effect/ai";
import { HttpRouter } from "effect/http";
import { updateCards } from "./cards.ts";
import { catalogTools } from "./catalog.ts";
import { storeMediaFile } from "./media.ts";
import { notesTools } from "./notes.ts";
import type { AnkiTool, ExecuteTool } from "./tool.ts";

class Executor extends Context.Service<Executor, ExecuteTool>()("anki-worker/mcp/Executor") {}

class ToolError extends Schema.TaggedError<ToolError, { readonly brand: unique symbol }>()(
  "ToolError",
  {
    message: Schema.String,
  },
) {}

type Parameters = Schema.Codec<unknown, unknown>;

type EffectTool = Tool.Tool<
  string,
  {
    readonly parameters: Parameters;
    readonly success: typeof Schema.Unknown;
    readonly failure: typeof ToolError;
    readonly failureMode: "error";
  },
  Executor
>;

// Widened once: Effect decodes arguments with each tool's own `parameters`.
const ankiTools = Object.entries({
  ...notesTools,
  ...catalogTools,
  update_cards: updateCards,
  store_media: storeMediaFile,
}) as unknown as ReadonlyArray<readonly [string, AnkiTool<Parameters>]>;

// MCP needs an object root, which `Schema.Struct({})` does not encode to.
const inputSchema = ({ ast }: Parameters): Parameters | undefined =>
  SchemaAST.isObjects(ast) && ast.propertySignatures.length + ast.indexSignatures.length === 0
    ? Tool.EmptyParams
    : undefined;

const tools: Record<string, EffectTool> = {};
const handlers: Record<string, Toolkit.HandlersFrom<Record<string, EffectTool>>[string]> = {};
const content: Record<string, (result: unknown) => McpSchema.CallToolResult["content"]> = {};
for (const [name, tool] of ankiTools) {
  tools[name] = Tool.make(name, {
    description: tool.description,
    parameters: inputSchema(tool.parameters) ?? tool.parameters,
    success: Schema.Unknown,
    failure: ToolError,
    dependencies: [Executor],
  })
    .annotate(Tool.Readonly, !tool.write)
    .annotate(Tool.OpenWorld, false);
  handlers[name] = Effect.fnUntraced(function* (input: unknown) {
    const execute = yield* Executor;
    return yield* Effect.tryPromise({
      try: () => execute(tool, input),
      catch: (cause) =>
        new ToolError({ message: cause instanceof Error ? cause.message : String(cause) }),
    });
  });
  // JSON text without `outputSchema` suits every revision and result shape.
  content[name] = (result) => [{ type: "text", text: JSON.stringify(result) }];
}

const toolkit = Toolkit.make(...Object.values(tools)) as unknown as Toolkit.Toolkit<
  Record<string, EffectTool>
>;

const registrations = McpServer.toolkit(toolkit, { content }).pipe(
  Layer.provide(toolkit.toLayer(handlers)),
);

const PATH = "/mcp";
const SESSION = "mcp-session-id";
const VERSION = "mcp-protocol-version";
const VERSION_META = "io.modelcontextprotocol/protocolVersion";

const serverInfo = {
  name: "anki-worker",
  version: "1.0.0",
  instructions: "Read and edit the user's Anki collection.",
};

const sessionVersions: ReadonlyArray<string> = [
  McpProtocol.v2025_11_25.protocolVersion,
  McpProtocol.v2025_06_18.protocolVersion,
  McpProtocol.v2025_03_26.protocolVersion,
];

const sessionless = HttpRouter.toWebHandler(
  McpServer.layerHttpRequestScoped({
    ...serverInfo,
    path: PATH,
    protocols: [McpProtocol.v2026_07_28],
    registrations,
  }),
  { disableLogger: true },
);

// Older clients negotiate via initialize. Their protocol permits a sessionless
// server, but Effect's transport needs a session internally. Create that session
// for one request so no fibers or client capabilities leak across Worker calls.
const makeSessionful = () =>
  HttpRouter.toWebHandler(
    McpServer.layerHttp({
      ...serverInfo,
      path: PATH,
      protocols: [McpProtocol.v2025_11_25, McpProtocol.v2025_06_18, McpProtocol.v2025_03_26],
      allowSubscriptions: false,
      registrations,
    }),
    { disableLogger: true },
  );

const Message = Schema.Struct({
  method: Schema.optional(Schema.String),
  params: Schema.optional(
    Schema.Struct({ _meta: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)) }),
  ),
});
const decodeMessages = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Union([Message, Schema.Array(Message)])),
);

const needsSession = (version: string | null, body: string) => {
  if (version !== null && !sessionVersions.includes(version)) return false;
  const decoded = decodeMessages(body);
  if (decoded._tag === "None") return false;
  const messages = Array.isArray(decoded.value) ? decoded.value : [decoded.value];
  return !messages.some(
    (message) =>
      message.method === "initialize" ||
      (message.params?._meta !== undefined && VERSION_META in message.params._meta),
  );
};

const forward = (request: Request, body: string | null, headers: Headers) =>
  new Request(new URL(PATH, request.url), { method: request.method, headers, body });

const rpc = (request: Request, version: string, message: object, session?: string) =>
  forward(
    request,
    JSON.stringify({ jsonrpc: "2.0", ...message }),
    new Headers({
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      [VERSION]: version,
      ...(session === undefined ? {} : { [SESSION]: session }),
    }),
  );

// Buffer the body so the per-request server can be disposed before returning.
const detach = async (response: Response) => {
  const headers = new Headers(response.headers);
  headers.delete(SESSION);
  const body = response.body === null ? null : await response.arrayBuffer();
  return new Response(body, { status: response.status, statusText: response.statusText, headers });
};

export const handleMcp = async (request: Request, execute: ExecuteTool): Promise<Response> => {
  const context = Context.make(Executor, execute);
  const headers = new Headers(request.headers);
  headers.delete("origin");
  headers.delete(SESSION);
  const version = request.headers.get(VERSION);
  const body = request.method === "POST" ? await request.text() : null;
  if (body === null || version === McpProtocol.v2026_07_28.protocolVersion) {
    return sessionless.handler(forward(request, body, headers), context);
  }

  const { handler, dispose } = makeSessionful();
  try {
    if (needsSession(version, body)) {
      const sessionVersion = version ?? McpProtocol.v2025_03_26.protocolVersion;
      const initialized = await handler(
        rpc(request, sessionVersion, {
          id: 0,
          method: "initialize",
          params: {
            protocolVersion: sessionVersion,
            capabilities: {},
            clientInfo: { name: "anki-worker", version: "1.0.0" },
          },
        }),
        context,
      );
      const session = initialized.headers.get(SESSION);
      if (session === null) return await detach(initialized);
      await initialized.body?.cancel();
      const notified = await handler(
        rpc(request, sessionVersion, { method: "notifications/initialized" }, session),
        context,
      );
      await notified.body?.cancel();
      headers.set(SESSION, session);
      headers.set(VERSION, sessionVersion);
    }
    return await detach(await handler(forward(request, body, headers), context));
  } finally {
    await dispose();
  }
};
