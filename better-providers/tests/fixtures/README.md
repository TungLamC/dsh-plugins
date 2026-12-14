# Fixtures

Provider responses the adapters are tested against. Every value read with an
account is synthetic: no token, account id, e-mail or real usage figure.

- `pi-dev/*.json`: `pi.dev/api/models/providers/<id>` for `openai-codex`,
  `kimi-coding` and `xai`, verbatim (October 2026). The catalog is public and read
  without an account. The tests have `openai-codex` add `gpt-6.1-terra`,
  `kimi-coding` add `k3.1-pro` and `k3.1-pro-highspeed`, and `xai` add nothing.
  The snapshot stays as it is while pi-ai moves on: pi-ai 1.8.0 ships all of these
  and two more `openai-codex` models, so `models-llm-pi-ai.test.ts` runs those
  scenarios against the installed catalog cut back to what a pi-ai older than
  the snapshot shipped.

- `npm/openai-codex.json`: `dist/providers/data/openai-codex.json` of
  `@earendil-works/pi-ai` 1.10.0, verbatim: the first release with `gpt-6.3-astra`.
  `npm/manifest.json` is that release's `dist/providers/data/.manifest.json` cut
  down to this one file's hash, and `npm/latest.json` the registry's `latest`
  answer cut down to its name and version. The tests serve them as jsDelivr and
  the registry would.

- `codex/usage.json`, `codex/reset-credits.json`: the shape of
  `chatgpt.com/backend-api/wham/usage` and `…/rate-limit-reset-credits` as observed
  for a ChatGPT Pro sign-in (October 2026), with made-up values.
- `codex/consume.json`: written by hand; redeeming a reset card was not tried on a
  real account.
- `codex/stream.sse`: written by hand; the shortest `chatgpt.com/backend-api/codex/responses`
  event stream pi-ai's Codex protocol reads as a complete answer.
- `xai/*.json`: written by hand after the fields Grok Build reads; not observed on a
  real account.
- `minimax/remains.json`: the shape of `/v1/token_plan/remains` as observed for a
  MiniMax subscription key (December 2026), with made-up values; the counts read 0
  there too.
