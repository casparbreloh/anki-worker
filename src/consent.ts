// Effect UI is marked experimental in the pinned release.
/* oxlint-disable effecttsgo/experimental-api-usage */
import type { ConsentDescription } from "@cloudflare/workers-oauth-provider";
import { Effect, Schema } from "effect";
import { Html, HtmlServer } from "effect/ui/html";

const Consent = Html.component({
  name: "AnkiConsent",
  props: Schema.Struct({
    clientName: Schema.String,
    clientDomain: Schema.optional(Schema.String),
    redirectHost: Schema.String,
    redirectIsLoopback: Schema.Boolean,
    handle: Schema.String,
  }),
  model: Schema.Null,
  message: Schema.Never,
}).make({
  init: () => null,
  update: () => null,
  view: (h) => {
    const { clientName, clientDomain, redirectHost, redirectIsLoopback, handle } = h.props;
    return h.main(
      h.h1("Connect to Anki"),
      h.form.attrs({ method: "post", action: "/authorize" }).children(
        h.input.attrs({ type: "hidden", name: "handle", value: handle }),
        h.input.attrs({
          type: "password",
          name: "secret",
          "aria-label": "MCP secret",
          placeholder: "MCP secret",
          autocomplete: "current-password",
        }),
        h.button.attrs({ name: "decision", value: "approve" }).children("Allow"),
        h.p(
          h.strong(clientName),
          clientDomain && clientDomain !== redirectHost ? ` (${clientDomain})` : "",
          " can read and edit your collection.",
          h.span
            .attrs({ class: "return-host" })
            .children(
              "Returns to ",
              h.strong(redirectHost),
              ".",
              redirectIsLoopback ? " Continue only if you opened this local app." : "",
            ),
        ),
        h.button.attrs({ name: "decision", value: "deny" }).children("Deny"),
      ),
    );
  },
});

export async function consentPage(details: ConsentDescription, handle: string) {
  const { html } = await Effect.runPromise(
    HtmlServer.renderToHtml(Consent, { ...details, handle }),
  );
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>Connect to Anki</title>
<style>
:root { color-scheme: light dark; font: 1rem/1.5 system-ui, sans-serif; background: light-dark(#fff, #000); color: light-dark(#000, #fff) }
body { margin: 0; min-height: 100svh; display: grid; place-items: center }
main { width: min(21rem, calc(100% - 3rem)); padding: 2rem 0; text-align: center; overflow-wrap: anywhere }
h1 { margin: 0 0 1.5rem; font-size: 1.65rem }
form { display: grid; gap: .55rem }
input, button { box-sizing: border-box; width: 100%; padding: .8rem 1rem; border-radius: 999px; font: inherit }
input { color: inherit; background: transparent; border: 1px solid currentColor }
input::placeholder, p { color: light-dark(#595959, #aaa) }
button { border: 0; color: light-dark(#fff, #000); background: light-dark(#000, #fff); cursor: pointer }
p { margin: .75rem 0 0; font-size: .875rem }
.return-host { display: block }
button[value="deny"] { width: auto; justify-self: center; padding: .3rem .75rem; color: inherit; background: transparent; text-decoration: underline; font-size: .875rem }
</style></head><body>${html}</body></html>`;
}
