import { buildSkillMd } from "@alexandria/core";

const ALEXANDRIA_DOCS: ReadonlyArray<readonly [topics: string, url: string]> = [
  [
    "Getting started, first bot, what Alexandria does",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/getting-started.md",
  ],
  [
    "Creating bots, chatting, bot settings, sidebar, search",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/bots-and-chats.md",
  ],
  [
    "Importing an OpenClaw, Hermes, Grok Bot or ChatGPT agent",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/import-an-agent.md",
  ],
  [
    "Connecting apps and integrations (Gmail, GitHub, MCP tools)",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/integrations.md",
  ],
  [
    "Slack, Telegram, WhatsApp and other chat apps",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/messaging-apps.md",
  ],
  [
    "Routines, schedules and triggers",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/routines.md",
  ],
  [
    "The bot's computer, files, using your own computer",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/computer.md",
  ],
  ["Memory", "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/memory.md"],
  ["Skills", "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/skills.md"],
  [
    "Approvals, Allow and Block lists",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/approvals.md",
  ],
  [
    "Group chats, bots working together, subagents",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/groups.md",
  ],
  [
    "Voice, calls, spoken replies",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/voice-and-calls.md",
  ],
  [
    "Models, providers, API keys, fallbacks, usage",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/models.md",
  ],
  ["Spaces", "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/spaces.md"],
  [
    "Saved credentials and website logins",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/bot-secrets.md",
  ],
  [
    "Account, preferences, data export, credits, plans, billing",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/account.md",
  ],
  [
    "Desktop app",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/desktop-app.md",
  ],
  [
    "Mobile app",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/mobile-app.md",
  ],
  [
    "Bots that create and manage bots",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/fleet-management.md",
  ],
  [
    "Building a plugin",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/build-a-plugin.md",
  ],
  [
    "Self-hosting",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/self-host.md",
  ],
  [
    "Self-hosted server configuration",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/docs/self-host-configuration.md",
  ],
  [
    "Release notes, what changed in each version",
    "https://raw.githubusercontent.com/anvil-studios-mvp/andria-v2/main/CHANGELOG.md",
  ],
];

/** Fixed URLs, so fetching one can't carry anything out of a run. */
export const ALEXANDRIA_DOCS_URLS = ALEXANDRIA_DOCS.map(([, url]) => url);

/**
 * Built-in Agent Skills (SKILL.md recipes) available to every user.
 * Only generic how-tos; no account-specific content.
 * Descriptions show in the / picker (truncated at 72) and inject every turn in the skills catalog.
 */
const SKILLS: Array<{ name: string; description: string; body: string }> = [
  {
    name: "Grill Me",
    description: "Interview me relentlessly about a plan or design until we align.",
    body: `Interview the user relentlessly about every aspect of their plan or design until you reach a shared understanding. Walk down each branch of the decision tree, resolving dependencies between decisions one by one. For each question, provide your recommended answer.

Ask one question at a time.

If a question can be answered by exploring the codebase or available context, explore it instead of asking.`,
  },
  {
    name: "Alexandria",
    description: "Using Alexandria with chat apps, computers, billing and hosting",
    body: `Answer questions about Alexandria itself from its docs. Fetch the matching page with web_fetch before answering, then answer briefly in your own words and link the page. If fetching fails or is unavailable, answer only what this index says and link the page. Never invent menus, buttons, or steps the page doesn't show. Account-specific facts (credit balance, plan, usage) aren't in the docs: point to the screen that shows them.

${ALEXANDRIA_DOCS.map(([topics, url]) => `- ${topics}: ${url}`).join("\n")}

In the release notes, entries under Unreleased are not in a release yet, and a self-hosted server may run an older release than the newest one listed.

Alexandria is open source; its code is at github.com/anvil-studios-mvp/andria-v2.`,
  },
];

export const BUILTIN_AGENT_SKILLS: Array<{
  name: string;
  description: string;
  content: string;
}> = SKILLS.map(({ name, description, body }) => ({
  name,
  description,
  content: buildSkillMd({ name, description, body }),
}));
