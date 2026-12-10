import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";

const escape = (value: string) => value.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export const consentPage = (
  { clientName, clientDomain, redirectHost, redirectIsLoopback }: ConsentDescription,
  handle: string,
) => `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to Anki</title>
<style>
:root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; background: light-dark(#fff, #000); color: light-dark(#000, #fff) }
body { margin: 0; min-height: 100svh; display: grid; place-items: center }
main { width: min(21rem, calc(100% - 3rem)); padding: 2rem 0; text-align: center; overflow-wrap: anywhere }
h1 { margin: 0 0 .25rem; font-size: 1.65rem }
form { display: grid; gap: .55rem }
input, button { box-sizing: border-box; width: 100%; padding: .8rem 1rem; border-radius: 999px; font: inherit }
input { color: inherit; background: transparent; border: 1px solid currentColor }
input::placeholder, p { color: light-dark(#595959, #aaa) }
button { border: 0; color: light-dark(#fff, #000); background: light-dark(#000, #fff); cursor: pointer }
p { margin: 0 0 1.5rem; font-size: .875rem }
button[value="deny"] { width: auto; justify-self: center; padding: .3rem .75rem; color: inherit; background: transparent; text-decoration: underline; font-size: .875rem }
</style></head><body><main>
<h1>Connect ${escape(clientName)} to Anki</h1>
<p>${clientDomain && clientDomain !== redirectHost ? `From <strong>${escape(clientDomain)}</strong>. ` : ""}Returns to <strong>${escape(redirectHost)}</strong>${redirectIsLoopback ? " on this device" : ""}.</p>
<form method="post" action="/authorize">
<input type="hidden" name="handle" value="${escape(handle)}">
<input type="password" name="secret" aria-label="MCP secret" placeholder="MCP secret" autocomplete="current-password">
<button name="decision" value="approve">Allow</button>
<button name="decision" value="deny">Deny</button>
</form></main></body></html>`;
