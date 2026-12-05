# 0011. Model access behind one boundary

Goal: the rest of Kerby asks "may this tenant use model M for this?" and "what does a call to M need?", and nothing else
about providers. Provider data, keys, credentials and gateways live behind that one boundary, and an install can send a
provider's calls to a gateway that holds the key with one setting. Decision:
[ADR 0029](../../adr/0029-provider-catalog.md). Install-defined providers, other credential types and model discovery
are not in this plan.

## Open questions (block the named milestone)

None: the owner accepted ADR 0029 (2026-12-05).

## Milestones

### P1 The catalog, no new behaviour

- [x] `packages/providers`: the catalog (id, name, uses, base URL per protocol family, auth, suggested embedding model)
  and its schema; no harness, adapter, database or secret imports. ARCHITECTURE.md#providers says so.
- [x] Adapters read their base URLs from the catalog in force; delete the three `provider-ids.ts` lists, the adapters' URL
  maps and `services/console/src/app/_lib/providers.ts`.
- [x] `PROVIDERS` (base URL overrides; `auth` comes in P3) parsed at startup by api, worker and console; an unknown
  provider or protocol, or a non-http URL, fails startup naming it. Remove `TYPESAFE_BASE_URL`,
  `OPENCODE_SYSTEMONE_BASE_URL` and `OPENCODE_BASE_URL`; startup refuses them, saying to use `PROVIDERS`. Compose,
  ARCHITECTURE.md, docs/deploy.md.
- [x] Tests: every Pi model of every built-in chat provider sits under a catalog base URL of its protocol; an override
  moves chat, embeddings and judgments for that provider and nothing else.

### P2 The access boundary and credentials

- [x] `check(tenantId, model, use)` and `open(tenantId, model, use)` in `packages/providers` over injected `hasKey` and
  `openKey`; refusal codes `unknown_provider`, `wrong_use`, `protocol_not_offered`, `no_key`; the grant carries
  `baseUrl`, `credential` and `scrub`.
- [x] `Credential` (`api_key`, `none`); `AgentRun`, `EmbeddingRun` and the judgment request take `baseUrl` and
  `credential` instead of `apiKey`; every adapter and its tests move at once.
- [x] Every call site goes through it, and its own provider logic is deleted: api (conversations, evals, search model,
  prompts, judgments, guardrails, the `kerby/judge` offer, model-key routes), worker (turn, indexing, judgments, curator,
  probe), console (key forms, provider list). `ApiDeps.settings`' four provider lists and `WorkerDeps.modelKeys` go.
- [x] `make architecture`: rule `providers` refuses `hasModelKey`/`readModelKey` outside a composition root and
  `packages/providers`, with a message pointing at `check`/`open`.
- [x] Tests: each refusal code from the api with its message; a provider error containing the key is scrubbed on every
  path (turn, embedding, judgment, curator).

### P3 `auth: none`

- [x] `PROVIDERS` accepts `auth`; under `none`, `check` needs no key and offers only protocols given a base URL;
  `KEYLESS_PROVIDERS` is removed and the development fake becomes an `auth: none` catalog provider (Compose, e2e scripts).
- [x] `PUT /v1/model-keys/<provider>` for such a provider is a 409 saying the install provides it; the console shows it as
  provided, with no key form. Contracts, SDK guide.
- [x] Tests against a local stand-in gateway: a turn, an embedding and a judgment with no stored key and no tenant
  credential sent; an unoffered protocol sends no request at all.

### P4 Proof on this VM

- [x] On the Compose stack with `PROVIDERS` pointing OpenCode's `openai` protocol at exe.dev's gateway, `auth: none`, and
  no stored key: a DeepSeek chat with a tool call, chat search with `opencode/text-embedding-3-small`, and a Claude model
  refused as `protocol_not_offered`. Remove the stored placeholder key and the old `.env` lines.

## Log

- 2026-12-05 Planned with the owner after connecting exe.dev's gateway. Probed it: chat completions, responses and
  embeddings answer under `/opencode/v1`; `/v1/messages` and System One are unsupported there, so judgments and Claude or
  Gemini models through OpenCode stay unavailable behind it.
- 2026-12-05 Revised with the owner: a catalog alone leaves about a dozen call sites reasoning about providers and keys,
  so P2 puts them behind `check`/`open` and replaces `apiKey` strings with credentials before `auth: none` is built.
- 2026-12-05 Owner accepted ADR 0029; built on branch `provider-catalog`. Divergences from the plan, recorded in the ADR:
  OpenAI's protocol is two families (`openai-chat`, `openai-embeddings`), since OpenCode serves them at different bases;
  ports take `ModelEndpoint` (`baseUrls` and `credential`) and the worker holds one adapter per protocol, not per
  provider; `ModelAccess` also has `serves` (sync, for prompt drafts) and `offers` (what the console lists); the fake is
  a development catalog provider present with `KERBY_FAKE_MODEL=1`, which the api now refuses outside development;
  `parseModelId` left contracts. The turn's new failure reason is `model_unavailable`. Rule `providers` now also keeps
  `hasModelKey`/`readModelKey` in composition roots. Tests: catalog and access (`packages/providers`), every Pi model at
  the catalog's base URL, a real Pi turn through a stand-in gateway with no credential and none for an unoffered model,
  both fetch adapters sending no authorization under `none`, api/worker/console refusals and the 409.
- 2026-12-05 P4 observed on a fresh Compose project (`kerby-provider-catalog`, fake off, `PROVIDERS` sending OpenCode's
  `openai-chat` and `openai-embeddings` to `https://llm.int.exe.xyz/opencode/v1` with `auth: none`, no key stored): a
  DeepSeek V4.1 Flash chat called `kerby/echo` and reported its result; `PUT /v1/model-keys/opencode` 409
  `provided_by_install`; `opencode/claude-sonnet-5` and `opencode/jev-1.14` refused 400 naming the missing protocol; chat
  search embedded 3 of 3 passages and a meaning search matched; the console shows OpenCode as provided, chat only, no key
  form. The main stack's placeholder key and `.env` go when it moves to this branch.
- 2026-12-05 OpenCode's decision models through a second gateway: exe.dev's LLM integration has no System One, so an
  exe.dev HTTP proxy integration (target `https://opencode.ai`, bearer injected) serves it, and `PROVIDERS` gives
  OpenCode's `systemone` base `https://opencode-decisions.int.exe.xyz/inference/systemone` beside the LLM gateway's chat
  and embeddings (still `auth: none`). Observed on the live stack: `opencode/jev-1.14` answered noul, choice and score
  questions, and a guardrail on it blocked a medical question and let another through.
