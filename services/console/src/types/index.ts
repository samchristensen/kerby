import type {
  AvailableTool,
  ConversationKind,
  ConversationSummary,
  CurationRound,
  DeliveryAttempt,
  EvalCaseInput,
  EvalRun,
  EvalRunWithResults,
  EvalSuite,
  EvalSuiteWithCases,
  ExperienceAblation,
  ExperienceEffect,
  ExperienceProbe,
  ExperienceSettings,
  GetConversationResponse,
  Judgment,
  Lesson,
  LessonComponent,
  LessonCounts,
  LessonEvent,
  LessonKind,
  LessonReflection,
  LessonStatus,
  LessonSummary,
  Limits,
  ListLessonsResponse,
  PinnedPrompt,
  PostMessageResponse,
  Prompt,
  PromptKind,
  PromptSummary,
  PromptVariable,
  PromptVersion,
  PromptVersionSummary,
  ReflectionOverride,
  Scope,
  SearchHit,
  SearchResponse,
  SearchSettings,
  Subscription,
  ToolProposal,
  ToolServer,
  ToolServerSummary,
  TurnExperience,
  UpdateToolRequest,
} from "@kerby/contracts";
import type { ControlDb } from "@kerby/db";
import type { ModelAccess } from "@kerby/providers";
import type { Sealer } from "@kerby/secrets";

/**
 * The tenant API on the private network: the console's one call to another service. `token` is the signed-in
 * person's session token, sent as the bearer credential; the api verifies it and takes the tenant from it, so a chat
 * can only ever reach the tenant the person belongs to. Resolves with the api's response, whatever its status.
 */
export type ApiClient = (request: {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  token: string;
  body?: unknown;
  headers?: Record<string, string>;
  /** A long-lived event stream: no timeout, only `signal` ends it. */
  stream?: true;
  signal?: AbortSignal;
}) => Promise<Response>;

/** Everything the service layer needs, built once in `src/index.ts`. */
export type ConsoleDeps = {
  /** As the `kerby_console` role: tenants, keys, model keys, people and sessions; never a key hash. */
  control: ControlDb;
  /** Seals model keys to the platform public key; it cannot open them (ADR 0008). */
  sealer: Sealer;
  api: ApiClient;
  /** Model access (ADR 0029): the provider catalog the install runs with, and whether a tenant may use a model. */
  models: ModelAccess;
  settings: {
    /** The tenant API's public address, shown in the quickstart. */
    apiPublicUrl: string;
    sessionTtlMs: number;
    /** log2 of scrypt's N for new password hashes (`PASSWORD_COST`); tests use a cheap one. */
    passwordCost: number;
    /** Failed sign-ins one client address may make per minute. */
    failedLoginsPerMinute: number;
    /** Failed sign-ins against one email per hour, from every address together. */
    failedLoginsPerAccountPerHour: number;
  };
};

// What the pages see. Plain data (strings, numbers, booleans), so it crosses into client components unchanged.

/** Who is signed in. Only `ConsoleService.session` makes one, from a verified session cookie. */
export type Session = {
  userId: string;
  email: string;
  tenantId: string;
  tenantName: string;
};

/** Form fields as the browser sent them (`Object.fromEntries(formData)`); the service parses them. */
export type FormInput = Record<string, unknown>;

/** A refused form: a message for the form, and per field where one field is wrong. */
export type FormFailure = {
  ok: false;
  error?: string;
  fields?: Record<string, string>;
  /** An accept the lint refused as already known: the live lesson to look at, and how close its cue is. */
  existingLessonId?: string;
  similarity?: number;
};

export type SignedIn = { ok: true; token: string; expiresAt: string };

export type ApiKeyView = {
  id: string;
  label: string;
  createdAt: string;
  lastUsedAt: string | null;
  revokedAt: string | null;
};

/** An integration (ADR 0020): who its keys act for and what they may do. */
export type IntegrationView = {
  id: string;
  name: string;
  /** In catalog order (`SCOPES`). */
  scopes: Scope[];
  createdAt: string;
};

type IntegrationSummaryView = IntegrationView & {
  activeKeys: number;
  subscriptions: number;
};

/** With its keys, newest first, revoked ones included. */
type IntegrationDetailView = IntegrationView & { keys: ApiKeyView[] };

