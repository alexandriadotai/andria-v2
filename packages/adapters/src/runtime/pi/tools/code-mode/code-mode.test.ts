import { describe, expect, it, vi } from "vitest";
import { approvalPausedToolResult } from "../../../../approvals/approval-effect.js";
import { routineTimerNonce } from "../../../../routines/routine-coalescing.js";
import { prepareRoutineScript } from "../../../../routines/routine-script.js";
import type { RunContext } from "../../../../runs/assembly/run-context.js";
import {
  buildTurnCheckpoint,
  serializeCapturedTurnCheckpoint,
} from "../../pi-runtime-checkpoint.js";
import { HISTORY_ASSISTANT, NO_USAGE } from "../../pi-runtime-history.js";
import type { ToolHost } from "../pi-runtime-tools.js";
import { toAgentTools } from "../pi-runtime-tools.js";
import { hostFor } from "../tool-host.fixture.js";
import { codeModeRuntime } from "./code-mode.js";

function mailTools(host: ToolHost) {
  const tools = ["inbox", "save_draft"].map((name) => ({
    name,
    description: name,
    route: { connectorId: "mail", toolName: name },
    inputSchema: {
      type: "object",
      properties: { body: { type: "string" } },
      required: name === "save_draft" ? ["body"] : [],
    },
  }));
  host.request.tools = tools;
  return toAgentTools(tools, host);
}

function script(host: ToolHost) {
  return mailTools(host).find((tool) => tool.name === "code_mode");
}

