import { describe, expect, it } from "vitest";
import { inferReadOnlyFromToolName } from "../../../integrations/read-only-tool-name.js";
import { buildSlackThinkingStatus } from "./slack-thinking-status.js";

describe("Zernio overview read-only inference & contextual Slack thinking status", () => {
  it("classifies Zernio overview and inspection tools as read-only while keeping mutations blocked", () => {
    const zernio = "https://mcp.zernio.com/mcp";
    expect(inferReadOnlyFromToolName("overview", zernio)).toBe(true);
    expect(inferReadOnlyFromToolName("zernio__overview", zernio)).toBe(true);
    expect(inferReadOnlyFromToolName("account_dashboard", zernio)).toBe(true);
    expect(inferReadOnlyFromToolName("angle_breakdown", zernio)).toBe(true);

    // Mutating verbs always win even when paired with read-only nouns
    expect(inferReadOnlyFromToolName("update_overview", zernio)).toBe(false);
    expect(inferReadOnlyFromToolName("delete_dashboard", zernio)).toBe(false);
    // Untrusted hosts never infer read-only
    expect(
      inferReadOnlyFromToolName("overview", "https://untrusted.example.com/mcp"),
    ).toBeUndefined();
  });

  it("adapts Slack thinking copy to the question instead of repeating creator due-diligence copy", () => {
    const adStatus = buildSlackThinkingStatus(
      "whats the top performing angle for superpower over last 7 days",
    );
    expect(adStatus.status).toContain("ad performance");
    expect(adStatus.loadingMessages.join(" ").toLowerCase()).not.toContain("creator");

    const funnelStatus = buildSlackThinkingStatus("show posthog checkout funnel drop-off");
    expect(funnelStatus.status).toContain("funnel");

    const creatorStatus = buildSlackThinkingStatus("which creators should we rebook this month?");
    expect(creatorStatus.status).toContain("creator");

    const fallbackStatus = buildSlackThinkingStatus("hello there");
    expect(fallbackStatus.loadingMessages.join(" ").toLowerCase()).not.toContain("due-diligence");
  });
});