/** A page of a subscription's delivery log, newest first; `nextBefore` reads the older page. */
type DeliveryLogView = { deliveries: DeliveryAttempt[]; nextBefore: string | null };

/** A checkbox of a form: what it stands for and its field name. */
export type ScopeOption = { scope: Scope; description: string; field: string };
export type EventTypeOption = { pattern: string; field: string };
/** `*`, and per family (`turn`) its wildcard (`turn.*`) and its types. */
export type EventTypeOptions = {
  all: EventTypeOption;
  families: { family: string; wildcard: EventTypeOption; types: EventTypeOption[] }[];
};
export type ProviderView = {
  /** As a model id spells it: `anthropic` in `anthropic/<model>`. */
  id: string;
  /** Its display name, from the provider catalog. */
  name: string;
  /** The tenant stores a key for it. */
  configured: boolean;
  /** The install reaches it through a gateway that holds the key (ADR 0029): there is no key to store. */
  provided: boolean;
  /** Its models run chats (a conversation's model id starts with `<id>/`). */
  chat: boolean;
  /** Its models run judgments and guardrails (`POST /v1/judgments`). A provider can be both: one key serves both. */
  decisions: boolean;
  /** When the key was last set. */
  updatedAt: string | null;
};

export type Overview = {
  tenantId: string;
  tenantName: string;
  status: string;
  plan: string;
  createdAt: string;
  /** Only the limits set for this tenant; an absent one is the plan default. */
  limits: Limits;
  activeApiKeys: number;
  modelKeys: number;
  apiUrl: string;
};

/**
 * Where a conversation began: a person in this console's chat, the Studio's playground, or the tenant's own code calling
 * the API.
 */
export type ChatOrigin = "console" | "studio" | "api";

export type ChatSummaryView = Pick<
  ConversationSummary,
  "id" | "title" | "model" | "messageCount" | "updatedAt" | "externalUserId" | "kind"
> & { origin: ChatOrigin };

export type ChatListView = { chats: ChatSummaryView[]; nextCursor: string | null };

export type ChatStatus = { busy: boolean; lastError: string | null };

export type ChatView = ChatStatus & {
  id: string;
  /** `chat`, or an eval case's or a reflection's conversation (ADR 0027, 0028). */
  kind: ConversationKind;
  /** A reflection's source turn; null for any other kind. */
  reflects: { conversationId: string; seq: number } | null;
  title: string | null;
  model: string;
  system: string;
  externalUserId: string | null;
  origin: ChatOrigin;
  createdAt: string;
  updatedAt: string;
  /** The chat prompt version it was started from; null when it was given its own system prompt. */
  prompt: PinnedPrompt | null;
  /** The tools it may call, as patterns (`<server>/<tool>`, `<server>/*`); empty for none. */
  tools: string[];
  /** Every message, oldest first. */
  messages: GetConversationResponse["messages"];
};

/**
 * The signed-in person and their session token, for the calls that go through the api. Server-side only, like the
 * cookie the token comes from: never a prop of a client component.
 */
export type ChatAccess = { session: Session; token: string };

/** A tool server with every tool it listed, and the integrations granted some of it, by name. */
export type ToolServerView = Omit<ToolServer, "grantedTo"> & {
  grantedTo: { integrationId: string; integrationName: string; pattern: string }[];
};

/** One conversation's best match for a search, as the api found it. */
export type ChatSearchHitView = Pick<
  SearchHit,
  "conversationId" | "seq" | "role" | "title" | "snippet" | "createdAt"
>;

export type ChatSearchView = Pick<SearchResponse, "mode" | "notice"> & {
  hits: ChatSearchHitView[];
};

/** The search settings, and a known-good embedding model per provider with whether the tenant holds its key. */
export type SearchSettingsView = SearchSettings & {
  /** The display name of the embedding model's provider; null without a model. */
  embeddingProviderName: string | null;
  /** `configured`: the tenant holds the key, or the install provides the provider. */
  suggestions: { provider: string; name: string; model: string; configured: boolean }[];
};

