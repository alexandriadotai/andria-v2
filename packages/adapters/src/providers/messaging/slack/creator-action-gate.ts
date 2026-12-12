import fs from "node:fs";
import path from "node:path";

export const HOLD_WINDOW_MS = 10 * 60 * 1000;

export type DueDiligenceVerdict = "clean" | "flag" | "block";

export interface DueDiligenceFinding {
  category: "direct_competitor" | "telehealth_competitor" | "mlm" | "own_clinic_or_app" | "agency";
  severity: "block" | "flag";
  match: string;
}

export interface DueDiligenceResult {
  handle: string;
  verdict: DueDiligenceVerdict;
  findings: DueDiligenceFinding[];
  summary: string;
}

const DIRECT_COMPETITORS = [
  "function health",
  "functionhealth",
  "hundred health",
  "hundred.com",
  "kinsyn",
  "insidetracker",
  "levels health",
  "fountain life",
  "biograph",
  "lifeforce",
  "hone health",
] as const;

const TELEHEALTH_COMPETITORS = [
  "freyameds",
  "hims",
  "hers",
  "ro body",
  "ro.co",
  "noom med",
  "calibrate",
  "found weight",
  "midi health",
  "midihealth",
  "form health",
  "weightwatchers",
  "ww clinic",
  "sequence",
  "henry meds",
  "mochi health",
  "joinfridays",
  "shedrx",
  "remedy meds",
] as const;

const MLM_SIGNALS = [
  "unicity",
  "natural glp-1",
  "tea + fiber",
  "feel great system",
  "franchise partner",
] as const;

const OWN_PRODUCT_SIGNALS = [
  "founder,",
  "founder of",
  "virtual visit",
  "self-pay",
  "own clinic",
  "own app",
] as const;

const AGENCY_SIGNALS = [
  "talentgroup",
  "viralnationtalent",
  "management@",
  "talent@",
  "agency",
] as const;

function collectMatches(
  corpus: string,
  terms: readonly string[],
  category: DueDiligenceFinding["category"],
  severity: DueDiligenceFinding["severity"],
): DueDiligenceFinding[] {
  const hits: DueDiligenceFinding[] = [];
  for (const term of terms) {
    if (corpus.includes(term)) hits.push({ category, severity, match: term });
  }
  return hits;
}

export function evaluateCreatorDueDiligence(input: {
  handle: string;
  text: string;
}): DueDiligenceResult {
  const handle = input.handle.startsWith("@") ? input.handle : `@${input.handle}`;
  const corpus = input.text.toLowerCase();
  const findings: DueDiligenceFinding[] = [
    ...collectMatches(corpus, DIRECT_COMPETITORS, "direct_competitor", "block"),
    ...collectMatches(corpus, TELEHEALTH_COMPETITORS, "telehealth_competitor", "block"),
    ...collectMatches(corpus, MLM_SIGNALS, "mlm", "block"),
    ...collectMatches(corpus, OWN_PRODUCT_SIGNALS, "own_clinic_or_app", "flag"),
    ...collectMatches(corpus, AGENCY_SIGNALS, "agency", "flag"),
  ];
  const blocked = findings.filter((f) => f.severity === "block");
  if (blocked.length > 0) {
    return {
      handle,
      verdict: "block",
      findings,
      summary: `Blocked: ${blocked.map((f) => `${f.category}(${f.match})`).join(", ")}`,
    };
  }
  const flagged = findings.filter((f) => f.severity === "flag");
  if (flagged.length > 0) {
    return {
      handle,
      verdict: "flag",
      findings,
      summary: `Flagged: ${flagged.map((f) => `${f.category}(${f.match})`).join(", ")}`,
    };
  }
  return { handle, verdict: "clean", findings: [], summary: "Clean" };
}

export interface PersistedCreatorCard {
  handle: string;
  summary: string;
  url: string;
  imageUrl?: string;
  decision?: "approved" | "rejected";
  dueDiligence?: DueDiligenceVerdict;
}

export interface PersistedCarouselState {
  id: string;
  title: string;
  cards: PersistedCreatorCard[];
  index: number;
  frozen?: boolean;
}

export interface CreatorDecisionRecord {
  handle: string;
  decision: "approved" | "rejected";
  decidedBy: string;
  decidedAt: string;
  holdEndsAt: string | null;
  holdStatus: "holding" | "cancelled" | "frozen" | "none";
  zeroOutreach: boolean;
}

export interface ActionGateSnapshot {
  frozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
  carousels: Record<string, PersistedCarouselState>;
  decisions: Record<string, CreatorDecisionRecord>;
}

function defaultStatePath(): string {
  if (process.env.ANDRIA_GATE_STATE_PATH?.trim()) {
    return process.env.ANDRIA_GATE_STATE_PATH.trim();
  }
  if (fs.existsSync("/data")) return "/data/andria-action-gate.json";
  return "/tmp/andria-action-gate.json";
}

function emptySnapshot(): ActionGateSnapshot {
  return { frozen: false, frozenAt: null, frozenBy: null, carousels: {}, decisions: {} };
}

export class DurableActionGateStore {
  private readonly filePath: string;
  private state: ActionGateSnapshot;

  constructor(filePath = defaultStatePath()) {
    this.filePath = filePath;
    this.state = this.load();
  }

  private load(): ActionGateSnapshot {
    try {
      if (!fs.existsSync(this.filePath)) return emptySnapshot();
      const parsed = JSON.parse(fs.readFileSync(this.filePath, "utf8")) as Partial<ActionGateSnapshot>;
      return {
        frozen: Boolean(parsed.frozen),
        frozenAt: parsed.frozenAt ?? null,
        frozenBy: parsed.frozenBy ?? null,
        carousels: parsed.carousels ?? {},
        decisions: parsed.decisions ?? {},
      };
    } catch {
      return emptySnapshot();
    }
  }

