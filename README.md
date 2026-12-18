# Alexandria

English | [简体中文](README.zh-CN.md) | [日本語](README.ja.md) | [ไทย](README.th-TH.md) | [Tiếng Việt](README.vi-VN.md)

Alexandria is a Slack-first AI teammate for creator and brand operations. Give it a goal in a thread, connect the sources it needs, and review its work with your team.

[Get started](docs/getting-started.md) · [Connect Slack](docs/messaging-apps.md#slack) · [Run locally](#local-development-source-checkout) · [Troubleshoot](docs/troubleshooting.md)

## From a brief to a decision

> Find five creators for the next campaign. Show the evidence behind each pick, flag missing data, and wait for review before outreach.

Each [space](docs/spaces.md) keeps its own brand definitions, connected accounts and shared work.
Connect [Slack](docs/messaging-apps.md#slack) and the [tools](docs/integrations.md) your team uses.
Start with a brief like the one above, then use [approvals](docs/approvals.md) to control which actions
need a person’s decision. Use [routines](docs/routines.md) to revisit recurring work.

## Local development (source checkout)

Use Node.js 24.24+ on the 24.x line or Node.js 26.15+, pnpm 12 and Docker.

```bash
git clone https://github.com/anvil-studios-mvp/andria-v2.git
cd andria-v2
cp .env.example .env
```

Generate two passwords with separate calls to `openssl rand -hex 16`. Set `POSTGRES_PASSWORD`
and `POSTGRES_APP_PASSWORD` and copy each into the corresponding placeholder in
`DATABASE_MIGRATION_URL` and `DATABASE_URL`. Keep the [database roles](docs/self-host-configuration.md#database-roles) separate.

Generate independent values with `openssl rand -hex 32` for `BETTER_AUTH_SECRET`, `ENCRYPTION_KEY`,
`SCREEN_PROXY_SECRET` and `SANDBOX_SUPERVISOR_TOKEN`. With Docker Desktop, set
`SANDBOX_CONTROL_VIA_LOOPBACK=true`.

```bash
pnpm install --frozen-lockfile
pnpm sandbox:build
NODE_ENV=development pnpm dev
```

Open the URL printed by the dev server. Connect a [model provider](docs/models.md) and
[set up your first bot](docs/getting-started.md).

## Deployment and clients

For a source deployment, follow the [Railway guide](infra/railway/README.md). The
[self-hosting guide](docs/self-host.md) and [Render guide](infra/render/README.md) cover
image-based deployments. Check that the image tag you plan to use has been published first.

Connect to your deployment from the [CLI](apps/cli/README.md), [desktop app](docs/desktop-app.md)
or [mobile app](docs/mobile-app.md). To add tools, start with the [plugin examples](examples/plugins/README.md).

## Working on Alexandria

The [web client](apps/web), [API](apps/api) and [background worker](apps/worker) share
[agent logic](packages/core) and [contracts](packages/contracts). See the
[contribution guide](CONTRIBUTING.md) for checks and the [security policy](SECURITY.md)
for private reporting. For help with a deployment, send your operator a
[diagnostic summary](docs/troubleshooting.md#what-to-send-when-asking-for-help).

## License

Alexandria is distributed under the [Apache License 2.0](LICENSE). See the
[project origin and third-party notices](NOTICE).
