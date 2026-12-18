import type { AgentRunRequest } from "@alexandria/adapter-kit";
import { APP_USAGE_TODAY, disabledBuiltinToolSet } from "@alexandria/contracts";
import {
  chatAppConnectNote,
  growthAnalyticsSurfaceNote,
  isAppConnectionFollowUp,
  isCallClientNonce,
  isOwnerStartedRun,
  messagingChannelPrivacyBlock,
  messagingDmSurfaceNote,
  nonOwnerChatPrivacyBlock,
} from "@alexandria/core";
import { bestEffort, getLogger } from "@alexandria/logging";
import { loadGroupContext } from "../../bots/group-handoff.js";
import { USER_CLOUD_AGENT_KEY_PREFIX } from "../../cloud-agents/cloud-agent-factory.js";
import { resolveComputerRunModel } from "../../computers/computer-model-settings.js";
import { grantedPhones } from "../../devices/registry/paired-phones.js";
import { PHONE_APP_USAGE_TOOL } from "../../devices/tools/phone-app-usage.tool-definition.js";
import { approvedModelCreditOffering } from "../../model-credits/offerings.js";
import { resolveDeploymentModel } from "../../models/deployment-model.js";
import {
  memberHoldsUnspentCreditGrant,
  ORGANIZATION_MODEL_CONNECTION_PREFIX,
  selectConfiguredModel,
} from "../../models/model-roles.js";
import {
  findConnectedModelCredential,
  PINNED_PROVIDER_NOT_CONNECTED,
  pinnedModelCredentialError,
} from "../../models/model-selection.js";
import { paymentWalletConnected } from "../../payments/payment-wallets.js";
import { formatBrandBrainContextForWorkspace } from "../../providers/messaging/slack/brand-evidence-telemetry.js";
import { backOffRoutineAfterAccountError } from "../../routines/routine-backoff.js";
import { pauseRoutineAfterRepeatedFailures } from "../../routines/routine-failure-pause.js";
import type { RunExecutorServices, RunHold } from "../lifecycle/run-attempt.js";
import { failRunBeforeTurn } from "../lifecycle/run-lifecycle.js";
import type { UserComputerState } from "../tools/run-tools-user-computer.js";
import {
  hasScreenControl,
  USER_COMPUTER_SHELL_TOOL,
  userComputerOwner,
} from "../tools/run-tools-user-computer.js";
import {
  modelCreditBillingEnabled,
  resolvedModelRunFields,
  runtimeFallbackModel,
} from "../turn/run-model.js";
import { runModelBackups, startRunModel } from "../turn/run-model-start.js";
import { refreshTakeoverContinuePlan } from "../turn/takeover-resume.js";
import type { ThreadHistory } from "./run-assembly-history.js";
import type { ConnectedRun, RunRecords, SavedTurn } from "./run-assembly-records.js";
import type { PreparedRunComputer } from "./run-prepared-computer.js";
import { runReplyMode } from "./run-replies.prompt.js";

