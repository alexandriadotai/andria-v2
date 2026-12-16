export const areas = [
  {
    area: "Messaging",
    features: [
      {
        id: "slack-turn",
        name: "Replay a warehouse question",
        api: ["apps/api/src/messaging/messaging-webhook.ts"],
        worker: ["apps/worker/src/index.ts"],
        slack: [
          "packages/adapters/src/messaging/chat-sdk-surface.ts",
          "packages/core/src/messaging/messaging.prompt.ts",
          "packages/adapters/src/warehouse/brand-warehouse-tools.ts",
          "packages/adapters/src/providers/messaging/slack/slack-messaging.ts",
          "packages/adapters/src/providers/messaging/slack/slack-charts.ts",
        ],
        verify: "pnpm verify:slack-turn",
      },
    ],
  },
  {
    area: "Sign-in and account",
    features: [
      {
        id: "sign-in-password",
        name: "Sign in with email and password",
        web: ["/sign-in", "/sign-in/email"],
      },
      {
        id: "phone-server-pairing",
        name: "Pair a phone with a desktop-hosted server",
        web: ["components/computers/PhonePairingSettings.tsx"],
      },
      {
        id: "sign-in-other",
        name: "Sign in with a social account, passkey or single sign-on",
        web: ["components/account/SocialSignInButtons.tsx", "components/account/PasskeySignIn.tsx"],
      },
      {
        id: "sign-up",
        name: "Create an account",
        web: ["/sign-up", "/sign-up/email"],
      },
      {
        id: "password-reset",
        name: "Reset a forgotten password",
        web: ["/forgot-password", "/reset-password"],
      },
      {
        id: "onboarding",
        name: "Onboarding and signup survey",
        web: ["/onboarding/:step?"],
      },
      {
        id: "invites",
        name: "Accept an invitation or redeem a code",
        web: ["/invite/:token", "/join/:invitationId", "/redeem/:code?"],
      },
      {
        id: "referral",
        name: "Share a referral link",
        web: ["components/spaces/InviteDialog.tsx"],
      },
    ],
  },
  {
    area: "Chat list and Spaces",
    features: [
      {
        id: "chat-list",
        name: "Chats of a Space, pinned then newest, kept live",
        web: ["/app"],
      },
      {
        id: "unread",
        name: "Unread and working markers",
        web: ["/app"],
      },
      {
        id: "chat-organize",
        name: "Pin, snooze, archive and sections in the chat list",
        web: ["pages/shell/chat/chat-context-menu.tsx", "pages/shell/sidebar/snoozed-chats.tsx"],
      },
      {
        id: "switch-space",
        name: "Switch Space",
        web: ["/app"],
      },
      {
        id: "spaces-manage",
        name: "Create and manage Spaces",
        web: ["settings:spaces"],
      },
      {
        id: "search",
        name: "Search chats and messages",
        web: ["pages/shell/sidebar/use-sidebar-search.ts", "pages/shell/chat/chat-find-bar.tsx"],
      },
      {
        id: "command-menu",
        name: "Command menu",
        web: ["pages/shell/command-palette.tsx"],
      },
    ],
  },
  {
    area: "Chat",
    features: [
      {
        id: "transcript",
        name: "Transcript kept live, with day stamps",
        web: ["/app/:botId"],
      },
      {
        id: "older-messages",
        name: "Load earlier messages",
        web: ["/app/:botId"],
      },
      {
        id: "markdown",
        name: "Markdown, code and tables in replies",
        web: ["/app/:botId"],
      },
      {
        id: "send",
        name: "Send a message",
        web: ["/app/:botId"],
      },
      {
        id: "stop",
        name: "Stop a run",
        web: ["/app/:botId"],
      },
      {
        id: "asks",
        name: "Questions and approvals",
        web: ["/app/:botId"],
      },
      {
        id: "team-chat-asks",
        name: "Answer what a team-chat conversation's run waits on",
        web: ["/app/c/:conversationId"],
      },
      {
        id: "tool-steps",
        name: "Tool steps behind a reply",
        web: ["/app/:botId"],
      },
      {
        id: "failed-run",
        name: "Failed run and retry",
        web: ["/app/:botId"],
      },
      {
        id: "attachments",
        name: "Attach files and pictures",
        web: ["/app/:botId"],
      },
      {
        id: "pictures-files",
        name: "Pictures and files in the transcript",
        web: ["/app/:botId", "pages/shell/chat/image-gallery.tsx"],
      },
      {
        id: "skip-image",
        name: "Keep a sent image in chat while skipping it in later model turns",
        web: ["pages/shell/chat/message-hover-actions.tsx"],
      },
      {
        id: "inline-video",
        name: "Preview and play MP4 attachments in the transcript",
        web: ["pages/shell/chat/message-view.tsx", "components/messages/ArtifactFileCard.tsx"],
      },
      {
        id: "rich-cards",
        name: "Rich cards: charts, products, apps, helpers, pages",
        web: ["pages/shell/chat/message-cards.tsx", "pages/shell/chat/message-view.tsx"],
      },
      {
        id: "message-actions",
        name: "Copy, reply, quote selected text, react and read aloud on a message",
        web: [
          "pages/shell/chat/message-hover-actions.tsx",
          "pages/shell/chat/quote-selection-button.tsx",
        ],
      },
      {
        id: "message-pins",
        name: "Pin messages and jump to them in a chat",
        web: ["pages/shell/chat/message-pins.tsx"],
      },
      {
        id: "chat-model",
        name: "Pick the model for a chat",
        web: ["pages/shell/composer/composer-model-picker.tsx"],
      },
      {
        id: "clear-export",
        name: "Clear or export a conversation",
        web: ["panel:settings"],
      },
    ],
  },
  {
    area: "Bots",
    features: [
      {
        id: "new-bot",
        name: "Create a bot",
        web: ["pages/shell/bots/create-bot-dialog.tsx"],
      },
      {
        id: "bot-profile",
        name: "Bot name, avatar and email address",
        web: ["panel:settings"],
      },
      {
        id: "bot-instructions",
        name: "Bot instructions",
        web: ["panel:settings"],
      },
      {
        id: "bot-model",
        name: "Bot model",
        web: ["panel:settings"],
      },
      {
        id: "bot-options",
        name: "Bot switches: notifications, own computer, brief updates, read aloud, check-ins, other bots",
        web: ["panel:settings"],
      },
      {
        id: "bot-knowledge",
        name: "Bot knowledge, description, tools and scratchpad",
        web: ["panel:settings"],
      },
      {
        id: "bot-archive",
        name: "Archive or delete a bot",
        web: ["panel:settings"],
      },
      {
        id: "archived-bots",
        name: "Browse and restore archived bots",
        web: ["pages/shell/sidebar/archived-chats.tsx"],
      },
      {
        id: "bot-conversations",
        name: "Conversations between bots",
        web: ["pages/settings/PeerMessagesOverlay.tsx"],
      },
    ],
  },
  {
    area: "Groups",
    features: [
      {
        id: "group-chat",
        name: "Group chat with each bot named",
        web: ["/app/g/:groupId"],
      },
      {
        id: "mentions",
        name: "Mention a bot in the composer",
        web: ["pages/shell/composer/composer-mentions.tsx"],
      },
      {
        id: "group-manage",
        name: "Create a group and change its members",
        web: ["panel:create-group", "panel:group-settings"],
      },
    ],
  },
  {
    area: "Computer",
    features: [
      {
        id: "computer-panel",
        name: "See a bot's computer and wake or stop it",
        web: ["pages/shell/computers/computer-panel.tsx"],
      },
      {
        id: "computer-settings",
        name: "Computer settings and devices",
        web: ["settings:computer", "COMPUTER_SIGN_IN_CALLBACK_PATH"],
      },
    ],
  },
  {
    area: "Routines",
    features: [
      {
        id: "routine-list",
        name: "A bot's routines",
        web: ["panel:routines"],
      },
      {
        id: "routine-editor",
        name: "Create and edit a routine",
        web: ["panel:routine"],
      },
      {
        id: "routine-runs",
        name: "Routine run history",
        web: ["pages/routines/RoutineRunHistory.tsx"],
      },
    ],
  },
  {
    area: "Pages and files",
    features: [
      {
        id: "pages",
        name: "A bot's pages",
        web: [
          "panel:pages",
          "/page/:pageId",
          "/page/:pageId/email",
          "/page/:pageId/print",
          "/page/:pageId/print/email",
        ],
      },
      {
        id: "page-sharing",
        name: "Share, review and open shared pages",
        web: ["/p/:slugToken", "/review/:pageId?"],
      },
      {
        id: "artifacts",
        name: "Files a bot made",
        web: ["/app/artifacts", "/app/artifacts/:artifactId"],
      },
      {
        id: "board",
        name: "Board",
        web: ["/app/board"],
      },
    ],
  },
  {
    area: "Voice, calls and meetings",
    features: [
      {
        id: "dictation",
        name: "Dictate a message",
        web: ["pages/shell/composer/hold-to-talk.tsx"],
      },
      {
        id: "calls",
        name: "Call a bot",
        web: ["components/call/CallWindow.tsx"],
      },
      {
        id: "meetings",
        name: "Meetings, calendar and transcripts",
        web: ["pages/shell/meetings/meetings-dialog.tsx"],
      },
      {
        id: "voice-settings",
        name: "Voice settings",
        web: ["settings:voice"],
      },
    ],
  },
  {
    area: "Apps and tools",
    features: [
      {
        id: "connect-apps",
        name: "Connect and disconnect apps",
        web: ["overlay:integrations", "/integrations/setup"],
      },
      {
        id: "tool-servers",
        name: "Tool servers, plugins and tool sources",
        web: ["overlay:mcp", "/admin/plugins"],
      },
      {
        id: "skills",
        name: "Skills",
        web: ["overlay:skills"],
      },
      {
        id: "bot-templates",
        name: "Bot templates",
        web: ["overlay:templates"],
      },
      {
        id: "bot-template-sharing",
        name: "Share a bot as a template",
        web: ["components/bot-templates/share-bot-template-dialog.tsx", "/admin/templates"],
      },
      {
        id: "agent-import",
        name: "Import an agent from elsewhere",
        web: ["overlay:import"],
      },
      {
        id: "oauth-returns",
        name: "Sign-in returns for tool servers and messaging installs",
        web: ["MCP_OAUTH_CALLBACK_PATH", "BOT_MCP_CONSENT_PATH", "SLACK_INSTALL_CALLBACK_PATH"],
      },
    ],
  },
  {
    area: "Settings",
    features: [
      {
        id: "account",
        name: "Account: name, password, passkeys, data",
        web: ["settings:general", "API_KEYS_PAGE_PATH"],
      },
      {
        id: "preferences",
        name: "Appearance, language and chat preferences",
        web: ["settings:general"],
      },
      {
        id: "space-settings",
        name: "Space settings and members",
        web: ["settings:space"],
      },
      {
        id: "models",
        name: "Models and model connections",
        web: ["settings:models"],
      },
      {
        id: "memory",
        name: "Memory",
        web: ["settings:memory"],
      },
      {
        id: "approvals",
        name: "Approval rules",
        web: ["settings:confirmations"],
      },
      {
        id: "vault",
        name: "Vault",
        web: ["settings:vault"],
      },
      {
        id: "messaging",
        name: "Messaging apps",
        web: ["settings:messaging"],
      },
      {
        id: "labs",
        name: "Labs",
        web: ["settings:labs"],
      },
    ],
  },
  {
    area: "Organization and billing",
    features: [
      {
        id: "usage",
        name: "Usage",
        web: ["settings:usage"],
      },
      {
        id: "billing",
        name: "Plans and billing",
        web: ["settings:billing", "pages/auth/Paywall.tsx"],
      },
      {
        id: "wallet",
        name: "Wallet and spending limit",
        web: ["settings:wallet"],
      },
      {
        id: "organization",
        name: "Organization and its members",
        web: ["settings:organization"],
      },
      {
        id: "admin",
        name: "Server admin access",
        web: ["/admin", "/admin/access", "/admin/defaults"],
      },
    ],
  },
  {
    area: "Platform",
    features: [
      {
        id: "notifications",
        name: "Notifications",
        web: ["pages/shell/use-browser-notifications.ts"],
      },
      {
        id: "keyboard-shortcuts",
        name: "Keyboard shortcuts",
        web: ["pages/shell/keyboard-shortcuts-dialog.tsx"],
      },
      {
        id: "links",
        name: "Open links into the app",
        web: ["/app/x/:linkId"],
      },
      {
        id: "client-updates",
        name: "Client updates",
        web: ["settings:updates"],
      },
      {
        id: "public-pages",
        name: "Public pages",
        web: ["/", "*"],
      },
    ],
  },
  {
    area: "Workspace",
    features: [
      {
        id: "app-mail",
        name: "mail",
        web: ["/app/mail"],
      },
      {
        id: "app-calendar",
        name: "calendar",
        web: ["/app/calendar"],
      },
      {
        id: "app-collections",
        name: "collections",
        web: ["/app/collections", "/app/collections/:collectionId"],
      },
    ],
  },
];