/** The filters the review inbox sends to `GET /v1/experience/lessons` (Plan 0008 E3). */
export type MemoryLessonQuery = {
  status?: LessonStatus;
  kind?: LessonKind;
  component?: LessonComponent;
  scope?: string;
  q?: string;
  cursor?: string;
  limit?: number;
};

/** One page of lessons and the badge counts, as the console's list pane shows them. */
export type MemoryListView = ListLessonsResponse;

/** A learner's view of one proposal, live lesson or retired row, with its evidence. */
export type MemoryLessonView = Lesson;

/** `GET /v1/experience/reflections/:id`: the console's small poll while a reflection runs. */
export type ReflectionView =
  | {
      id: string;
      conversationId: string;
      seq: number;
      createdAt: string;
      status: "pending" | "running";
    }
  | {
      id: string;
      conversationId: string;
      seq: number;
      createdAt: string;
      status: "completed";
      outcome: "recorded" | "declined" | "nothing_proposed" | "failed" | "error";
      /** The reflector's own conversation, to read. */
      reflectionConversationId: string | null;
      lessonId: string | null;
    }
  | {
      id: string;
      conversationId: string;
      seq: number;
      createdAt: string;
      status: "failed";
      error: string;
    };

/**
 * The console's operations, bound to their dependencies in `src/index.ts`. Next.js bundles `src/app`, so pages and
 * actions reach this through `consoleService()` (src/app/_lib/console.ts) and import its types only (ADR 0014). Every
 * method that touches tenant data takes the `Session` that `session` returned: the tenant id comes from nowhere else.
 */
