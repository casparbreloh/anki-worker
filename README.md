# anki-worker

Sync one Anki collection and its media across your devices using Cloudflare Workers. Targets Anki 26.11 (protocol v11). Limits are 16 MiB per collection and 12 MiB per media file.

With Vite+, a Cloudflare account with R2 enabled, and Alchemy authenticated:

```sh
vp install
# In .env, set ANKI_SECRET to a strong password. Optionally set ANKI_DOMAIN to your hostname.
vp run deploy
```

Set Anki’s custom sync URL to the printed HTTPS address with a trailing slash. Sign in as `anki` with that password. On first sync, upload from the device that has your cards.

Run `vp run test:sync` with uv installed. It starts Cloudflare’s local runtime and temporary Anki profiles. No Docker required. [License and notices](LICENSE)