export type { PreparedRunComputer } from "./run-prepared-computer.js";
export { prepareRunComputer } from "./run-prepared-computer.js";
export type { SelectedRunTools } from "./run-tool-selection.js";
export { selectRunTools } from "./run-tool-selection.js";
/** Undefined when the run cannot start its model: it was failed instead of starting a turn. */
export async function startTurnModel(
  hold: RunHold,
  parts: { saved: SavedTurn; records: RunRecords },
) {
  const { deps, run, runId, workerId, fence, attempt, secrets: runSecrets } = hold;
  const { pinnedTurnFailure, pinnedTurnModels } = parts.saved;
  const { bot, main, modelChoice, modelLocked, lockedTurnError, overrideCredential, settings } =
    parts.records;
  const runDeployment = deps.deploymentModelConfigured ? resolveDeploymentModel() : null;
  const defaults = {
    settings,
    deployment: runDeployment,
    unspentCreditGrant:
      (await modelCreditBillingEnabled(deps)) &&
      (await memberHoldsUnspentCreditGrant(deps.prisma, run)),
  };
  const runtimeFallback = runtimeFallbackModel(deps.runtime);
  const pinError =
    !pinnedTurnModels &&
    (run.modelPinned || modelLocked) &&
    !(
      (await modelCreditBillingEnabled(deps)) &&
      (modelChoice.modelProvider === runDeployment?.provider ||
        (modelChoice.modelProvider &&
          modelChoice.modelId &&
          approvedModelCreditOffering(modelChoice.modelProvider, modelChoice.modelId)))
    )
      ? pinnedModelCredentialError(modelChoice, overrideCredential)
      : undefined;
  const selected = pinnedTurnModels
    ? {
        provider: pinnedTurnModels.main.provider,
        id: pinnedTurnModels.main.id,
        thinkingLevel: pinnedTurnModels.main.thinkingLevel,
        credential: null,
        connectionId: pinnedTurnModels.main.connectionId,
        fixedPersonalConnection: pinnedTurnModels.main.fixedPersonalConnection,
      }
    : selectConfiguredModel({
        override: modelChoice,
        overrideCredential,
        main,
        hostedProvider: (await modelCreditBillingEnabled(deps))
          ? resolveDeploymentModel().provider
          : undefined,
        defaults,
      });
  const selectedProvider = selected.provider ?? runtimeFallback?.provider;
  const selectedModelId = selected.id ?? runtimeFallback?.id;
  // A missing or refused connection of the user's own fails every scheduled run alike.
  const failRunBeforeModel = async (message: string, accountFailure = false) => {
    const failed = await failRunBeforeTurn(
      deps,
      run,
      bot.name,
      { attemptId: attempt.id, workerId, fence },
      message,
    );
    if (failed && run.trigger === "routine" && run.routineId) {
      const ref = { routineId: run.routineId, userId: run.userId };
      if (accountFailure) await backOffRoutineAfterAccountError(deps, ref);
      // The model setup the user chose cannot start, which only they can change.
      await pauseRoutineAfterRepeatedFailures(deps, {
        ...ref,
        spaceId: run.spaceId,
        botId: run.botId,
      });
    }
  };
  if (pinnedTurnFailure || lockedTurnError) {
    await failRunBeforeModel((pinnedTurnFailure ?? lockedTurnError)!, !lockedTurnError);
    return;
  }
  if (pinError) {
    await failRunBeforeModel(pinError, pinError === PINNED_PROVIDER_NOT_CONNECTED);
    return;
  }
  if (
    !pinnedTurnModels &&
    (run.modelPinned || modelLocked) &&
    (selected.provider !== modelChoice.modelProvider || selected.id !== modelChoice.modelId)
  ) {
    await failRunBeforeModel(PINNED_PROVIDER_NOT_CONNECTED, true);
    return;
  }
  const scripted = deps.runtime.describe().capabilities.scripted;
  const registerRunSecrets = (values: string[]) => runSecrets.push(...values);
  const backups = runModelBackups(
    deps,
    { ...run, modelPinned: run.modelPinned || modelLocked },
    defaults,
    scripted,
    registerRunSecrets,
    modelLocked ||
      selected.fixedPersonalConnection ||
      selected.connectionId?.startsWith(ORGANIZATION_MODEL_CONNECTION_PREFIX),
  );
  const started = await startRunModel(
    deps,
    run,
    {
      provider: selectedProvider,
      id: selectedModelId,
      credential: selected.credential,
      connectionId: selected.connectionId,
      fixedPersonalConnection: selected.fixedPersonalConnection,
      adminSettings: settings,
      thinkingLevel: selected.thinkingLevel,
    },
    pinnedTurnModels,
    backups,
    registerRunSecrets,
  );
  if (started.failure) {
    await failRunBeforeModel(started.failure.message, started.failure.accountFailure);
    return;
  }
  const {
    provider: runModelProvider,
    id: runModelId,
    credential,
    thinkingLevel,
    resolved,
  } = started.start;
  runSecrets.push(...resolved.redact);
  // A pin stays as it was created. Unpinned runs still record the model they
  // used; modelPinned is what keeps that record from becoming the next choice.
  if (!run.modelPinned) {
    await deps.prisma.run.updateMany({
      where: { id: runId, status: "running", leaseOwner: workerId, leaseFence: fence },
      data: { modelProvider: runModelProvider, modelId: runModelId },
    });
  }
  return { scripted, backups, runModelProvider, runModelId, credential, thinkingLevel, resolved };
}

export type StartedTurnModel = NonNullable<Awaited<ReturnType<typeof startTurnModel>>>;

