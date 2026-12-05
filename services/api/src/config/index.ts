import { loadConfig } from "@kerby/config";
import { ProvidersSettingSchema, removedSetting } from "@kerby/providers";
import { z } from "zod";

const apiConfigSchema = z
  .object({
    host: z.string().default("0.0.0.0"),
    port: z.coerce.number().int().min(0).default(8080),
    controlDatabaseUrl: z.string().min(1),
    /** Opens tenants' stored database passwords (ADR 0009): the launcher derives it from KERBY_SECRET_KEY. */
    tenantDbKeys: z.string().min(1),
    /** `sslmode` for tenant database URLs; omit for a Postgres on a private network or locally, which does not use TLS. */
    tenantDbSslmode: z.enum(["disable", "require", "verify-full"]).optional(),
    /** The S3-compatible endpoint: a Railway bucket, or RustFS locally. */
    s3Endpoint: z.url(),
    s3Region: z.string().min(1).optional(),
    s3Bucket: z.string().min(1),
    s3AccessKeyId: z.string().min(1),
    s3SecretAccessKey: z.string().min(1),
    /** Where alerts are posted: Slack, Discord or any JSON webhook (docs/deploy.md#alerts). Unset or empty: log lines only. */
    alertWebhookUrl: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    /** Set by Railway on every deployment; names the environment in alerts. */
    railwayEnvironmentName: z.string().min(1).optional(),
    /** Public key tenants' model keys are sealed to (base64); only the worker opens them. The launcher derives it. */
    secretsPublicKey: z.string().min(1),
    /**
     * Public key subscriptions' signing secrets are sealed to (base64, ADR 0019); only the dispatcher holds the private
     * half. Not the model keys' pair.
     */
    deliverySecretsPublicKey: z.string().min(1),
    /** Event subscriptions a tenant may hold when its limits do not say (`limits.subscriptions`). */
    defaultSubscriptions: z.coerce.number().int().nonnegative().default(10),
    /**
     * Accept subscriptions to plain http URLs and private addresses: the install's own application on its private
     * network (`http://app.railway.internal:3000/hooks`, a Compose service name) or this machine (ADR 0010, amended
     * by 0024). The dispatcher has the same setting.
     */
    allowLocalDestinations: z.stringbool().default(false),
    /** Model for a conversation whose request names none, `<provider>/<modelId>`. Optional: without it a request names its model. */
    defaultModel: z.string().min(1).optional(),
    /**
     * The install's changes to the built-in providers (ADR 0029), JSON: base URLs by protocol, and `auth: "none"` for a
     * gateway that holds the key. The worker and the console must be given the same value.
     */
    providers: ProvidersSettingSchema,
    keylessProviders: removedSetting(
      "the fake provider comes with KERBY_FAKE_MODEL=1, and a keyless gateway is PROVIDERS' auth none",
    ),
    /** `development` allows the fake provider; `production` (the default) refuses it. */
    kerbyEnvironment: z.enum(["development", "production"]).default("production"),
    /** Accept the development fake model's provider, `fake` (the worker answers with it). */
    kerbyFakeModel: z.stringbool().default(false),
    defaultSystem: z.string().default("You are a helpful assistant."),
    /** How long a verified key is trusted: also how long suspension and revocation take to bite. */
    authCacheSeconds: z.coerce.number().int().min(0).default(30),
    /**
     * Event streams one tenant may hold open on this process. A tenant's streams share its pool and listening connection,
     * so this cap only keeps one tenant from taking the whole process cap: a quarter of it (docs/deploy.md#postgres).
     */
    maxStreamsPerTenant: z.coerce.number().int().positive().default(15),
    /**
     * Event streams this process holds open in all. Each distinct tenant among them costs 3 connections (its pool of 2
     * and its listener): size it from the budget in docs/deploy.md#postgres.
     */
    maxStreamsPerProcess: z.coerce.number().int().positive().default(60),
    /**
     * Requests per minute for a tenant whose limits do not say (`limits.requestsPerMinute`). A token bucket per api
     * process: with N processes a tenant gets up to N times this. A default until pricing (plan 0001, M9).
     */
    defaultRequestsPerMinute: z.coerce.number().int().positive().default(600),
    /** Bytes a tenant may store when its limits do not say (`limits.storageBytes`); default 1 GiB, until pricing. */
    defaultStorageBytes: z.coerce
      .number()
      .int()
      .positive()
      .default(1024 * 1024 * 1024),
    /** Failed authentications one client address may make per minute; past it the address gets 429 without a lookup. */
    failedAuthPerMinute: z.coerce.number().int().positive().default(30),
    /**
     * The api sits behind a proxy that writes `X-Forwarded-For` (Railway's edge): the client address is its left-most
     * entry. Off (the default), the socket's address is the client and the header is ignored, since anyone can send it.
     */
    trustProxy: z.stringbool().default(false),
    /** Let conversations name the built-in `kerby/echo` tool (development); the worker has the same setting. */
    enableEchoTool: z.stringbool().default(false),
    /**
     * The console's public address (`https://console.example.com`): Kerby's OAuth redirect URI and Client ID Metadata
     * Document live there (ADR 0022). Only OAuth connections to tool servers need it; without it they are refused.
     */
    consolePublicUrl: z.preprocess(
      (value) => (value === "" ? undefined : value),
      z.url({ protocol: /^https?$/ }).optional(),
    ),
    /**
     * Host names the egress guard lets through although they resolve to private addresses, comma separated, and from
     * which OAuth accepts plain http: the install's own MCP servers on its private network (`crm.railway.internal`, a
     * Compose service name) or this machine (ADR 0010, amended by 0024). The worker has the same setting.
     */
    egressAllowedHosts: z
      .string()
      .default("")
      .transform((hosts) =>
        hosts
          .split(",")
          .map((host) => host.trim())
          .filter((host) => host !== ""),
      ),
  })
  .refine((config) => !(config.kerbyFakeModel && config.kerbyEnvironment === "production"), {
    message: "KERBY_FAKE_MODEL is only allowed with KERBY_ENVIRONMENT=development",
    path: ["kerbyFakeModel"],
  });

export type ApiConfig = z.output<typeof apiConfigSchema>;

export const loadApiConfig = (): ApiConfig => loadConfig(apiConfigSchema);