export type ConsoleService = {
  logIn(form: FormInput, client: string): Promise<SignedIn | FormFailure>;
  logOut(token: string): Promise<void>;
  /** The session for a cookie's token; undefined when it is unknown, expired, or its tenant is not active. */
  session(token: string): Promise<Session | undefined>;
  overview(session: Session): Promise<Overview>;

  // Integrations (ADR 0020) and their keys, in the control database; audited as `user:<id>`. The pages cannot import
  // the scope or event type catalogs (ADR 0014), so the service hands them out with their form fields.
  /** Every scope with its description and the form field of its checkbox, in catalog order. */
  scopeOptions(): ScopeOption[];
  /** The tenant's live integrations, oldest first, with their live keys and subscriptions counted. */
  integrations(access: ChatAccess): Promise<IntegrationSummaryView[]>;
  /** A live integration with its keys; undefined when the tenant has none by that id. */
  integration(session: Session, id: string): Promise<IntegrationDetailView | undefined>;
  /** Form fields `name` and `scope.<scope>` (a checkbox per scope). */
  createIntegration(
    session: Session,
    form: FormInput,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** Replace its scopes: form fields `scope.<scope>`. Its keys follow within the api's auth cache TTL. */
  setIntegrationScopes(
    session: Session,
    id: string,
    form: FormInput,
  ): Promise<{ ok: true } | FormFailure>;
  /** Revoke its keys and delete its subscriptions. False when the tenant has no such live integration. */
  deleteIntegration(session: Session, id: string): Promise<boolean>;
  /** A key of the integration (form field `label`). `secret` is the whole key, shown once and never stored. */
  createApiKey(
    session: Session,
    integrationId: string,
    form: FormInput,
  ): Promise<{ ok: true; key: ApiKeyView; secret: string } | FormFailure>;
  /** False when the tenant has no such live key. */
  revokeApiKey(session: Session, keyId: string): Promise<boolean>;

  // Event subscriptions (ADR 0019), through the api's `/v1/subscriptions` with the person's session token.
  eventTypeOptions(): EventTypeOptions;
  /** The integration's subscriptions, oldest first. */
  subscriptions(access: ChatAccess, integrationId: string): Promise<Subscription[]>;
  /** Undefined when the tenant has none by that id. */
  subscription(access: ChatAccess, id: string): Promise<Subscription | undefined>;
  /**
   * A webhook subscription of the integration: form fields `url`, `description`, `scope` (`own` or `tenant`) and
   * `type.<pattern>` (a checkbox per type, per family wildcard such as `turn.*`, and `*`). `secret` is shown once.
   */
  createSubscription(
    access: ChatAccess,
    integrationId: string,
    form: FormInput,
  ): Promise<{ ok: true; subscription: Subscription; secret: string } | FormFailure>;
  /** Enabling a disabled subscription resumes it where it stopped. */
  setSubscriptionEnabled(
    access: ChatAccess,
    id: string,
    enabled: boolean,
  ): Promise<{ ok: true } | FormFailure>;
  deleteSubscription(access: ChatAccess, id: string): Promise<{ ok: true } | FormFailure>;
  /** A new signing secret, shown once; the old one keeps signing beside it until `previousExpiresAt`. */
  rotateSubscriptionSecret(
    access: ChatAccess,
    id: string,
  ): Promise<{ ok: true; secret: string; previousExpiresAt: string } | FormFailure>;
  /** Queue a `ping` to the destination; the delivery log shows how it went. */
  testSubscription(
    access: ChatAccess,
    id: string,
  ): Promise<{ ok: true; eventId: string } | FormFailure>;
  /** A page of its delivery log, newest first, older than `before` when given; undefined when there is no such subscription. */
  deliveries(access: ChatAccess, id: string, before?: string): Promise<DeliveryLogView | undefined>;

  /** Every supported provider, configured or not, in the adapter's order. */
  providers(session: Session): Promise<ProviderView[]>;
  setModelKey(
    session: Session,
    provider: string,
    form: FormInput,
  ): Promise<{ ok: true } | FormFailure>;
  /** False when the tenant had no key for it. */
  removeModelKey(session: Session, provider: string): Promise<boolean>;
  /** A page of the tenant's conversations, most recently active first: this console's and those made through the API. */
  chats(
    access: ChatAccess,
    cursor?: string,
    kind?: ConversationKind | "all",
  ): Promise<ChatListView>;
  /** The whole conversation, or undefined when the tenant has none by that id. */
  chat(access: ChatAccess, id: string): Promise<ChatView | undefined>;
  /** Whether a turn is still running and why the last one failed; undefined when there is no such conversation. */
  chatStatus(access: ChatAccess, id: string): Promise<ChatStatus | undefined>;
  /**
   * Start a conversation with its first message: from `model` and `system` (both optional: the api's defaults), or
   * from a published chat prompt (`promptName`, `promptVersion` a number or label, `var.<name>` for its variables).
   */
  createChat(access: ChatAccess, form: FormInput): Promise<{ ok: true; id: string } | FormFailure>;
  /** Post a message to a conversation; its answer arrives on `chatEvents`. */
  sendMessage(
    access: ChatAccess,
    id: string,
    form: FormInput,
  ): Promise<{ ok: true; seq: PostMessageResponse["seq"] } | FormFailure>;
  /**
   * The api's server-sent event stream for a conversation, as the api answers it (any status): messages after `after`,
   * then live events. Ends when `signal` aborts.
   */
  chatEvents(
    access: ChatAccess,
    id: string,
    after: string | null,
    signal: AbortSignal,
  ): Promise<Response>;

  // Chat search (ADR 0021), through the api with the person's session token.
  /** The conversations best matching form field `query`, one hit each; the query is sent in a POST body only. */
  searchChats(
    access: ChatAccess,
    form: FormInput,
  ): Promise<{ ok: true; result: ChatSearchView } | FormFailure>;
  searchSettings(access: ChatAccess): Promise<SearchSettingsView>;
  /** Form field `embeddingModel`, a Kerby model id; blank turns semantic search off. */
  setEmbeddingModel(
    access: ChatAccess,
    form: FormInput,
  ): Promise<{ ok: true; embeddingModel: string | null } | FormFailure>;

  // The experience library (ADR 0026, Plan 0008 E3): proposals reviewed in Memory, through the api with the person's
  // session token. Nothing here injects a lesson into a turn; only an accept promotes one.
  /** One page of lessons and the badge counts, filtered as `GET /v1/experience/lessons` filters. */
  lessons(access: ChatAccess, query?: MemoryLessonQuery): Promise<MemoryListView>;
  /** The review inbox: every lesson waiting for a person. */
  proposals(access: ChatAccess): Promise<LessonSummary[]>;
  /** Just the badge counts, from a one-row list. */
  lessonCounts(access: ChatAccess): Promise<LessonCounts>;
  /** A lesson with its evidence, or undefined when the tenant has none by that id. */
  lesson(access: ChatAccess, id: string): Promise<MemoryLessonView | undefined>;
  /**
   * Correct a lesson's cue, operation, kind, component or scope. The lint runs here before the api is called, so a
   * rejected edit never reaches it; the api runs it again on accept.
   */
  editLesson(
    access: ChatAccess,
    id: string,
    form: FormInput,
  ): Promise<{ ok: true; lesson: MemoryLessonView } | FormFailure>;
  /** Make a proposal live; the api lints it once more. */
  acceptLesson(
    access: ChatAccess,
    id: string,
  ): Promise<{ ok: true; lesson: MemoryLessonView } | FormFailure>;
  /** Refuse a proposal: form field `reason` (one of the rejection reasons). */
  rejectLesson(
    access: ChatAccess,
    id: string,
    form: FormInput,
  ): Promise<{ ok: true; lesson: MemoryLessonView } | FormFailure>;
  /** Retire a live lesson: retrieval stops returning it, the row and evidence stay. */
  retireLesson(
    access: ChatAccess,
    id: string,
  ): Promise<{ ok: true; lesson: MemoryLessonView } | FormFailure>;
  /** Ask for one turn to be reflected on; the id is a `reflect-turn` task. */
  reflect(
    access: ChatAccess,
    conversationId: string,
    seq: number,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** One reflection's state for the chat's poll; undefined when the tenant has no such task. */
  reflection(access: ChatAccess, id: string): Promise<ReflectionView | undefined>;
  /** The effect view's measurements (Plan 0008 E5). */
  experienceEffect(access: ChatAccess): Promise<ExperienceEffect>;
  /** Replay one finished turn without and with a lesson; the id is a `probe-lesson` task. */
  probeLesson(
    access: ChatAccess,
    lessonId: string,
    conversationId: string,
    seq: number,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** One probe's state for the case file's poll; undefined when the tenant has no such task. */
  probe(access: ChatAccess, id: string): Promise<ExperienceProbe | undefined>;
  /** Replay a set of conversations without and with a live lesson; the id is an `ablate-lesson` task. */
  ablateLesson(
    access: ChatAccess,
    lessonId: string,
    conversationIds: string[],
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** One ablation's state for the effect view's poll; undefined when the tenant has no such task. */
  ablation(access: ChatAccess, id: string): Promise<ExperienceAblation | undefined>;

  // The reflection loop (ADR 0028), read from the api: what each turn saw and decided, each reflection's rounds with
  // the curator, a lesson's history, tool proposals and the reflection settings.
  /** Every turn of a conversation the loop touched: its lessons, its sampling decision and its reflection. */
  turnExperience(access: ChatAccess, conversationId: string): Promise<TurnExperience[]>;
  /** A reflection conversation's rounds with the curator, first to last. */
  curationRounds(access: ChatAccess, conversationId: string): Promise<CurationRound[]>;
  /** A lesson's timeline, the reflections that recorded it and the eval runs that measured it. */
  lessonHistory(
    access: ChatAccess,
    id: string,
  ): Promise<
    { events: LessonEvent[]; reflections: LessonReflection[]; runs: EvalRun[] } | undefined
  >;
  /** Accept or reject the refinement waiting on a lesson, by the revision the person saw. */
  decideRevision(
    access: ChatAccess,
    id: string,
    revision: number,
    accept: boolean,
  ): Promise<{ ok: true; lesson: MemoryLessonView } | FormFailure>;
  /** Run the whole suite of the eval case a live lesson came from, with the lesson live. */
  measureLesson(access: ChatAccess, id: string): Promise<{ ok: true; runId: string } | FormFailure>;
  /** Tools the reflector says would have helped, newest first. */
  toolProposals(access: ChatAccess): Promise<ToolProposal[]>;
  /** The reflection and injection settings, and the prompts with rates of their own. */
  reflectionSettings(
    access: ChatAccess,
  ): Promise<{ settings: ExperienceSettings; overrides: ReflectionOverride[] }>;
  /**
   * Change the reflection settings from the form: `reflectionEnabled`, `approval`, the three rates in percent,
   * `minSimilarity`, and the reflector's and curator's model (empty: the conversation's own) and reasoning.
   */
  saveReflectionSettings(
    access: ChatAccess,
    form: FormInput,
  ): Promise<{ ok: true; settings: ExperienceSettings } | FormFailure>;
  /** A chat prompt's own rates (form: `prompt`, the three rates in percent), or `clear` to drop them. */
  setReflectionOverride(access: ChatAccess, form: FormInput): Promise<{ ok: true } | FormFailure>;
  clearReflectionOverride(access: ChatAccess, prompt: string): Promise<{ ok: true } | FormFailure>;

  // The Studio (ADR 0017): prompts and decision models, through the api with the person's session token.
  /** Every prompt of the tenant, by name; of one kind when `kind` is given. */
  prompts(access: ChatAccess, kind?: PromptKind): Promise<PromptSummary[]>;
  /** The prompt with its draft and versions, or undefined when there is none by that name. */
  prompt(access: ChatAccess, name: string): Promise<Prompt | undefined>;
  /** One published version by number or label (`3`, `production`, `latest`); undefined when there is none. */
  promptVersion(
    access: ChatAccess,
    name: string,
    version: string,
  ): Promise<PromptVersion | undefined>;
  /** The `{{variables}}` a chat prompt's text refers to, in order of first appearance. */
  templateVariables(text: string): string[];
  /** A new prompt with an empty draft: form fields `name`, `kind`. */
  createPrompt(
    access: ChatAccess,
    form: FormInput,
  ): Promise<{ ok: true; name: string } | FormFailure>;
  /** Rename a prompt that has never been published: form field `name`. */
  renamePrompt(
    access: ChatAccess,
    name: string,
    form: FormInput,
  ): Promise<{ ok: true; name: string } | FormFailure>;
  /** Delete a prompt that has never been published. */
  deletePrompt(access: ChatAccess, name: string): Promise<{ ok: true } | FormFailure>;
  /** Replace the draft, if it is still at `revision`. */
  saveDraft(
    access: ChatAccess,
    name: string,
    revision: number,
    draft: unknown,
  ): Promise<{ ok: true; prompt: Prompt } | StudioFailure>;
  /** Publish the draft at `revision` as the next version: form field `note` (optional). */
  publishPrompt(
    access: ChatAccess,
    name: string,
    revision: number,
    form: FormInput,
  ): Promise<{ ok: true; version: PromptVersionSummary } | StudioFailure>;
  /** Point a label at a version: form fields `label`, `version`. */
  setPromptLabel(
    access: ChatAccess,
    name: string,
    form: FormInput,
  ): Promise<{ ok: true } | FormFailure>;
  removePromptLabel(
    access: ChatAccess,
    name: string,
    label: string,
  ): Promise<{ ok: true } | FormFailure>;
  /** The variables of a chat prompt's draft (`source` `draft`) or of a version (a number or a label). */
  promptVariables(
    access: ChatAccess,
    name: string,
    source: string,
  ): Promise<{ ok: true; variables: PromptVariable[] } | FormFailure>;
  /**
   * The chat playground: a real conversation as `studio:<userId>`, from the draft (rendered here) or a version (by
   * reference). Form fields `source` (`draft`, a number or a label) and `var.<name>` for each variable.
   */
  startPlaygroundChat(
    access: ChatAccess,
    name: string,
    form: FormInput,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** The decision playground: a judgment of `state` (JSON text) by the draft or a version. Form fields `source`, `state`. */
  runDecision(
    access: ChatAccess,
    name: string,
    form: FormInput,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** A judgment as the api reports it; undefined when there is none by that id. */
  judgment(access: ChatAccess, id: string): Promise<Judgment | undefined>;

  // Tools (ADR 0022): servers, their tools, grants, through the api with the person's session token.
  /** Every server of the tenant, the built-in `kerby` first. */
  toolServers(access: ChatAccess): Promise<ToolServerSummary[]>;
  /** One server with its tools and grants; undefined when there is none by that name. */
  toolServer(access: ChatAccess, slug: string): Promise<ToolServerView | undefined>;
  /**
   * Register a server: form fields `slug`, `url`, `auth` (`none`/`header`/`oauth`), `header`, `credential`, `scope`.
   */
  createToolServer(
    access: ChatAccess,
    form: FormInput,
  ): Promise<{ ok: true; slug: string } | FormFailure>;
  /** A new URL or auth (`url`, `auth`, `header`, `credential`, `scope`; a blank credential keeps the stored one). */
  updateToolServer(
    access: ChatAccess,
    slug: string,
    form: FormInput,
  ): Promise<{ ok: true } | FormFailure>;
  /** Replace the header's value: form field `value`. */
  replaceToolCredential(
    access: ChatAccess,
    slug: string,
    form: FormInput,
  ): Promise<{ ok: true } | FormFailure>;
  /** List the server's tools again. */
  syncToolServer(access: ChatAccess, slug: string): Promise<{ ok: true } | FormFailure>;
  deleteToolServer(access: ChatAccess, slug: string): Promise<{ ok: true } | FormFailure>;
  updateTool(
    access: ChatAccess,
    slug: string,
    name: string,
    change: UpdateToolRequest,
  ): Promise<{ ok: true } | FormFailure>;
  /** The enabled tools a chat may name. */
  availableTools(access: ChatAccess): Promise<AvailableTool[]>;
  /** The patterns an integration is granted; undefined when there is no such integration. */
  integrationTools(access: ChatAccess, id: string): Promise<string[] | undefined>;
  /** Replace an integration's grants with the checked `tool:<pattern>` fields. */
  setIntegrationTools(
    access: ChatAccess,
    id: string,
    form: FormInput,
  ): Promise<{ ok: true } | FormFailure>;
  /** Start connecting an `oauth` server: where to send the person's browser (the authorization server). */
  connectToolServer(
    access: ChatAccess,
    slug: string,
  ): Promise<{ ok: true; authorizationUrl: string } | FormFailure>;
  /**
   * Finish a connection with what the authorization server sent back to the callback page (its query: `state`, `code`
   * or `error` and `error_description`, `iss`): the server it connected, or what to tell the person.
   */
  finishToolServerOAuth(
    access: ChatAccess,
    answer: Record<string, string | undefined>,
  ): Promise<{ ok: true; slug: string } | FormFailure>;
  /** A chat prompt's eval suites, by name (ADR 0027). */
  evalSuites(access: ChatAccess, prompt: string): Promise<EvalSuite[]>;
  /** A suite with its cases; undefined when there is none by that id. */
  evalSuite(access: ChatAccess, id: string): Promise<EvalSuiteWithCases | undefined>;
  /** A suite's runs, newest first, without their results. */
  evalRuns(access: ChatAccess, suiteId: string): Promise<EvalRun[]>;
  /** A run with each case's result so far. */
  evalRun(access: ChatAccess, id: string): Promise<EvalRunWithResults | undefined>;
  /** The suite as its YAML file. */
  evalExport(access: ChatAccess, suiteId: string): Promise<string | undefined>;
  createEvalSuite(
    access: ChatAccess,
    prompt: string,
    form: FormInput,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  deleteEvalSuite(access: ChatAccess, id: string): Promise<{ ok: true } | FormFailure>;
  /** Create a case (no `caseId`) or replace one; `draft` is what the editor built, parsed here. */
  saveEvalCase(
    access: ChatAccess,
    suiteId: string,
    caseId: string | undefined,
    draft: unknown,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  deleteEvalCase(access: ChatAccess, id: string): Promise<{ ok: true } | FormFailure>;
  /** Start a run of a suite against `target` (`draft`, `v:<n>`, `l:<label>`). */
  startEvalRun(
    access: ChatAccess,
    suiteId: string,
    form: FormInput,
  ): Promise<{ ok: true; id: string } | FormFailure>;
  /** A chat's turn as a case to save (its history and user message); undefined when it has no chat prompt or no such turn. */
  caseFromTurn(
    access: ChatAccess,
    conversationId: string,
    seq: number,
  ): Promise<EvalCaseDraft | undefined>;
};

/** A case pre-filled from a chat's turn (ADR 0027): its prompt's name, the turn, and its history as the case's input. */
export type EvalCaseDraft = {
  prompt: string;
  source: { conversationId: string; seq: number };
  input: EvalCaseInput;
};

/** A refused Studio save or publish; `conflict` when the draft changed elsewhere since the editor loaded it. */
export type StudioFailure = FormFailure & { conflict?: true };
