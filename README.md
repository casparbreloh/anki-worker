# anki-worker

Sync one Anki collection and its media across your devices, and manage it from a remote MCP client. Targets Anki 26.11 (protocol v11). Limits are 16 MiB per collection and 12 MiB per media file.

With Vite+, a Cloudflare account with R2 enabled, and Alchemy authenticated:

```sh
vp install
vp run deploy
```

In the Worker’s Cloudflare settings, add `ANKI_SECRET` under **Variables and Secrets** as a **Secret**. Optionally add a custom domain under **Domains & Routes**.

In Anki, set the custom sync URL to your Worker’s HTTPS address with a trailing slash. Sign in as `anki` with your secret. On first sync, upload from the device that has your cards.

To enable MCP, add a separate, randomly generated `MCP_SECRET` Worker secret. Connect Dot or another Streamable HTTP client to `https://<your-worker>/mcp` and choose OAuth. Leave the client ID and client secret blank for automatic registration. On the Worker's consent page, check the app and redirect host, then enter `MCP_SECRET` and choose **Allow**. The client receives access and refresh tokens for the `anki` scope, which grants read and write access to this collection. The OAuth issuer and token audience use the Worker hostname you connect to, so use the same HTTPS address throughout setup.

Clients using a static bearer token can continue sending `Authorization: Bearer <MCP_SECRET>` to the same endpoint. Both methods expose the full tool catalog. Start with `get_collection` to discover decks, note types, fields, and presets.

Run `vp run test:sync` with uv installed. It starts Cloudflare’s local runtime and temporary Anki profiles. No Docker required. [License and notices](LICENSE)
