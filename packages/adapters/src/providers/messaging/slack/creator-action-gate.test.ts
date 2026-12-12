import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
  DurableActionGateStore,
  evaluateCreatorDueDiligence,
  HOLD_WINDOW_MS,
} from "./creator-action-gate.js";

describe("M2 creator due-diligence gate", () => {
  it("blocks direct biomarker competitors, telehealth sponsors, and MLMs", () => {
    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_md",
        text: "Scientific Advisor at Hundred Health and KINSYN",
      }).verdict,
    ).toBe("block");

    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_glp1",
        text: "9 months on @freyameds and WeightWatchers",
      }).verdict,
    ).toBe("block");

    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_mlm",
        text: "Franchise partner Unicity natural GLP-1 tea + fiber",
      }).verdict,
    ).toBe("block");
  });

  it("flags own clinic or agency and passes clean creators", () => {
    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_clinic",
        text: "Cardiologist, Founder of Synthetic Heart Clinic",
      }).verdict,
    ).toBe("flag");

    expect(
      evaluateCreatorDueDiligence({
        handle: "@synthetic_clean",
        text: "Board-certified endocrinologist at Community Hospital",
      }).verdict,
    ).toBe("clean");
  });
});

describe("M2 durable Action Gate (10-min hold + Andria, stop freeze)", () => {
  it("persists carousel & decisions across restarts with 10-min cancellable hold and freeze/resume", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "andria-gate-"));
    const stateFile = path.join(dir, "gate.json");
    const store1 = new DurableActionGateStore(stateFile);

    store1.saveCarousel({
      id: "c1",
      title: "Round 1 Vetted",
      index: 0,
      cards: [
        { handle: "@synthetic_1", summary: "Visual 9.5/10 · 34% · 109K · MD", url: "https://example.com/1" },
        { handle: "@synthetic_2", summary: "Visual 8.5/10 · 28% · 477K · MD", url: "https://example.com/2" },
      ],
    });

    const t0 = new Date("2026-12-12T00:00:00.000Z");
    const approved = store1.recordDecision({
      carouselId: "c1",
      cardIndex: 0,
      handle: "@synthetic_1",
      decision: "approved",
      decidedBy: "operator",
      now: t0,
    });
    expect(approved.blockedByFreeze).toBe(false);
    expect(approved.record.holdStatus).toBe("holding");
    expect(approved.record.holdEndsAt).toBe(new Date(t0.getTime() + HOLD_WINDOW_MS).toISOString());

    // Reload from disk to prove durability across restarts
    const store2 = new DurableActionGateStore(stateFile);
    expect(store2.getCarousel("c1")?.cards[0]?.decision).toBe("approved");

    // "Andria, stop" freezes every holding send and blocks new approvals
    const frozen = store2.freezeLane("operator", t0);
    expect(frozen.frozenCount).toBe(1);
    expect(store2.isFrozen()).toBe(true);

    const blocked = store2.recordDecision({
      carouselId: "c1",
      cardIndex: 1,
      handle: "@synthetic_2",
      decision: "approved",
      decidedBy: "operator",
      now: t0,
    });
    expect(blocked.blockedByFreeze).toBe(true);

    // "Andria, resume" restarts frozen holds and allows canceling inside the 10-min window
    const resumed = store2.resumeLane(t0);
    expect(resumed.resumedCount).toBe(1);
    expect(store2.isFrozen()).toBe(false);
    expect(store2.cancelHold("@synthetic_1")?.holdStatus).toBe("cancelled");

    // Scoreboard reflects cancelled hold and unfrozen lane
    const board = store2.getScoreboard();
    expect(board.frozen).toBe(false);
    expect(board.holding).toBe(0);
  });
});