  private persist(): void {
    try {
      fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
      const tmp = `${this.filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2));
      fs.renameSync(tmp, this.filePath);
    } catch {
      // Best-effort persistence on read-only filesystems
    }
  }

  isFrozen(): boolean {
    return this.state.frozen;
  }

  saveCarousel(carousel: PersistedCarouselState): PersistedCarouselState {
    const saved = { ...carousel, frozen: this.state.frozen };
    this.state.carousels[saved.id] = saved;
    this.persist();
    return saved;
  }

  getCarousel(id: string): PersistedCarouselState | undefined {
    const found = this.state.carousels[id];
    if (!found) return undefined;
    found.frozen = this.state.frozen;
    return found;
  }

  recordDecision(input: {
    carouselId?: string;
    cardIndex?: number;
    handle: string;
    decision: "approved" | "rejected";
    decidedBy: string;
    now?: Date;
  }): { record: CreatorDecisionRecord; carousel?: PersistedCarouselState; blockedByFreeze: boolean } {
    const now = input.now ?? new Date();
    const handle = input.handle.startsWith("@") ? input.handle : `@${input.handle}`;
    if (this.state.frozen && input.decision === "approved") {
      return {
        record: {
          handle,
          decision: "approved",
          decidedBy: input.decidedBy,
          decidedAt: now.toISOString(),
          holdEndsAt: null,
          holdStatus: "frozen",
          zeroOutreach: true,
        },
        carousel: input.carouselId ? this.getCarousel(input.carouselId) : undefined,
        blockedByFreeze: true,
      };
    }

    const record: CreatorDecisionRecord = {
      handle,
      decision: input.decision,
      decidedBy: input.decidedBy,
      decidedAt: now.toISOString(),
      holdEndsAt:
        input.decision === "approved"
          ? new Date(now.getTime() + HOLD_WINDOW_MS).toISOString()
          : null,
      holdStatus: input.decision === "approved" ? "holding" : "none",
      zeroOutreach: true,
    };
    this.state.decisions[handle.toLowerCase()] = record;

    let carousel: PersistedCarouselState | undefined;
    if (input.carouselId) {
      carousel = this.state.carousels[input.carouselId];
      if (carousel) {
        const idx = typeof input.cardIndex === "number" ? input.cardIndex : carousel.index;
        const card = carousel.cards[idx];
        if (card) card.decision = input.decision;
        carousel.frozen = this.state.frozen;
      }
    }
    this.persist();
    void mirrorToAlexandriaMcp("record_creator_decision", {
      handle,
      decision: input.decision === "approved" ? "approve" : "reject",
      queue_outreach: false,
    });
    return { record, carousel, blockedByFreeze: false };
  }

  cancelHold(handle: string): CreatorDecisionRecord | null {
    const key = (handle.startsWith("@") ? handle : `@${handle}`).toLowerCase();
    const rec = this.state.decisions[key];
    if (!rec || rec.holdStatus !== "holding") return null;
    rec.holdStatus = "cancelled";
    rec.holdEndsAt = null;
    this.persist();
    return rec;
  }

  freezeLane(actor: string, now = new Date()): { frozenCount: number; frozenAt: string } {
    this.state.frozen = true;
    this.state.frozenAt = now.toISOString();
    this.state.frozenBy = actor;
    let frozenCount = 0;
    for (const rec of Object.values(this.state.decisions)) {
      if (rec.holdStatus === "holding") {
        rec.holdStatus = "frozen";
        frozenCount += 1;
      }
    }
    for (const c of Object.values(this.state.carousels)) {
      c.frozen = true;
    }
    this.persist();
    void mirrorToAlexandriaMcp("andria_stop", {});
    return { frozenCount, frozenAt: this.state.frozenAt };
  }

  resumeLane(now = new Date()): { resumedCount: number } {
    this.state.frozen = false;
    this.state.frozenAt = null;
    this.state.frozenBy = null;
    let resumedCount = 0;
    for (const rec of Object.values(this.state.decisions)) {
      if (rec.holdStatus === "frozen") {
        rec.holdStatus = "holding";
        rec.holdEndsAt = new Date(now.getTime() + HOLD_WINDOW_MS).toISOString();
        resumedCount += 1;
      }
    }
    for (const c of Object.values(this.state.carousels)) {
      c.frozen = false;
    }
    this.persist();
    void mirrorToAlexandriaMcp("andria_resume", {});
    return { resumedCount };
  }

  getScoreboard() {
    const all = Object.values(this.state.decisions);
    return {
      frozen: this.state.frozen,
      approved: all.filter((d) => d.decision === "approved" && d.holdStatus !== "cancelled").length,
      rejected: all.filter((d) => d.decision === "rejected").length,
      holding: all.filter((d) => d.holdStatus === "holding").length,
      frozenHolds: all.filter((d) => d.holdStatus === "frozen").length,
    };
  }
}

async function mirrorToAlexandriaMcp(
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  const url = process.env.ANDRIA_MCP_URL?.trim();
  const token = process.env.ANDRIA_MCP_TOKEN?.trim();
  if (!url || !token) return;
  await fetch(url, {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: toolName, arguments: args },
    }),
    signal: AbortSignal.timeout(5_000),
  }).catch(() => undefined);
}

export const andriaActionGate = new DurableActionGateStore();
