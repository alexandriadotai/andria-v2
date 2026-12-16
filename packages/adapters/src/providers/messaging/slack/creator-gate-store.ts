export const HOLD_WINDOW_MS = 10 * 60 * 1000;

import fs from "node:fs";
import path from "node:path";
import type { DueDiligenceVerdict } from "./creator-compliance.js";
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

interface ActionGateSnapshot {
  frozen: boolean;
  frozenAt: string | null;
  frozenBy: string | null;
  carousels: Record<string, PersistedCarouselState>;
  decisions: Record<string, CreatorDecisionRecord>;
  paid?: Record<string, PaidRecord>;
  evals?: BrandEvalRule[];
  evalSeq?: number;
  shippedAds?: ShippedAdRecord[];
  shipSeq?: number;
  autonomy?: Partial<Record<AutonomyActionClass, AutonomyClassRecord>>;
}

function defaultStatePath(): string {
  if (process.env.ANDRIA_GATE_STATE_PATH?.trim()) {
    return process.env.ANDRIA_GATE_STATE_PATH.trim();
  }
  if (fs.existsSync("/data")) return "/data/andria-action-gate.json";
  return "/tmp/andria-action-gate.json";
}

function emptySnapshot(): ActionGateSnapshot {
  return {
    frozen: false,
    frozenAt: null,
    frozenBy: null,
    carousels: {},
    decisions: {},
    evals: [],
    evalSeq: 0,
    shippedAds: [],
    shipSeq: 0,
  };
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
      const parsed = JSON.parse(
        fs.readFileSync(this.filePath, "utf8"),
      ) as Partial<ActionGateSnapshot>;
      return {
        frozen: Boolean(parsed.frozen),
        frozenAt: parsed.frozenAt ?? null,
        frozenBy: parsed.frozenBy ?? null,
        carousels: parsed.carousels ?? {},
        decisions: parsed.decisions ?? {},
        paid: parsed.paid ?? {},
        evals: Array.isArray(parsed.evals) ? parsed.evals : [],
        evalSeq:
          typeof parsed.evalSeq === "number"
            ? parsed.evalSeq
            : Array.isArray(parsed.evals)
              ? parsed.evals.length
              : 0,
        shippedAds: Array.isArray(parsed.shippedAds) ? parsed.shippedAds : [],
        shipSeq:
          typeof parsed.shipSeq === "number"
            ? parsed.shipSeq
            : Array.isArray(parsed.shippedAds)
              ? parsed.shippedAds.length
              : 0,
        autonomy: parsed.autonomy && typeof parsed.autonomy === "object" ? parsed.autonomy : {},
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
  }): {
    record: CreatorDecisionRecord;
    carousel?: PersistedCarouselState;
    blockedByFreeze: boolean;
  } {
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

  recordPaid(handleRaw: string, amountUsd: number, paidBy: string): PaidRecord {
    const handle = handleRaw.startsWith("@") ? handleRaw : `@${handleRaw}`;
    const rec: PaidRecord = {
      handle,
      amountUsd,
      paidBy,
      paidAt: new Date().toISOString(),
      reference: `SLACK-${Date.now().toString(36).toUpperCase()}`,
    };
    this.state.paid = this.state.paid ?? {};
    this.state.paid[handle] = rec;
    this.recordAutonomyOutcome("payouts", "agreed", paidBy);
    this.persist();
    return rec;
  }

  getPaidRecords(): Record<string, PaidRecord> {
    return this.state.paid ?? {};
  }

  getDecisions(): Record<string, CreatorDecisionRecord> {
    return this.state.decisions;
  }

  addEvalRule(input: Omit<BrandEvalRule, "id" | "active" | "triggeredCount">): BrandEvalRule {
    this.state.evals = this.state.evals ?? [];
    const nextSeq = (this.state.evalSeq ?? this.state.evals.length) + 1;
    this.state.evalSeq = nextSeq;
    const rule: BrandEvalRule = {
      ...input,
      id: "EVAL-" + String(nextSeq).padStart(3, "0"),
      active: true,
      triggeredCount: 0,
    };
    this.state.evals.push(rule);
    this.persist();
    return rule;
  }

  listEvalRules(includeInactive = false): BrandEvalRule[] {
    const all = this.state.evals ?? [];
    return includeInactive ? [...all] : all.filter((r) => r.active);
  }

  removeEvalRule(idRaw: string): BrandEvalRule | null {
    const target = idRaw.trim().toUpperCase();
    const found = (this.state.evals ?? []).find((r) => r.id.toUpperCase() === target && r.active);
    if (!found) return null;
    found.active = false;
    this.persist();
    return found;
  }

  recordEvalTrigger(id: string): void {
    const found = (this.state.evals ?? []).find((r) => r.id === id);
    if (!found) return;
    found.triggeredCount += 1;
    this.persist();
  }

  queueShippedAd(input: Omit<ShippedAdRecord, "id" | "status" | "createdAt">): ShippedAdRecord {
    this.state.shippedAds = this.state.shippedAds ?? [];
    const nextSeq = (this.state.shipSeq ?? this.state.shippedAds.length) + 1;
    this.state.shipSeq = nextSeq;
    const rec: ShippedAdRecord = {
      ...input,
      id: "SHIP-" + Date.now().toString(36).toUpperCase() + "-" + String(nextSeq).padStart(3, "0"),
      status: "queued",
      createdAt: new Date().toISOString(),
    };
    this.state.shippedAds.push(rec);
    this.persist();
    return rec;
  }

  getAutonomyScoreboard(): AutonomyClassRecord[] {
    const map = this.state.autonomy ?? {};
    return AUTONOMY_CLASS_DEFAULTS.map((def) => {
      const existing = map[def.actionClass];
      return existing ? { ...def, ...existing } : { ...def };
    });
  }

  recordAutonomyOutcome(
    actionClass: AutonomyActionClass,
    outcome: "agreed" | "overridden",
    actor?: string,
  ): AutonomyClassRecord {
    const def =
      AUTONOMY_CLASS_DEFAULTS.find((d) => d.actionClass === actionClass) ??
      AUTONOMY_CLASS_DEFAULTS[0]!;
    if (!this.state.autonomy) this.state.autonomy = {};
    const cur: AutonomyClassRecord = this.state.autonomy[actionClass]
      ? { ...def, ...this.state.autonomy[actionClass] }
      : { ...def };
    if (outcome === "agreed") {
      cur.agreements += 1;
    } else {
      cur.overrides += 1;
      cur.stage = "day1_approve";
      cur.lastChangedAt = new Date().toISOString();
      cur.lastChangedBy = actor ?? "override";
    }
    this.state.autonomy[actionClass] = cur;
    this.persist();
    return cur;
  }

  promoteAutonomyClass(
    actionClass: AutonomyActionClass,
    actor: string,
  ): { ok: boolean; record: AutonomyClassRecord; reason?: string } {
    const def = AUTONOMY_CLASS_DEFAULTS.find((d) => d.actionClass === actionClass);
    if (!def) {
      return {
        ok: false,
        record: { ...AUTONOMY_CLASS_DEFAULTS[0]! },
        reason: "Unknown action class.",
      };
    }
    if (!this.state.autonomy) this.state.autonomy = {};
    const cur: AutonomyClassRecord = this.state.autonomy[actionClass]
      ? { ...def, ...this.state.autonomy[actionClass] }
      : { ...def };
    if (this.state.frozen) {
      return {
        ok: false,
        record: cur,
        reason: "Workspace lane is frozen — unfreeze before promoting autonomy.",
      };
    }
    const total = cur.agreements + cur.overrides;
    const rate = total > 0 ? cur.agreements / total : 0;
    if (total < cur.minSamplesToPromote) {
      return {
        ok: false,
        record: cur,
        reason:
          "Needs " +
          cur.minSamplesToPromote +
          " operator decisions before promotion (currently " +
          total +
          ").",
      };
    }
    if (rate < cur.minAgreementRate) {
      return {
        ok: false,
        record: cur,
        reason:
          "Agreement rate " +
          Math.round(rate * 100) +
          "% is below required " +
          Math.round(cur.minAgreementRate * 100) +
          "%.",
      };
    }
    if (cur.stage === "day1_approve") {
      cur.stage = "week2_hold";
    } else if (cur.stage === "week2_hold") {
      cur.stage = "week4_autonomous";
    } else {
      return {
        ok: false,
        record: cur,
        reason: "Already at highest autonomy stage (Week 4 Autonomous).",
      };
    }
    cur.lastChangedAt = new Date().toISOString();
    cur.lastChangedBy = actor;
    this.state.autonomy[actionClass] = cur;
    this.persist();
    return { ok: true, record: cur };
  }

  demoteAutonomyClass(actionClass: AutonomyActionClass, actor: string): AutonomyClassRecord {
    const def =
      AUTONOMY_CLASS_DEFAULTS.find((d) => d.actionClass === actionClass) ??
      AUTONOMY_CLASS_DEFAULTS[0]!;
    if (!this.state.autonomy) this.state.autonomy = {};
    const cur: AutonomyClassRecord = this.state.autonomy[actionClass]
      ? { ...def, ...this.state.autonomy[actionClass] }
      : { ...def };
    cur.stage = "day1_approve";
    cur.lastChangedAt = new Date().toISOString();
    cur.lastChangedBy = actor;
    this.state.autonomy[actionClass] = cur;
    this.persist();
    return cur;
  }

  getShippedAd(idRaw: string): ShippedAdRecord | undefined {
    const target = idRaw.trim().toUpperCase();
    return (this.state.shippedAds ?? []).find((s) => s.id.toUpperCase() === target);
  }

  updateShippedAdStatus(
    idRaw: string,
    status: ShippedAdRecord["status"],
    externalAdId?: string,
  ): ShippedAdRecord | null {
    const found = this.getShippedAd(idRaw);
    if (!found) return null;
    const previousStatus = found.status;
    found.status = status;
    if (externalAdId) found.externalAdId = externalAdId;
    found.updatedAt = new Date().toISOString();
    if (previousStatus !== status) {
      if (status === "approved_for_launch")
        this.recordAutonomyOutcome("metashipper_launch", "agreed");
      else if (status === "cancelled")
        this.recordAutonomyOutcome("metashipper_launch", "overridden");
    }
    this.persist();
    return found;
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

export async function callAlexandriaMcp<T = Record<string, unknown>>(
  toolName: string,
  args: Record<string, unknown>,
  fetchImpl: typeof fetch = fetch,
): Promise<T | null> {
  const url = (process.env.ALEXANDRIA_MCP_URL ?? process.env.ANDRIA_MCP_URL)?.trim();
  const token = (process.env.ALEXANDRIA_MCP_TOKEN ?? process.env.ANDRIA_MCP_TOKEN)?.trim();
  if (!url || !token) return null;
  try {
    const res = await fetchImpl(url, {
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
    });
    if (!res.ok) return null;
    const payload = (await res.json()) as {
      result?: { structuredContent?: T; content?: Array<{ text?: string }> };
    };
    if (payload.result?.structuredContent) return payload.result.structuredContent;
    const textPart = payload.result?.content?.[0]?.text;
    if (textPart) {
      try {
        return JSON.parse(textPart) as T;
      } catch {
        return null;
      }
    }
    return null;
  } catch {
    return null;
  }
}

async function mirrorToAlexandriaMcp(
  toolName: string,
  args: Record<string, unknown>,
): Promise<void> {
  await callAlexandriaMcp(toolName, args);
}

export const andriaActionGate = new DurableActionGateStore();

export interface PaidRecord {
  handle: string;
  amountUsd: number;
  paidBy: string;
  paidAt: string;
  reference: string;
}

type BrandEvalKind =
  | "ban_term"
  | "custom_note"
  | "max_flat_fee"
  | "blocked_term"
  | "required_term"
  | "custom_policy";

export interface BrandEvalRule {
  id: string;
  kind: BrandEvalKind;
  gate: "Payout Gate" | "Draft Compliance" | "Brand Policy";
  sourceText: string;
  createdBy: string;
  createdAt: string;
  active: boolean;
  triggeredCount: number;
  maxUsd?: number;
  /** Existing draft overrides stored by the batch reviewer. */
  term?: string;
  description?: string;
  terms?: string[];
}

export interface ShippedAdRecord {
  id: string;
  handle: string;
  adName: string;
  theme: string;
  hook: string;
  dailyBudgetUsd: number;
  status: "queued" | "approved_for_launch" | "cancelled";
  createdBy: string;
  createdAt: string;
  updatedAt?: string;
  externalAdId?: string;
}

export function sanitizeWorkspaceId(raw?: string | null): string {
  const cleaned = (raw ?? "default")
    .trim()
    .replace(/[^A-Za-z0-9_-]/g, "")
    .slice(0, 48);
  return cleaned || "default";
}

export class TenantActionGateRegistry {
  private readonly stores = new Map<string, DurableActionGateStore>();

  constructor(private readonly baseDir = "/tmp/andria-action-gates") {}

  forWorkspace(workspaceId?: string | null): DurableActionGateStore {
    const safeId = sanitizeWorkspaceId(workspaceId);
    let existing = this.stores.get(safeId);
    if (!existing) {
      const targetPath = path.resolve(this.baseDir, "gate-" + safeId + ".json");
      const resolvedBase = path.resolve(this.baseDir);
      if (!targetPath.startsWith(resolvedBase + path.sep)) {
        throw new Error("Invalid workspace gate path");
      }
      existing = new DurableActionGateStore(targetPath);
      this.stores.set(safeId, existing);
    }
    return existing;
  }
}

const andriaTenantGates = new TenantActionGateRegistry();

export function getActionGateForWorkspace(workspaceId?: string | null): DurableActionGateStore {
  if (!workspaceId || workspaceId === "default") return andriaActionGate;
  return andriaTenantGates.forWorkspace(workspaceId);
}

type AutonomyStage = "day1_approve" | "week2_hold" | "week4_autonomous";

type AutonomyActionClass =
  | "vetting"
  | "draft_compliance"
  | "quote_counter"
  | "metashipper_launch"
  | "payouts";

interface AutonomyClassRecord {
  actionClass: AutonomyActionClass;
  label: string;
  stage: AutonomyStage;
  agreements: number;
  overrides: number;
  minSamplesToPromote: number;
  minAgreementRate: number;
  lastChangedAt?: string;
  lastChangedBy?: string;
}

export const AUTONOMY_CLASS_DEFAULTS: readonly AutonomyClassRecord[] = [
  {
    actionClass: "vetting",
    label: "Creator Vetting & Shortlist",
    stage: "day1_approve",
    agreements: 0,
    overrides: 0,
    minSamplesToPromote: 5,
    minAgreementRate: 0.9,
  },
  {
    actionClass: "draft_compliance",
    label: "Draft Compliance Bounce",
    stage: "day1_approve",
    agreements: 0,
    overrides: 0,
    minSamplesToPromote: 5,
    minAgreementRate: 0.95,
  },
  {
    actionClass: "quote_counter",
    label: "Projected-CAC Quote Counter",
    stage: "day1_approve",
    agreements: 0,
    overrides: 0,
    minSamplesToPromote: 5,
    minAgreementRate: 0.9,
  },
  {
    actionClass: "metashipper_launch",
    label: "MetaShipper Paused Launch",
    stage: "day1_approve",
    agreements: 0,
    overrides: 0,
    minSamplesToPromote: 5,
    minAgreementRate: 0.95,
  },
  {
    actionClass: "payouts",
    label: "Creator Payouts (<$5K Cap)",
    stage: "day1_approve",
    agreements: 0,
    overrides: 0,
    minSamplesToPromote: 10,
    minAgreementRate: 0.98,
  },
];

export function formatAutonomyStageLabel(stage: AutonomyStage): string {
  if (stage === "week4_autonomous") return "Week 4: Autonomous (Daily Digest)";
  if (stage === "week2_hold") return "Week 2: Auto-Act (10-Min Hold)";
  return "Day 1: Human Approve";
}

export function isEligibleForAutonomyPromotion(
  record: AutonomyClassRecord,
  frozen: boolean,
): boolean {
  if (frozen || record.stage === "week4_autonomous") return false;
  const total = record.agreements + record.overrides;
  if (total < record.minSamplesToPromote) return false;
  return record.agreements / total >= record.minAgreementRate;
}