export async function resolveRunCapabilities(
  services: RunExecutorServices,
  hold: RunHold,
  parts: {
    saved: SavedTurn;
    records: RunRecords;
    connected: ConnectedRun;
    thread: ThreadHistory;
    model: StartedTurnModel;
    computer: PreparedRunComputer;
  },
) {
  const { browser } = services;
  const { deps, run, runId } = hold;
  const { pinnedTurnModels, savedComputerMode, resolveCheckpointModel, storedTurnCheckpoint } =
    parts.saved;
  const { bot, messagingChannelRun, nonOwnerChatRun, conversationRun, conversationThread, origin } =
    parts.records;
  const { cloudAgentPromise } = parts.connected;
  const { people } = parts.thread;
  const { credential, resolved, runModelId, runModelProvider, scripted, thinkingLevel } =
    parts.model;
  const { computerAvailable, graphical, modelSeesImages } = parts.computer;
  const groupContext = conversationThread.groupId
    ? await loadGroupContext(
        deps.prisma,
        conversationThread.groupId,
        { id: bot.id, name: bot.name },
        Boolean(people),
      )
    : undefined;
  const chatMember = parts.records.privateMemberUserId;
  const hasMessagingIdentity = (await deps.messaging?.hasIdentity(bot, chatMember)) ?? false;
  const paymentWalletEnabled = deps.paymentWallet
    ? await paymentWalletConnected(
        {
          prisma: deps.prisma,
          secretStore: deps.secretStore,
          jobs: deps.jobs,
          paymentWallet: deps.paymentWallet,
        },
        run.userId,
      )
    : false;
  // Only a turn in the app can carry a request to connect one.
  const chatApps =
    ["user", "follow_up"].includes(conversationRun.trigger) &&
    !messagingChannelRun &&
    !nonOwnerChatRun
      ? [...new Set(deps.messaging?.chatApps?.() ?? [])]
      : [];
  const messagingContext =
    [
      hasMessagingIdentity ? messagingDmSurfaceNote() : null,
      growthAnalyticsSurfaceNote(),
      (() => {
        try {
          return formatBrandBrainContextForWorkspace(run.spaceId);
        } catch (error) {
          getLogger().warn("brand_context.load_failed", { error });
          return null;
        }
      })(),
      chatApps.length > 0
        ? chatAppConnectNote(chatApps, !bot.disabledBuiltinTools?.includes("connect_app"))
        : null,
      messagingChannelRun
        ? messagingChannelPrivacyBlock()
        : nonOwnerChatRun
          ? nonOwnerChatPrivacyBlock()
          : null,
    ]
      .filter(Boolean)
      .join("\n\n") || undefined;
  if (hold.takeover.heldForTakeover) {
    const held = await deps.prisma.run.findUnique({
      where: { id: runId },
      select: { status: true, checkpoint: true },
    });
    if (held) {
      hold.takeover = refreshTakeoverContinuePlan(hold.takeover, held);
    }
  }
  // Pausing for the takeover saved nothing, so this turn saves the work from before and during it.
  if (hold.takeover.resumeCheckpoint) parts.computer.workspaceCheckpoint.markDirty();
  const { heldForTakeover } = hold.takeover;
  const mainRunModel: AgentRunRequest["model"] = pinnedTurnModels?.main ?? {
    provider: runModelProvider,
    id: runModelId,
    ...(credential ? { connectionId: credential.id } : {}),
    fixedPersonalConnection: resolved.fixedPersonalConnection,
    ...resolvedModelRunFields(resolved, thinkingLevel),
  };
  // Saved identities win on resume, including when the setting was cleared meanwhile.
  const computerModel =
    pinnedTurnModels?.computer ??
    // A paused turn resumes with the models it started with, even one saved before this setting.
    (scripted || storedTurnCheckpoint || !graphical
      ? undefined
      : await resolveComputerRunModel(
          {
            prisma: deps.prisma,
            resolve: resolveCheckpointModel,
            connectionFor: async (provider, modelId) =>
              (
                await findConnectedModelCredential(
                  deps.prisma,
                  deps.secretStore,
                  run,
                  provider,
                  modelId,
                )
              )?.id,
          },
          { userId: run.userId, spaceId: run.spaceId },
          mainRunModel,
        ));
  const sourceMessage =
    (run.trigger === "user" || run.trigger === "follow_up") && run.sourceMessageId
      ? await deps.prisma.message.findUnique({
          where: { id: run.sourceMessageId },
          select: {
            id: true,
            clientNonce: true,
            role: true,
            blocks: true,
            threadId: true,
          },
        })
      : null;
  // Calls carry no schema flag: the sending client encodes them in the clientNonce.
  const sourceClientNonce = isAppConnectionFollowUp(run)
    ? null
    : (sourceMessage?.clientNonce ?? null);
  // A follow-up can be queued by a bot (group handoffs); only the user's own counts.
  const ownerStartedRun = isOwnerStartedRun(
    conversationRun.trigger,
    (origin?.sourceMessage ?? sourceMessage)?.role === "user",
    nonOwnerChatRun,
  );
  // A hang-up run has no source message: its own nonce carries the call it closes.
  const callEndRun = run.trigger === "call_end";
  const callClientNonceForRun = callEndRun ? run.clientNonce : sourceClientNonce;
  const voiceCall = callEndRun || isCallClientNonce(sourceClientNonce);
  const acceptsImages =
    deps.runtime.describe().capabilities.scripted ||
    modelSeesImages ||
    Boolean(computerModel || savedComputerMode);
  const graphicalToolsAllowed = graphical && acceptsImages && !heldForTakeover;
  const pageBrowserAllowed = graphical && browser.describe().capabilities.page && !heldForTakeover;
  const disabledBuiltinTools = disabledBuiltinToolSet(bot.disabledBuiltinTools);
  const replyMode = runReplyMode(run.trigger, bot.replyMode, disabledBuiltinTools);
  const emailName = deps.inboundEmailDomain
    ? await deps.prisma.botEmailAddress.findUnique({
        where: { botId: bot.id },
        select: { name: true },
      })
    : null;
  const botEmail = emailName ? `${emailName.name}@${deps.inboundEmailDomain}` : null;
  // The inbox is the owner's mail: read only in their own runs, never in a group or channel, and
  // never for another bot, which may be answering someone else.
  const emailInbox =
    Boolean(botEmail) &&
    run.userId === bot.userId &&
    run.trigger !== "bot_message" &&
    !conversationThread.groupId &&
    !nonOwnerChatRun;
  const userComputerOwnerId = userComputerOwner({
    trigger: conversationRun.trigger,
    sourceRole: (origin?.sourceMessage ?? sourceMessage)?.role,
    messagingChannelRun: nonOwnerChatRun,
    runUserId: run.userId,
    botUserId: bot.userId,
    ownerComputerRoutine: parts.records.ownerComputerRoutine,
  });
  let userComputer: UserComputerState;
  let userComputerShell = false;
  let userComputerScreen = false;
  let userComputerConnected: boolean | undefined;
  if (
    userComputerOwnerId &&
    deps.userDevices &&
    !disabledBuiltinTools.has(USER_COMPUTER_SHELL_TOOL)
  ) {
    // Offered by what is paired, never by what is connected now: a desktop connecting or
    // disconnecting would otherwise change the tools and system prompt, the provider's whole
    // cached prefix. Each call checks the connection again, and the turn says whether it is up.
    const computers = await bestEffort(
      "list the user's paired computers",
      deps.userDevices.list(userComputerOwnerId),
    );
    if (computers?.length) {
      userComputerShell = computers.some((computer) => !computer.screenOnly);
      userComputerScreen = computers.some((computer) => hasScreenControl(computer.platform));
      if (userComputerShell || userComputerScreen) {
        userComputer = "paired";
        userComputerConnected = computers.some((computer) => computer.connected);
      }
    } else if (computers) userComputer = "unpaired";
  }
  // Offered by the grant, like a paired computer: each call checks the phone again.
  const phoneAppUsage = Boolean(
    userComputerOwnerId &&
      !disabledBuiltinTools.has(PHONE_APP_USAGE_TOOL) &&
      (
        await bestEffort(
          "list the user's granted phones",
          grantedPhones(deps.prisma, userComputerOwnerId, APP_USAGE_TODAY),
        )
      )?.length,
  );
  const cloudAgent = await cloudAgentPromise;
  // Revocation blocks new instructions, but existing owned agents still need cleanup.
  const cloudAgentCleanupEnabled = Boolean(
    !cloudAgent &&
      deps.userCloudAgents &&
      (await deps.prisma.cloudAgent
        .findFirst({
          where: {
            spaceId: run.spaceId,
            userId: run.userId,
            providerKey: { startsWith: USER_CLOUD_AGENT_KEY_PREFIX },
          },
          select: { id: true },
        })
        .catch((error: unknown) => {
          getLogger().warn("cloud_agent.cleanup_lookup_failed", { error });
          return null;
        })),
  );
  return {
    groupContext,
    hasMessagingIdentity,
    paymentWalletEnabled,
    messagingContext,
    mainRunModel,
    computerModel,
    sourceMessage,
    ownerStartedRun,
    callEndRun,
    callClientNonceForRun,
    voiceCall,
    acceptsImages,
    computerAvailable,
    graphicalToolsAllowed,
    computerScreenshotAllowed: graphical && !heldForTakeover,
    pageBrowserAllowed,
    disabledBuiltinTools,
    replyMode,
    emailName,
    botEmail,
    emailInbox,
    userComputerOwnerId,
    userComputer,
    userComputerShell,
    userComputerScreen,
    userComputerConnected,
    phoneAppUsage,
    cloudAgent,
    cloudAgentCleanupEnabled,
  };
}

export type RunCapabilities = Awaited<ReturnType<typeof resolveRunCapabilities>>;
