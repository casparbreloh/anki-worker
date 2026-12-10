import {
  AuthorizationError,
  CimdFetchError,
  insufficientScope,
  OAuthAuthorizationServer,
  type OAuthHelpers,
  OAuthResourceServer,
} from "@cloudflare/workers-oauth-provider";
import { Effect, Result } from "effect";
import type { Env } from "../alchemy.run.ts";
import { consentPage } from "./consent.ts";
import { matches, readBytes } from "./protocol.ts";

const scope = "anki";
const scopesSupported = [scope, "offline_access"];

const errorResponse = (message: string, status: number) =>
  new Response(message, { status, headers: { "cache-control": "no-store" } });

async function authorize(request: Request, oauth: OAuthHelpers, secret: string) {
  try {
    if (request.method === "GET") {
      const auth = await oauth.parseAuthRequest(request);
      if (auth.scope.some((item) => !scopesSupported.includes(item)))
        throw new AuthorizationError("invalid_scope", {
          ...auth,
          description: "Unknown Anki scope",
        });
      if (!auth.codeChallenge)
        throw new AuthorizationError("invalid_request", {
          ...auth,
          description: "S256 PKCE required",
        });
      if (!auth.scope.includes(scope)) auth.scope.push(scope);
      const details = await oauth.describeConsent(auth);
      const { handle, headers } = await oauth.beginConsent(auth);
      headers.set("Content-Type", "text/html; charset=utf-8");
      headers.set("Referrer-Policy", "no-referrer");
      return new Response(await consentPage(details, handle), { headers });
    }
    if (request.method !== "POST")
      return new Response(null, { status: 405, headers: { Allow: "GET, POST" } });
    if (request.headers.get("origin") !== new URL(request.url).origin)
      return errorResponse("Submit this form from the Anki authorization page.", 403);
    if (request.headers.get("content-type")?.split(";")[0] !== "application/x-www-form-urlencoded")
      return errorResponse("Expected an authorization form.", 415);

    const body = await Effect.runPromise(Effect.result(readBytes(request, 16384)));
    if (Result.isFailure(body)) return errorResponse(body.failure.message, body.failure.status);
    const form = new URLSearchParams(body.success.toString("utf8"));
    const handle = form.get("handle") ?? "";
    const decision = form.get("decision");
    if (decision === "deny") {
      const { headers } = await oauth.denyConsent(request, handle);
      return new Response(null, { status: 303, headers });
    }
    if (decision !== "approve") return errorResponse("Choose Allow or Deny.", 400);
    if (!matches(form.get("secret") ?? "", secret))
      return errorResponse("Incorrect MCP secret. Go back and try again.", 403);

    const approved = await oauth.approveConsent(request, handle);
    const { redirectTo } = await oauth.completeAuthorization({
      request: approved.request,
      userId: "personal",
      scope: approved.request.scope,
      metadata: {},
      props: {},
    });
    approved.headers.set("Location", redirectTo);
    return new Response(null, { status: 303, headers: approved.headers });
  } catch (error) {
    if (error instanceof AuthorizationError)
      return error.redirectTo
        ? Response.redirect(error.redirectTo, 302)
        : errorResponse(error.description, 400);
    if (error instanceof CimdFetchError) return errorResponse("Could not verify the client.", 400);
    throw error;
  }
}

export function fetchWorker(request: Request, env: Env, ctx: ExecutionContext) {
  const { pathname, origin } = new URL(request.url);
  const collection = () => env.COLLECTION.getByName("personal").fetch(request);
  if (pathname.startsWith("/sync/") || pathname.startsWith("/msync/")) return collection();
  const secret = env.MCP_SECRET;
  if (!secret) return errorResponse("MCP is disabled", 404);

  if (pathname === "/mcp") {
    const caller = request.headers.get("origin");
    if (caller !== null && caller !== origin) return errorResponse("Untrusted origin", 403);
    const bearer = /^Bearer +([^ ]+)$/i.exec(request.headers.get("authorization") ?? "");
    if (bearer && matches(bearer[1]!, secret)) return collection();
  }
  const resource = origin + "/mcp";
  const server = new OAuthAuthorizationServer<Env>({
    issuer: origin,
    resources: [resource],
    scopesSupported,
    clientRegistrationEndpoint: "/register",
    clientIdMetadataDocumentEnabled: true,
  });
  if (pathname === "/authorize") return authorize(request, server.getOAuthApi(env), secret);
  if (pathname === "/mcp" || pathname === "/.well-known/oauth-protected-resource/mcp") {
    const mcp = new OAuthResourceServer<Env>({
      resourceMetadata: { resource, authorization_servers: [origin] },
      requiredScopes: [scope],
      validateToken: (env) => (audience, token) => server.validateToken(audience, token, env),
      handler: {
        fetch: (_request, _env, { auth }) =>
          auth.scope.includes(scope) ? collection() : insufficientScope(auth, [scope]),
      },
    });
    return mcp.fetch(request, env, ctx);
  }
  return server.fetch(request, env, ctx);
}
