import type { Env } from "../alchemy.run.ts";
import { guard } from "./mcp/auth.ts";

export { Collection } from "./collection.ts";

export default {
  fetch(request, env, ctx) {
    const { pathname } = new URL(request.url);
    const collection = () => env.COLLECTION.getByName("personal").fetch(request);
    if (pathname.startsWith("/sync/") || pathname.startsWith("/msync/")) return collection();
    return guard(request, env, ctx, collection);
  },
} satisfies ExportedHandler<Env>;
