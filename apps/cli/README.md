# Alexandria CLI

Chat with your [Alexandria](https://github.com/anvil-studios-mvp/andria-v2) bots and delegate tasks from a terminal or script.

## Install

Use the [Alexandria source checkout](https://github.com/anvil-studios-mvp/andria-v2#local-development-source-checkout). From the repository root, build the CLI and install the local bundle.

```sh
pnpm install --frozen-lockfile
pnpm --filter @alexandria/cli build
npm install --global ./apps/cli/dist
```

## Connect to Alexandria

In Alexandria, open **Settings → API keys** and create a key. Run `alexandria login`
and enter your Alexandria server URL and API key when prompted.

```sh
alexandria login
alexandria bots
```

## Chat and delegate tasks

Use a bot's exact name or the ID shown by `alexandria bots`. The examples use a bot
named `Research`.

```sh
alexandria chat Research "Summarize this week's release notes"
alexandria task create Research "Compare these three vendors and report back"
alexandria task get TASK_ID
alexandria task wait TASK_ID
alexandria task send TASK_ID "Include pricing in the comparison"
```

Replace `TASK_ID` with the ID printed by `alexandria task create`. Add `--wait` to
`task create` or `task send` to wait in the same command. Add `--json` to bot,
chat, or task commands for machine-readable output. For scripts, set
`ALEXANDRIA_URL` and `ALEXANDRIA_API_KEY` to override the saved login.

Run `alexandria --help` for command options. See the
[Alexandria API documentation](https://github.com/anvil-studios-mvp/andria-v2/blob/main/docs/bot-api.md)
for more on authentication, tasks, and callbacks.