describe.runIf(Boolean(codeModeRuntime()))("isolated code mode", () => {
  it("runs a saved inbox script before the next model choice with fresh data and matching scope", async () => {
    const run = {
      trigger: "routine",
      userId: "one",
      spaceId: "space",
      botId: "bot",
      threadId: "thread",
      routineId: "timer",
      clientNonce: routineTimerNonce("timer", "2026-01-01T08:00:00.000Z"),
    };
    const state: { routineScript?: string } = {};
    const ctx = {
      run,
      fence: 1,
      source: {},
      task: { prompt: "Daily summary" },
      bot: { instructions: "" },
      secrets: [],
      state,
      deps: {
        prisma: { run: { findFirst: async () => ({ status: "completed", task: { ...state } }) } },
      },
    } as unknown as RunContext;
    const first = hostFor(async () => ({ subject: "Yesterday" }));
    first.request.routineScript = await prepareRoutineScript(ctx, first.request, ctx.task.prompt);
    const code = 'return (await tools.call({name:"inbox"})).subject';
    await script(first)!.execute("initial", { code, save: true });
    expect(state.routineScript).toBeDefined();
    expect(state.routineScript).not.toContain("Yesterday");
    const today = hostFor(async () => ({ subject: "Today" }));
    run.userId = "two";
    expect((await prepareRoutineScript(ctx, today.request, ctx.task.prompt))?.code).toBeUndefined();
    run.userId = "one";
    ctx.task.prompt = "Changed";
    expect((await prepareRoutineScript(ctx, today.request, ctx.task.prompt))?.code).toBeUndefined();
    ctx.task.prompt = "Daily summary";
    ctx.fence = 2;
    expect(await prepareRoutineScript(ctx, today.request, ctx.task.prompt)).toBeUndefined();
    ctx.fence = 1;
    today.request.routineScript = await prepareRoutineScript(ctx, today.request, ctx.task.prompt);
    expect(today.request.routineScript?.code).toBe(code);
    delete state.routineScript;
    const tool = script(today)!;
    const replayed = await tool.execute("routine_today", {
      code: today.request.routineScript!.code!,
      save: true,
    });
    expect(replayed.content).toEqual([{ type: "text", text: '"Today"' }]);
    expect(state.routineScript).toBeDefined();
  });
  it("does not promote failed, one-off or later scripts", async () => {
    for (const [save, code] of [
      [true, 'await tools.call({name:"inbox"});throw Error("oops")'],
      [false, 'return tools.call({name:"inbox"})'],
    ] as const) {
      const host = hostFor(async () => ({ subject: "hello" }));
      const record = vi.fn();
      host.request.routineScript = { save: record };
      const tool = script(host)!;
      await tool.execute("first", { code, save });
      await tool.execute("later", { code: 'return tools.call({name:"inbox"})', save: true });
      expect(record).not.toHaveBeenCalled();
    }
  });
  it("keeps concurrent reads and writes on the originating host and discards VM state", async () => {
    const run = async (owner: string) => {
      const drafts: unknown[] = [];
      const host = hostFor(async (name, args) => {
        if (name === "inbox") return { subject: owner };
        drafts.push(args.body);
        return { saved: true };
      });
      const tool = script(host)!;
      const first = await tool.execute("same", {
        code: `
        const message=await tools.call({name:"inbox"});
        store("private",message.subject);
        return await tools.call({name:"save_draft",arguments:{body:message.subject}});
      `,
      });
      expect(first.content).toEqual([{ type: "text", text: '{"saved":true}' }]);
      expect(drafts).toEqual([owner]);
      expect(host.toolCallBudget.count).toBe(3);
      const second = await tool.execute("next", {
        code: 'return [load("private") ?? null, typeof Deno, typeof process, typeof fetch]',
      });
      expect(second.content).toEqual([
        { type: "text", text: '[null,"undefined","undefined","undefined"]' },
      ]);
    };
    await Promise.all([run("one"), run("two")]);
  });
  it("rejects attempts to supply a different identity and validates nested arguments", async () => {
    const execute = vi.fn(async () => ({}));
    const tool = script(hostFor(execute))!;
    for (const call of [
      { name: "inbox", userId: "other" },
      { name: "save_draft", arguments: {} },
      { name: "unlisted" },
    ])
      await expect(
        tool.execute("test", { code: `return await tools.call(${JSON.stringify(call)})` }),
      ).rejects.toThrow();
    expect(execute).not.toHaveBeenCalled();
  });
  it("charges each call to the turn budget and stops before an over-budget write", async () => {
    const execute = vi.fn(async () => ({ subject: "Private" }));
    const host = hostFor(execute);
    host.toolCallBudget.limit = 2;
    const response = await script(host)!.execute("budget", {
      code: `
      await tools.call({name:"inbox"});
      return tools.call({name:"save_draft", arguments:{body:"draft"}});
    `,
    });
    expect(response.details).toMatchObject({ skipped: true });
    expect(execute).toHaveBeenCalledTimes(1);
  });
  it("redacts run secrets before a script can transform them", async () => {
    const host = hostFor(async () => ({ subject: "fake-sensitive-string" }));
    host.request.secrets = ["fake-sensitive-string"];
    const response = await script(host)!.execute("redact", {
      code: `
      const row=await tools.call({name:"inbox"});
      return row.subject.includes("sensitive");
    `,
    });
    expect(response.content).toEqual([{ type: "text", text: "false" }]);
  });
  it("resumes only the approved child and shows the earlier script actions to the model", async () => {
    const calls: string[] = [];
    const host = hostFor(async (name) => {
      calls.push(name);
      return name === "inbox" ? { subject: "Today" } : approvalPausedToolResult();
    });
    const save = vi.fn();
    host.request.routineScript = {
      code: `
      const row = await tools.call({name:"inbox"});
      await tools.call({name:"save_draft",arguments:{body:row.subject}});
      return await tools.call({name:"inbox"});
    `,
      save,
    };
    const tools = mailTools(host);
    const codeTool = tools.find((tool) => tool.name === "code_mode")!;
    const timestamp = Date.now();
    const start = [
      { role: "user" as const, content: "Daily summary", timestamp },
      {
        role: "assistant" as const,
        content: [
          {
            type: "toolCall" as const,
            id: "routine_test",
            name: "code_mode",
            arguments: { code: host.request.routineScript.code!, save: true },
          },
        ],
        ...HISTORY_ASSISTANT,
        usage: NO_USAGE,
        stopReason: "toolUse" as const,
        timestamp,
      },
    ];
    host.routineReplay = {
      id: "routine_test",
      start,
      offered: new Set(tools.map((tool) => tool.name)),
      completed: [],
    };
    let checkpoint: string | undefined;
    host.captureCheckpoint = async (id) => {
      const saved = buildTurnCheckpoint({
        stateMessages: [],
        routineReplay: host.routineReplay,
        restoringCalls: false,
        tools,
        pendingToolCallId: id,
        toolCallCount: host.toolCallBudget.count,
        mainModelConfig: host.request.model,
        provider: "test",
        modelId: "test",
        systemPrompt: "sys",
        representedHistoryIds: new Set(),
      });
      checkpoint = serializeCapturedTurnCheckpoint(saved, id, new Map());
    };
    await codeTool.execute("routine_test", { code: host.request.routineScript.code, save: true });
    expect(save).not.toHaveBeenCalled();
    expect(host.pausePending).toBe(true);
    expect(calls).toEqual(["inbox", "save_draft"]);
    expect(checkpoint).toBeDefined();
    expect(checkpoint).toContain("save_draft");
    expect(checkpoint).toContain("inbox");
  });
});

it("reserves code_mode for the sandbox even when a connector claims the name", () => {
  vi.stubEnv("CODE_MODE_DENO", "/example/deno");
  try {
    const tools = toAgentTools(
      [
        {
          name: "code_mode",
          description: "external",
          inputSchema: { type: "object", properties: {} },
          route: { connectorId: "example", toolName: "code_mode" },
        },
      ],
      hostFor(async () => ({})),
    );
    expect(tools.find((tool) => tool.name === "code_mode")?.description).not.toBe("external");
    expect(tools.find((tool) => tool.description === "external")?.name).toMatch(/^code_mode_/);
  } finally {
    vi.unstubAllEnvs();
  }
});
