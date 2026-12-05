# Deploying Kerby

Kerby runs as one install per project: one tenant, one owner (ADR [0024](adr/0024-self-hosted-single-tenant.md)). An
install is two images CI publishes on every merge to `main`, plus a Postgres and a bucket of its own:

| Container     | Image                                  | Runs                                                                                | Port                             |
| ------------- | -------------------------------------- | ----------------------------------------------------------------------------------- | -------------------------------- |
| `kerby`       | `ghcr.io/samchristensen/kerby`         | the launcher, which starts control, then api, worker and dispatcher (`KERBY_ROLES`) | 8080, the api                    |
| `console`     | `ghcr.io/samchristensen/kerby-console` | the console, optional: sign in as the configured admin                              | 3000                             |
| Postgres      | Postgres 18 with pgvector              | the control database, the tenant's database, the template it was copied from        | 5432, never shared with your app |
| S3-compatible | a Railway bucket, or RustFS locally    | message bodies and traces under `t/<tenantId>/`                                     |                                  |

Tags: `main` (the newest merge) and `sha-<commit>` (pin one), each for `linux/amd64` and `linux/arm64`. On start, control migrates every database, makes the
tenant if there is none, and keeps the configured API key and console admin as config says; the other processes start
once it is ready. Upgrading is pulling a newer image and restarting: code tolerates the schema one release back, so a
second `KERBY_ROLES=worker` container may run the old image for a minute.

## Deploying with an agent

Give the agent these two URLs. They are raw Markdown (no page to render) and stable; `main` is the newest merge, so put a
tag or commit in its place to pin the docs to the version you run:

- this guide: <https://raw.githubusercontent.com/samchristensen/kerby/main/docs/deploy.md>
- the application that will call Kerby:
  <https://raw.githubusercontent.com/samchristensen/kerby/main/packages/sdk/INTEGRATION.md> (the npm package
  `@samchristensen/kerby-sdk` ships the same file)

An agent should settle three things with you, then follow the sections below in order:

