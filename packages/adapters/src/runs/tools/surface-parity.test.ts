import { SPACE_SCOPED_TOOLS_CAPABILITY, spaceScopedToolsEnabled } from "@rakazo/contracts";
import { describe, expect, it } from "vitest";
import { isSharedChannelToolSurface } from "../assembly/run-tool-selection.js";
import { selectBuiltinToolsForRun } from "./run-tool-selection.js";

const PRIVATE_OWNER_TOOLS = [
  "remember",
  "save_memory",
  "recall_memory",
  "forget_memory",
  "reflect_memory",
  "read_memory_archive",
  "delete_shared_memory",
  "remove_mcp_server",
  "task_catalog",
  "scratchpad_list",
  "scratchpad_add",
  "workspace_calendar",
];

const SPACE_SHARED_TOOLS = [
  "query_brand_warehouse",
  "export_workbook",
  "correct_brand_classification",
  "set_brand_metric_definition",
  "space_ontology_manage",
  "space_inbox_manage",
  "space_scoreboard_read",
  "board_tickets",
  "schedule_list",
  "skill_read",
  "collections",
  "web_fetch",
];

describe("Slack <-> Rakazo surface parity & private context isolation", () => {
  it("enables spaceScopedToolsAllowed only when SpacePolicy explicitly grants capability:space_scoped_tools", () => {
    expect(spaceScopedToolsEnabled({ allowedTools: null })).toBe(false);
    expect(spaceScopedToolsEnabled({ allowedTools: ["mcp:srv-1"] })).toBe(false);
    expect(spaceScopedToolsEnabled({ allowedTools: [SPACE_SCOPED_TOOLS_CAPABILITY] })).toBe(true);
  });

  it("treats shared team-chat external conversations as shared channel surfaces even for the bot owner", () => {
    expect(isSharedChannelToolSurface(false, null)).toBe(false);
    expect(isSharedChannelToolSurface(false, "ext-conv-1")).toBe(true);
    expect(isSharedChannelToolSurface(true, null)).toBe(true);
  });

  it("exposes shared Space tools across native chat, Slack DM, and space-scoped Slack channel while blocking all private owner tools in shared channels", () => {
    const base = {
      graphicalToolsAllowed: false,
      groupId: null,
      semanticMemoryEnabled: true,
      semanticMemoryForgets: true,
      semanticMemoryReflects: true,
      ticketBoardEnabled: true,
      collectionsEnabled: true,
      calendarEnabled: true,
      memoryArchiveAvailable: true,
    } as const;

    const nativeTools = selectBuiltinToolsForRun({
      ...base,
      trigger: "user",
      messagingChannelRun: false,
    }).map((t) => t.name);

    const slackDmTools = selectBuiltinToolsForRun({
      ...base,
      trigger: "messaging",
      replyProvider: "slack",
      messagingChannelRun: false,
    }).map((t) => t.name);

    const sharedChannelDefault = selectBuiltinToolsForRun({
      ...base,
      trigger: "messaging",
      replyProvider: "slack",
      messagingChannelRun: true,
    }).map((t) => t.name);

    const sharedChannelSpaceScoped = selectBuiltinToolsForRun({
      ...base,
      trigger: "messaging",
      replyProvider: "slack",
      messagingChannelRun: true,
      spaceScopedToolsAllowed: true,
    }).map((t) => t.name);

    for (const tool of SPACE_SHARED_TOOLS) {
      expect(nativeTools).toContain(tool);
      expect(slackDmTools).toContain(tool);
      expect(sharedChannelSpaceScoped).toContain(tool);
    }

    // Default shared channel stays locked down unless spaceScopedToolsAllowed is enabled
    expect(sharedChannelDefault).not.toContain("correct_brand_classification");
    expect(sharedChannelDefault).not.toContain("space_scoreboard_read");
    expect(sharedChannelDefault).not.toContain("board_tickets");
    expect(sharedChannelDefault).not.toContain("schedule_list");

    // Private owner memory & scratchpad tools MUST NEVER leak into shared channels even when spaceScopedToolsAllowed is true
    for (const privateTool of PRIVATE_OWNER_TOOLS) {
      expect(sharedChannelDefault).not.toContain(privateTool);
      expect(sharedChannelSpaceScoped).not.toContain(privateTool);
    }
  });
});
