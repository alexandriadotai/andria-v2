import type { MessageBlock } from "@alexandria/contracts";
import { BACKGROUND_HELPER_TRIGGER } from "@alexandria/core";
import {
  hasActiveComputerControl,
  PrivateChatComputerOffError,
  parseComputerMode,
  storedMessageBlocks,
} from "@alexandria/db";
import { bestEffort, getLogger } from "@alexandria/logging";
import { recordComputerDisk } from "../../computers/computer-disk.js";
import { routineSleepNotAfter, scheduleComputerSleep } from "../../computers/computer-idle.js";
import {
  provisionComputer,
  screenLeaseIdForRun,
  toComputerRef,
  waitForRunComputerLease,
} from "../../computers/computer-lifecycle.js";
import { checkpointRunComputerWorkspace } from "../../computers/computer-workspace.js";
import { sandboxKindCapabilities } from "../../computers/sandbox/sandbox-kind-capabilities.js";
import { modelAcceptsImageInput } from "../../models/model-vision.js";
import {
  createEarlierFileQueue,
  listCurrentTurnFiles,
  listRecentThreadFiles,
  materializeCurrentTurnFiles,
  materializeEarlierFiles,
  materializeRecentThreadFiles,
} from "../../storage/thread-artifacts.js";
import {
  currentTurnFilesInstruction,
  recentThreadFilesInstruction,
} from "../../storage/thread-artifacts.prompt.js";
import type { RunHold } from "../lifecycle/run-attempt.js";
import { createRunWorkspaceCheckpoint } from "../lifecycle/run-lifecycle.js";
import { BUILTIN_AGENT_TOOL_NAMES } from "../tools/run-tool-selection.js";
import { RECENT_TURN_IMAGE_TURNS } from "../turn/run-turn-images.js";
import type { StartedTurnModel } from "./run-assembly-capabilities.js";
import type { TurnContext } from "./run-assembly-history.js";
import type { ConnectedRun, RunRecords } from "./run-assembly-records.js";
import { runBrowserRouting } from "./run-browser-routing.js";
import { lazyRunComputer } from "./run-computer.js";
export async function prepareRunComputer(
  hold: RunHold,
  parts: {
    records: RunRecords;
    connected: ConnectedRun;
    turnContext: TurnContext;
    model: StartedTurnModel;
  },
) {
  const { deps, run, runId, computerUse } = hold;
  const { bot, computerOff, task } = parts.records;
  const { context, runAbortController } = parts.connected;
  const { currentTurnMessage, history, historyMessages, turnBlocks } = parts.turnContext;
  const { resolved, runModelId, runModelProvider } = parts.model;
  if (!bot.computer) throw new Error("Bot has no computer");
  const storedComputer = bot.computer;
  const computerMode = parseComputerMode(storedComputer.scope);
  const prepareBrowserRouting = runBrowserRouting(hold, parts.records, context, computerMode);
  const artifacts = deps.artifacts;
  const recentFilesInput = {
    context,
    computerMode,
    skipMessageId: currentTurnMessage?.id,
    maxTurns: RECENT_TURN_IMAGE_TURNS,
  };
  // Files from earlier messages that history tools surfaced this run.
  const earlierFiles = createEarlierFileQueue();
  const runComputer = lazyRunComputer(
    async () => {
      if (computerOff) throw new PrivateChatComputerOffError();
      if (!hold.computerLease) {
        hold.computerLease = await waitForRunComputerLease(
          deps.prisma,
          {
            computerId: storedComputer.id,
            botId: bot.id,
            runId,
            workerId: hold.workerId,
            runFence: hold.fence,
          },
          context.signal,
          deps.realtime,
        );
        context.screenLeaseId = screenLeaseIdForRun(hold.computerLease, runId, hold.fence);
      }
      getLogger().info("computer.requested");
      const computer = await provisionComputer(deps, storedComputer.id, context, "bot");
      earlierFiles.computerStarted();
      computerUse.screenRelease = { computer, context, keepWarm: false };
      recordComputerDisk(deps, storedComputer.id, computer, context);
      scheduleComputerSleep(
        deps.jobs,
        storedComputer.id,
        run.trigger === "routine" && computer.started === true ? routineSleepNotAfter() : undefined,
      );
      await prepareBrowserRouting(computer);
      // Earlier attachments wait for the computer's first use; every start copies them
      // again, so they need no checkpoint, and each copy logs and skips its own failure.
      if (artifacts) {
        await materializeRecentThreadFiles({ ...deps, artifacts }, history, historyMessages, {
          ...recentFilesInput,
          computer: async () => computer,
        });
      }
      return computer;
    },
    () => runAbortController?.abort(),
  );
  const computerKind =
    (await deps.sandbox.provisionKind?.(storedComputer.homeKey)) ?? storedComputer.kind;
  // Read-only analytics/connector subagents should aggregate connector JSON directly
  // in-context rather than booting a Daytona sandbox just to write a summing script.
  const hasAttachedFiles =
    Boolean(turnBlocks?.some((block) => block.kind === "file")) ||
    historyMessages.some((msg) => storedMessageBlocks(msg).some((block) => block.kind === "file"));
  const isReadOnlyAnalyticsSubagent =
    run.trigger === BACKGROUND_HELPER_TRIGGER &&
    !hasAttachedFiles &&
    /\b(?:meta|zernio|posthog|analytics|ads|spend|cac|cpa|roas|angle|conversions?|insights|metrics|funnel|revenue|stripe|query|fetch)\b/i.test(
      task.prompt,
    ) &&
    !/\b(?:sandbox|write_file|run_command|python|bash|script|edit\s+code|git|repo|browser|screenshot|csv|pdf|xlsx|xls|excel|workbook|spreadsheet|attached|attachment|file|document|generate_image|save_page)\b/i.test(
      task.prompt,
    );
  const computerAvailable =
    !computerOff &&
    !isReadOnlyAnalyticsSubagent &&
    !sandboxKindCapabilities(computerKind).unavailable;
  const workspaceCheckpoint = createRunWorkspaceCheckpoint(
    async () => {
      // A save would close the browsers on the user who has the screen.
      if (hold.takeover.heldForTakeover) return;
      let computer = runComputer.ready;
      if (!computer && hold.takeover.resumeCheckpoint) {
        // A resumed turn that used no tools still saves the takeover, but never starts a computer.
        const current = await deps.prisma.computer.findUnique({
          where: { id: storedComputer.id },
          select: {
            state: true,
            providerRef: true,
            kind: true,
            homeKey: true,
            controlHolder: true,
            controlLeaseId: true,
            controlLeaseExpiresAt: true,
          },
        });
        // The user may have taken the screen again since answering.
        if (
          current?.state === "running" &&
          current.providerRef &&
          !hasActiveComputerControl(current)
        )
          computer = toComputerRef(current);
      }
      if (!computer) return;
      await checkpointRunComputerWorkspace(deps, storedComputer, computer, context, {
        requireNoUserControl: Boolean(hold.takeover.resumeCheckpoint),
      });
    },
    { id: storedComputer.id, kind: computerKind },
    context.signal,
  );
  const pendingTurnFiles: MessageBlock[][] = computerAvailable ? [turnBlocks ?? []] : [];
  let copyingTurnFiles = Promise.resolve();
  // Serialize copies before each tool, including attachments received while a boot is in flight.
  const getRunComputer = async (reason: "tool" | "takeover" | "script", tool?: string) => {
    if (computerUse.reason === "none") {
      computerUse.reason = reason;
      computerUse.tool = tool && BUILTIN_AGENT_TOOL_NAMES.has(tool) ? tool : undefined;
    }
    return getLogger().withContext(
      {
        reason: computerUse.reason,
        tool: computerUse.tool,
        trigger: run.trigger,
        "run.id": runId,
        "computer.id": storedComputer.id,
      },
      async () => {
        const computer = await runComputer.get();
        copyingTurnFiles = bestEffort("previous turn file copy", copyingTurnFiles).then(
          async () => {
            while (artifacts && pendingTurnFiles.length) {
              const files = await materializeCurrentTurnFiles(
                { ...deps, artifacts },
                pendingTurnFiles[0],
                {
                  context,
                  computer: async () => computer,
                  computerMode,
                  markWorkspaceDirty: workspaceCheckpoint.markDirty,
                },
              );
              workspaceCheckpoint.markFiles(files);
              pendingTurnFiles.shift();
            }
            const earlier = earlierFiles.take();
            if (artifacts && earlier.length) {
              earlierFiles.copiedTo(
                earlier,
                // Saved with the run's checkpoint, so a resumed attempt still has them.
                await materializeEarlierFiles({ ...deps, artifacts }, earlier, {
                  context,
                  computer: async () => computer,
                  computerMode,
                  markWorkspaceDirty: workspaceCheckpoint.markDirty,
                }),
              );
            }
          },
        );
        await copyingTurnFiles;
        return computer;
      },
    );
  };
  let currentTurnFiles: Awaited<ReturnType<typeof listCurrentTurnFiles>> = [];
  let recentThreadFiles: Awaited<ReturnType<typeof listRecentThreadFiles>> = [];
  try {
    if (artifacts && computerAvailable) {
      currentTurnFiles = await listCurrentTurnFiles(deps, turnBlocks, context);
      recentThreadFiles = await listRecentThreadFiles(
        deps,
        history,
        historyMessages,
        recentFilesInput,
      );
    }
  } catch (error) {
    await bestEffort("flush workspace checkpoint", workspaceCheckpoint.flush());
    throw error;
  }
  const attachedFilesPrompt = [
    currentTurnFilesInstruction(currentTurnFiles),
    recentThreadFilesInstruction(recentThreadFiles),
  ]
    .filter(Boolean)
    .join("\n\n");
  const graphical =
    computerAvailable &&
    !sandboxKindCapabilities(computerKind).runsOnUserMachine &&
    deps.sandbox.describe().capabilities.graphical;
  // Gate on the pair written to the run row above; re-deriving it would drop the
  // deployment fallback and gate a vision-capable default as text-only.
  const modelSeesImages = modelAcceptsImageInput(
    runModelProvider,
    runModelId,
    resolved.acceptsImages,
  );
  return {
    storedComputer,
    computerMode,
    earlierFiles,
    runComputer,
    computerKind,
    computerAvailable,
    workspaceCheckpoint,
    pendingTurnFiles,
    getRunComputer,
    currentTurnFiles,
    attachedFilesPrompt,
    graphical,
    modelSeesImages,
  };
}

export type PreparedRunComputer = Awaited<ReturnType<typeof prepareRunComputer>>;