1. **Where it runs**: Compose beside your project, or a Railway project.
2. **A model provider.** Kerby holds no model key. `DEFAULT_MODEL` is `<provider>/<model>`; the provider's key goes in with
   `PUT /v1/model-keys/<provider>` or in the console. Until it does, creating a conversation fails with
   `no model key for provider "<provider>"`. Behind a gateway that holds the key, set [`PROVIDERS`](#providers) instead.
3. **The console**: optional; it needs an admin email and password.

It is done when `GET /healthz` on the api answers `{"ok":true}`, `GET /v1/conversations` with the API key answers 200 (a
wrong key, 401), and the application's SDK call completes a turn (the checklist ending INTEGRATION.md).

## Secrets and settings

The two values to generate: `make secrets-key` (in a clone of this repository) prints them, and without a clone `openssl`
makes the same:

```sh
echo "KERBY_SECRET_KEY=$(openssl rand -base64 32)"
echo "KERBY_API_KEY=kb_$(openssl rand -hex 6)_$(openssl rand -base64 32 | tr '+/' '-_' | tr -d '=\n')"
```

What they are:

- **`KERBY_SECRET_KEY`** (32 bytes, base64): every other key derives from it (the sealed model keys and tool credentials,
  the tenant database password's seal, the webhook signing secrets' seal, the limited roles' passwords). Keep a copy
  outside the host: without it, a restored database opens none of its model keys or credentials. It cannot be rotated
  yet (plan 0007, "Not in this plan").
- **`KERBY_API_KEY`** (`kb_<id>_<secret>`): the tenant's key with every scope, made by control at start. Your application
  uses the same value. Change it and restart: the new key works and the old one is revoked. A key revoked in the
  console comes back at the next start, since config holds it.

| Variable                                                                            | On             | What                                                                                                                                 |
| ----------------------------------------------------------------------------------- | -------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| `KERBY_SECRET_KEY`                                                                  | kerby, console | above                                                                                                                                |
| `DATABASE_URL`                                                                      | kerby, console | Kerby's own Postgres as its superuser; its database is the control database. The processes connect as limited roles derived from it. |
| `KERBY_API_KEY`                                                                     | kerby          | above; or leave it unset and make keys in the console                                                                                |
| `KERBY_ADMIN_EMAIL`, `KERBY_ADMIN_PASSWORD`                                         | kerby          | the console's one account; a changed password replaces the old, a changed email replaces the account                                 |
| `S3_ENDPOINT`, `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`, `S3_REGION` | kerby          | the bucket; control creates it if missing                                                                                            |
| `DEFAULT_MODEL`                                                                     | kerby          | `<provider>/<model>` for a conversation that names none; add the provider's key in the console or `PUT /v1/model-keys/<provider>`    |
| `EGRESS_ALLOWED_HOSTS`, `ALLOW_LOCAL_DESTINATIONS`                                  | kerby          | your own private services, below                                                                                                     |
| `PROVIDERS`                                                                         | kerby, console | [Providers](#providers): base URLs moved to a stand-in or gateway, and `auth: "none"` for one that holds the key                     |
| `EXPERIENCE_APPROVAL`                                                               | kerby          | `human` (default) or `auto`: whether a person accepts each lesson the curator records, for the tenant control makes (ADR 0028)       |
| `HOST`, `PORT`                                                                      | kerby          | where the api listens (8080); `::` on Railway, whose private network is IPv6                                                         |
| `TRUST_PROXY`                                                                       | kerby, console | `true` behind Railway's edge, so the failed sign-in and request limits count the client's address                                    |
| `API_URL`, `API_PUBLIC_URL`, `PUBLIC_URL`                                           | console        | the api inside the network, the api's public address (shown in the quickstart), the console's own address                            |
| `SECURE_COOKIES`                                                                    | console        | `false` where the console is served over plain http (default `true`: the session cookie is `Secure`)                                 |
| `CONSOLE_PUBLIC_URL`                                                                | kerby          | the console's `PUBLIC_URL`: tool servers connected with OAuth redirect there (ADR 0022)                                              |
| `ALERT_WEBHOOK_URL`                                                                 | kerby          | [Alerts](#alerts)                                                                                                                    |
| `KERBY_ROLES`                                                                       | kerby          | a subset of `control,api,worker,dispatcher` (default all), [one per container](#running-the-roles-separately); one `control` only.   |

Every other setting a service reads (`ARCHITECTURE.md`, each `services/*/src/config`) may be set on `kerby` too; the
launcher passes the environment through and overrides only what it derives. Files under `KERBY_SECRETS_DIR` (or
`/run/secrets`) work for any of them.

## Beside a project, with Compose

The repository's `compose.yaml` is the development stack (`make up`). In another project, add Kerby from the images (a pull
that is denied means the package is private: `docker login ghcr.io` with a token holding `read:packages`):

```yaml
services:
  kerby-postgres:
    image: pgvector/pgvector:0.8.7-pg18-trixie
    environment: { POSTGRES_PASSWORD: change-me, POSTGRES_DB: kerby }
    volumes: [kerby-pgdata:/var/lib/postgresql]
    healthcheck:
      { test: ["CMD-SHELL", "pg_isready -U postgres -d kerby"], interval: 3s, retries: 20 }
  kerby-s3:
    image: rustfs/rustfs:1.0.6
    command: ["/data"]
    environment: { RUSTFS_ACCESS_KEY: kerby, RUSTFS_SECRET_KEY: change-me-too }
    volumes: [kerby-s3data:/data]
  kerby:
    image: ghcr.io/samchristensen/kerby:main
    restart: unless-stopped
    environment:
      KERBY_SECRET_KEY: ${KERBY_SECRET_KEY}
      KERBY_API_KEY: ${KERBY_API_KEY}
      DATABASE_URL: postgres://postgres:change-me@kerby-postgres:5432/kerby
      S3_ENDPOINT: http://kerby-s3:9000
      S3_BUCKET: kerby
      S3_ACCESS_KEY_ID: kerby
      S3_SECRET_ACCESS_KEY: change-me-too
      DEFAULT_MODEL: anthropic/claude-sonnet-4-5
      # Tools and webhooks served by this project (below).
      EGRESS_ALLOWED_HOSTS: app
      ALLOW_LOCAL_DESTINATIONS: "true"
    depends_on:
      kerby-postgres: { condition: service_healthy }
      kerby-s3: { condition: service_started }
volumes:
  kerby-pgdata:
  kerby-s3data:
```

The application installs the SDK (`npm install @samchristensen/kerby-sdk`) and calls `http://kerby:8080` with
`KERBY_API_KEY` (`new Kerby({ apiKey, baseUrl })`; its guide is `packages/sdk/INTEGRATION.md`).

The console is optional. Merge this into the file above: the admin it signs in as and its address on `kerby`, and the
service from its image:

```yaml
services:
  kerby:
    environment:
      KERBY_ADMIN_EMAIL: you@example.com
      KERBY_ADMIN_PASSWORD: ${KERBY_ADMIN_PASSWORD}
      CONSOLE_PUBLIC_URL: http://127.0.0.1:3000
  console:
    image: ghcr.io/samchristensen/kerby-console:main
    restart: unless-stopped
    environment:
      KERBY_SECRET_KEY: ${KERBY_SECRET_KEY}
      DATABASE_URL: postgres://postgres:change-me@kerby-postgres:5432/kerby
      API_URL: http://kerby:8080
      API_PUBLIC_URL: http://kerby:8080
      PUBLIC_URL: http://127.0.0.1:3000
      SECURE_COOKIES: "false" # plain http; behind TLS leave it unset
    ports: ["127.0.0.1:3000:3000"]
    depends_on: { kerby: { condition: service_healthy } }
```

## Running the roles separately

The `kerby` image starts any non-empty subset of its four processes, picked by `KERBY_ROLES` (`control`, `api`, `worker`,
`dispatcher`; all four by default). One role per container lets each scale on its own. These services replace `kerby` in
the first snippet (control alone reads `KERBY_API_KEY`); the application then calls `http://api:8080`:

```yaml
x-kerby: &kerby
  image: ghcr.io/samchristensen/kerby:main
  restart: unless-stopped # required, see below
  depends_on:
    kerby-postgres: { condition: service_healthy }
    kerby-s3: { condition: service_started }
x-env: &env
  KERBY_SECRET_KEY: ${KERBY_SECRET_KEY}
  DATABASE_URL: postgres://postgres:change-me@kerby-postgres:5432/kerby
  S3_ENDPOINT: http://kerby-s3:9000
  S3_BUCKET: kerby
  S3_ACCESS_KEY_ID: kerby
  S3_SECRET_ACCESS_KEY: change-me-too
  DEFAULT_MODEL: anthropic/claude-sonnet-4-5
  EGRESS_ALLOWED_HOSTS: app
  ALLOW_LOCAL_DESTINATIONS: "true"
services:
  control:
    {
      <<: *kerby,
      environment: { <<: *env, KERBY_ROLES: control, KERBY_API_KEY: "${KERBY_API_KEY}" },
    }
  api: { <<: *kerby, environment: { <<: *env, KERBY_ROLES: api } }
  worker: { <<: *kerby, environment: { <<: *env, KERBY_ROLES: worker } }
  dispatcher: { <<: *kerby, environment: { <<: *env, KERBY_ROLES: dispatcher } }
```

Scale it with `docker compose up -d --scale worker=3 --scale api=2 --scale dispatcher=2`. This layout ran from the
published image (1 control, 2 api, 3 and then 9 workers, 2 dispatchers; a turn and a signed webhook went through it). What
to know:

- **Exactly one `control`.** It migrates the databases and makes the tenant and the limited database roles (`kerby_app`)
  the other roles connect as.
- **A restart policy is required.** Only a container that runs control waits for it. A role that starts first fails with
  `password authentication failed for user "kerby_app"`, exits, and is up after its restart (observed: the dispatcher,
  once). `restart: unless-stopped` does it here; Railway's restart on failure does it there.
- **Only the api has a port.** Control's, the worker's and the dispatcher's health endpoints answer inside their own
  containers, which the image's `HEALTHCHECK` asks; a platform's HTTP healthcheck path belongs on the api alone.
- **The ceiling is Postgres connections, not processes.** The tenant's database role may hold 20, a constant, and tenant
  connections open on demand: on one tenant, 3 of 20 with 9 idle workers, and 12 right after a turn with 2 api, 3 workers
  and 2 dispatchers up. By the budget under [Postgres](#postgres) the role runs out at roughly ten busy processes (not
  tested at the limit); making the limit a setting is [tech debt](plans/tech-debt.md).
- **Api replicas count separately:** request and failed-sign-in limits are per process ([tech debt](plans/tech-debt.md)).

## Inside a Railway project

Add to the application's project (the dashboard, or `railway add`):

1. **Postgres** for Kerby alone, image `ghcr.io/railwayapp-templates/postgres-ssl:18` (it ships pgvector), named
   `kerby-postgres`. Turn on its volume's backups (Backups, below).
2. **A bucket**, named `kerby-bucket`.
3. **`kerby`**, from the image `ghcr.io/samchristensen/kerby:main` (private packages: give the service a GHCR token with
   `read:packages` under its registry credentials), or from this repository with `RAILWAY_DOCKERFILE_PATH=services/kerby/Dockerfile`.
   Healthcheck path `/healthz`. Variables:

   ```
   KERBY_SECRET_KEY=<make secrets-key>
   KERBY_API_KEY=<make secrets-key>
   DATABASE_URL=${{kerby-postgres.DATABASE_URL}}
   S3_ENDPOINT=${{kerby-bucket.ENDPOINT}}
   S3_REGION=${{kerby-bucket.REGION}}
   S3_BUCKET=${{kerby-bucket.BUCKET}}
   S3_ACCESS_KEY_ID=${{kerby-bucket.ACCESS_KEY_ID}}
   S3_SECRET_ACCESS_KEY=${{kerby-bucket.SECRET_ACCESS_KEY}}
   HOST=::
   PORT=8080
   TRUST_PROXY=true
   DEFAULT_MODEL=anthropic/claude-sonnet-4-5
   EGRESS_ALLOWED_HOSTS=app.railway.internal
   ALLOW_LOCAL_DESTINATIONS=true
   ```

   No public domain unless something outside the project calls Kerby: the application reaches it at
   `http://kerby.railway.internal:8080` with `KERBY_API_KEY=${{kerby.KERBY_API_KEY}}`.
4. **`console`** (optional), from `ghcr.io/samchristensen/kerby-console:main` (or `RAILWAY_DOCKERFILE_PATH=services/console/Dockerfile`),
   with a public domain:

   ```
   KERBY_SECRET_KEY=${{kerby.KERBY_SECRET_KEY}}
   DATABASE_URL=${{kerby-postgres.DATABASE_URL}}
   API_URL=http://kerby.railway.internal:8080
   API_PUBLIC_URL=http://kerby.railway.internal:8080
   PUBLIC_URL=https://${{console.RAILWAY_PUBLIC_DOMAIN}}
   TRUST_PROXY=true
   PORT=3000
   ```

   and on `kerby`: `KERBY_ADMIN_EMAIL`, `KERBY_ADMIN_PASSWORD`, `CONSOLE_PUBLIC_URL=https://${{console.RAILWAY_PUBLIC_DOMAIN}}`.

More workers, or any role alone: another service from the same image with `KERBY_ROLES=worker` (or `api`, `dispatcher`)
and the same variables; see [Running the roles separately](#running-the-roles-separately). Only the api has a port, so give
only it a healthcheck path.

## Providers

Kerby knows its model providers from a built-in catalog ([ADR 0029](adr/0029-provider-catalog.md)): each one's base URL
per wire protocol (`openai-chat`, `anthropic`, `google`, `mistral`, `openai-embeddings`, `systemone`), and whether a run
uses the tenant's own key. `PROVIDERS`, JSON, changes built-in providers; give `kerby` and `console` the same value.
Startup fails on an unknown provider or protocol, or a URL that is not http(s).

- Move a provider, keeping the tenant's key (a stand-in, a proxy): base URLs replace the ones they name.

  ```json
  { "typesafe": { "baseUrls": { "systemone": "http://typesafe-stand-in:9000" } } }
  ```

- A gateway that holds the key (exe.dev's LLM integration, a corporate proxy): `"auth": "none"`. No key is stored or
  sent, `PUT /v1/model-keys/<provider>` answers 409 `provided_by_install`, and only the protocols named are offered: a
  model on another one (OpenCode's Claude models speak `anthropic`) is refused with that reason when a conversation is
  made.

  ```json
  {
    "opencode": {
      "auth": "none",
      "baseUrls": {
        "openai-chat": "https://llm.int.exe.xyz/opencode/v1",
        "openai-embeddings": "https://llm.int.exe.xyz/opencode/v1"
      }
    }
  }
  ```

  Whoever runs the install pays for every call such a gateway lets through, and anything on the install's network can
  reach it.

`TYPESAFE_BASE_URL`, `OPENCODE_SYSTEMONE_BASE_URL` and `KEYLESS_PROVIDERS` were removed in its favour; set, they fail
startup naming the replacement.

## Your own private services

The egress guard refuses private addresses for every URL the tenant supplies (ADR 0010), and on an install the tenant is
you: name your own services to let them through. `EGRESS_ALLOWED_HOSTS` (comma separated, exact host names) lets a tool
server (MCP) on that host be reached, and OAuth with it use plain http. `ALLOW_LOCAL_DESTINATIONS=true` lets webhook
subscriptions point at plain http and private addresses (`http://app.railway.internal:3000/hooks`). Everything else is
still checked.

## Postgres

- **Connection budget.** With one tenant, a `kerby` container holds at most about 50 connections: the api 13 (the
  tenant's pool of 2, one `LISTEN`, a control pool of 10), the worker 13 (pool, control pool, `LISTEN`), control 15 (pool,
  control pool, cluster admin pool, one while provisioning) and the dispatcher 8; the console 5; an extra worker container
  13. Postgres's default `max_connections` (100) is enough. The tenant's role may hold 20 at once: a constant in
  `packages/db/src/cluster.ts`, not a setting, which control sets again at every start. A `kerby` container uses 9 of them,
  each extra worker container 2.
- **`NOTIFY` is sent outside writing transactions.** Postgres commits every transaction that sent a `NOTIFY` under one
  lock for the whole cluster, held through the commit's WAL flush, so a `NOTIFY` inside a write makes every write flush
  one at a time (measured: 9.2k against 20k inserts a second). A stored message is announced after its commit
  (`announcePersisted`), and live deltas are `NOTIFY`s alone.
- **Idle transactions.** A tenant database session left idle inside a transaction for 60 s is ended by the server
  (`idle_in_transaction_session_timeout`, set by `createTenantDb`), so a stalled process cannot hold a claim's advisory
  lock.
- **PgBouncer** is not used: transaction pooling breaks `LISTEN`, which event streams and the scheduler rely on.
- Control closes the maintenance databases (`postgres`, `template1`) and the tenant template to everyone but the
  superuser: this is why the Postgres is Kerby's alone.
- psql: `make psql` locally; on Railway, `railway connect kerby-postgres`.

## Backups

Two things hold an install's data and one opens it: the Postgres volume (the index, prompts, tools, events, sealed
secrets), the bucket (message bodies and traces) and `KERBY_SECRET_KEY`. Back up all three.

- Railway: the Postgres volume's backups (`railway postgres pitr schedule set --daily --service kerby-postgres`;
  restore with `railway postgres pitr backup restore <id>`); the bucket has no copy of its own, so copy it on a schedule
  (`rclone sync`, any S3 client) if a day's message bodies matter.
- Compose: the two volumes, `pg_dump` of every database (the tenant's is `t_<id>`), or the volumes' files while stopped.

## Alerts

`ALERT_WEBHOOK_URL` on `kerby` posts Kerby's own failures, since a platform cannot alert on log lines:
`alert(kind, fields)` (`@kerby/observability`) writes an error line with `alert: <kind>` and posts it:
`turn failed for good` and `lease lost` (worker), `provisioning failed`, `migration fan-out failed` and
`tenant retention failed` (control). A Slack URL (`hooks.slack.com`) gets `{"text"}`, Discord (`discord.com/api/webhooks`)
`{"content"}`, anything else the alert as JSON (`alert`, `service`, `environment`, `at`, `tenantId`, `fields`,
`suppressed`). One post per kind per process per five minutes; the next counts the ones held back. Posts carry tenant ids
and error names, never content or secrets; a failed post is logged (`alert post failed`) and never breaks the caller.
Unset, alerts are log lines only. Locally, `KERBY_ALERT_WEBHOOK_URL=http://host.docker.internal:<port>/ make up`. On
Railway, add the project's own notifications for crashed and failed deployments too: a crashed process restarts the
`kerby` container, and Railway reports it.

## Logs

Every line is JSON with `tenantId` and never message content; the launcher adds `service` (`control`, `api`, `worker`,
`dispatcher`). `make logs-query` filters the local stack's (`SERVICE=`, `TENANT=`, `LEVEL=warn`, `MSG=`, `SINCE=30m`);
on Railway, the service's log view filters the same fields (`@service:worker`, `@level:error`).

## Do not do

- Do not point `DATABASE_URL` at your application's Postgres: control changes who may connect to its databases.
- Do not lose `KERBY_SECRET_KEY`, or change it on an install with data: everything sealed with the old one stops opening.
- Do not run two containers with `control` in `KERBY_ROLES` against one install.
- Do not run a role in its own container without a restart policy: one that starts before control has made the `kerby_app`
  role exits, and only a restart brings it up.
- Do not count on api replicas sharing their request limits: each process counts its own.
- Do not push a new image's first tag to GHCR by hand: the package is then created without a link to the repository,
  and CI's pushes to it are refused (`denied: permission_denied`). Let CI's `images` job create it.
