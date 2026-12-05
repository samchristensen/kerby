# 0029. Model access behind one boundary: a provider catalog, credentials, and gateways

- Status: accepted
- Date: 2026-12-05
- Amends: [ADR 0008](0008-byok-sealed-secrets.md), [ADR 0015](0015-judgment-port.md), [ADR 0021](0021-chat-search.md)

## Context

Kerby reaches models for three uses: chat (the harness, ADR 0003), embeddings (ADR 0021) and judgments (ADR 0015). What
it knows about providers is spread over three id lists (`runtime-pi-durable`, `embeddings-openai`, `judgment-systemone`),
two base URL maps, the console's display names, and one environment variable per override (`TYPESAFE_BASE_URL`,
`OPENCODE_SYSTEMONE_BASE_URL`).

Worse than the scattered data is the scattered reasoning. About a dozen call sites decide for themselves whether a
provider serves a use, whether the tenant holds its key or it is keyless, and then fetch, pass and scrub the key: in the
api, conversation, eval, search-model and prompt creation, judgments, guardrails and the `kerby/judge` offer; in the
worker, turns, indexing, judgments, the curator and probes; in the console, the key forms. Each port takes the key as
`apiKey?: string`.

Two things exposed it on 2026-12-05. An install that reaches OpenCode through exe.dev's LLM gateway, which holds the key
itself, needed a new variable for chat only and a placeholder stored as the tenant's key. And credentials that are not
one string (cloud accounts, OAuth, workload identity) are excluded by ADR 0008 only because the key is a string.

The gateway also does not mirror the provider's paths. Observed through exe.dev's integration, with OpenCode as a custom
provider at `https://llm.int.exe.xyz/opencode`:

| Request                   | Result                   |
| ------------------------- | ------------------------ |
| `/v1/chat/completions`    | answered                 |
| `/v1/responses`           | answered                 |
| `/v1/embeddings`          | answered                 |
| `/v1/messages`            | 404 unsupported endpoint |
| `/systemone/v1/systemone` | 404 unsupported endpoint |

OpenCode's own embeddings base is `/inference/openai/v1`, which the gateway serves at `/v1`. So an override must be per
wire protocol, not one URL per provider.

## Decision

### The catalog

- `packages/providers` holds the only list of providers: id, display name, the uses each serves (chat, embeddings,
  judgments), the base URL of each wire protocol it speaks, its auth, and the suggested embedding model. It is data, its
  schema and pure functions; it imports no harness, adapter, database or secret code.
- **Protocol families name the base URLs:** `openai-chat` (chat completions and responses), `anthropic`, `google`,
  `mistral`, `openai-embeddings` and `systemone`. A base URL is what the protocol's endpoint paths are appended to.
  OpenAI's chat and embeddings are separate families because a provider may serve them at different bases (OpenCode:
  `/inference/v1` and `/inference/openai/v1`).
- Pi keeps its model catalog and per-model quirks. Pi's chat models carry their own addresses; the Pi adapter moves each
  to the base URL of its protocol and leaves out a model whose protocol is not offered, and a test holds every built-in
  Pi model at the catalog's base URL of its protocol. The adapter's `/providers` subpath reads Pi's model data (no client
  code) to tell a chat model's protocol, so the api can refuse a model the install does not offer.
- The development fake model is a catalog provider (`fake`, `auth: none`, development only), present when
  `KERBY_FAKE_MODEL=1`; the api now refuses that setting outside development as the worker does.

### Model access: the only place that reasons about providers

The rest of the app asks two questions and never sees a provider's auth, address or key:

- **May this tenant use model M for use U?** `check(tenantId, model, use)` answers `ok`, or a refusal with a code and a
  readable reason (`unknown_provider`, `wrong_use`, `protocol_not_offered`, `no_key`). The api, console and worker use it
  for every validation that the call sites above do today.
- **What does a call to M need?** `open(tenantId, model, use)`, in the worker only, answers a grant:
  `{ provider, modelId, baseUrl, credential, scrub(text) }`. `scrub` removes any secret in the credential from text bound
  for `last_error`, a stream, Absurd's failure record or a log.

`packages/providers` implements both over two injected functions (`hasKey`, and in the worker `openKey`), so it stays
free of the database and secrets; each composition root wires them to `control-plane`'s model-key repo and the opener.

### Credentials, not key strings

- `Credential` is `{ type: "api_key", key }` or `{ type: "none" }` now; other types (a cloud identity, an OAuth token) are
  added here when a provider needs them, without touching callers.
- The ports change from `apiKey?: string` to the grant's `baseUrl` and `credential`: `AgentRun`, `EmbeddingRun` and the
  judgment request. Adapters turn a credential into headers; under `none` an adapter whose client insists on a key sends
  a fixed placeholder.

### The install may move a provider behind a gateway

- One setting, `PROVIDERS` (JSON), read at startup by api, worker and console, which must be given the same value:

  ```json
  { "opencode": { "auth": "none", "baseUrls": { "openai-chat": "https://llm.int.exe.xyz/opencode/v1" } } }
  ```

- `auth: "key"` (the default) is ADR 0008 unchanged: the tenant's sealed key goes to the base URL in force.
- `auth: "none"` means the gateway adds the credential: no tenant key is stored or needed. **Only the protocols given a
  base URL are offered**; anything else would reach the real provider without a key, so `check` refuses it with
  `protocol_not_offered`.
- Only the install sets URLs. They are operator configuration and do not pass the egress guard (ADR 0010 covers tenant
  URLs). No API or console page writes them: a tenant who could would send a stored key wherever they liked.
- Under `auth: none`, `PUT /v1/model-keys/<provider>` is a 409 `provided_by_install`, and the console shows the provider
  as provided, with no key form. A turn refused for another reason than a missing key ends with the new
  `turn.failed` reason `model_unavailable`.
- Replaced, with no aliases: `TYPESAFE_BASE_URL`, `OPENCODE_SYSTEMONE_BASE_URL`, `KEYLESS_PROVIDERS` (set, they fail
  startup naming `PROVIDERS`), the three id lists, the console's names, and `parseModelId` in contracts.

### Later, not decided here

Providers the install defines from nothing (own id, protocol, declared models), credential types beyond `api_key` and
`none`, and model metadata discovered from a gateway. Each is a catalog or credential change behind the same boundary.

## Consequences

- A call site never names a provider, reads a key, or decides keylessness; a check rule (`providers`) keeps
  `control-plane`'s model-key reads to the composition roots and `packages/providers`.
- A new provider on a known protocol is one catalog entry, plus Pi's factory for chat. A new protocol is an adapter. A new
  kind of credential is a `Credential` type and the adapters that accept it.
- Sending everything through one OpenAI-compatible gateway stays a configuration choice, not the design: Anthropic's
  native features and System One would not survive it.
- `auth: none` breaks ADR 0008's "Kerby holds no platform key" in effect: whoever runs the install pays for every call the
  gateway authorizes, and anything that can reach it from the install's network can spend it. That suits a self-hosted
  single tenant (ADR 0024); a multi-tenant service must refuse it or meter it per tenant first.
- Overriding a base URL under `auth: "key"` sends tenant keys to the new address. The operator can already read them.
- The ports change shape: every adapter and its tests move from `apiKey` to `credential` at once.
- An install upgrading with a replaced variable set must move to `PROVIDERS`; startup refuses the old names rather than
  ignoring them.
