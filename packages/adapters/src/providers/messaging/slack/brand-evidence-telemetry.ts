import fs from "node:fs";
import path from "node:path";
import { sanitizeBrandSlug } from "./brand-repo-provisioner.js";
import { sanitizeWorkspaceId } from "./creator-action-gate.js";

export type EvidenceSource =
  | "meta_zernio"
  | "posthog"
  | "notion"
  | "google_drive"
  | "gmail"
  | "supabase"
  | "trybe"
  | "tiktok"
  | "slack";

export interface TypedEvidenceRecord {
  id: string;
  brandSlug: string;
  source: EvidenceSource;
  sourceAccount: string;
  recordId: string;
  entityKey: string;
  metric: string;
  value: number;
  unit: "usd" | "count" | "pct" | "ratio";
  effectiveAt: string;
  fetchedAt: string;
  metricDefinitionVersion: string;
  coverage: "complete" | "partial";
  notes?: string;
}

export type BusinessEventType =
  | "price_change"
  | "offer_change"
  | "landing_page"
  | "budget_shift"
  | "policy";

export interface BusinessEventRecord {
  id: string;
  brandSlug: string;
  eventType: BusinessEventType;
  effectiveAt: string;
  title: string;
  summary: string;
  source: EvidenceSource;
  sourceRef: string;
}

export interface DecisionReconciliationDiff {
  entityKey: string;
  oldCall: string;
  newCall: string;
  whyChanged: string;
  preservedMetrics: Array<{
    source: EvidenceSource;
    metric: string;
    value: number;
    unit: string;
    definition: string;
  }>;
  openConfounds: string[];
}

export type UsageEventKind =
  | "analytics_query"
  | "onboarding_swarm"
  | "batch_ad_review"
  | "ad_launch"
  | "evidence_refresh"
  | "action_gate";

export interface BrandUsageEvent {
  id: string;
  timestamp: string;
  workspaceId: string;
  brandSlug: string;
  kind: UsageEventKind;
  model: string;
  routingTier: "fast" | "frontier" | "deterministic";
  inputTokens: number;
  outputTokens: number;
  computeCostUsd: number;
  adsReviewed: number;
  adsLaunched: number;
  completed: boolean;
  humanRework: boolean;
  durationMs: number;
  errorClass?: string;
}

export interface BrandUsageSummary {
  brandSlug: string;
  totalRuns: number;
  decisionsCompleted: number;
  humanReworkCount: number;
  completionRatePct: number;
  humanReworkRatePct: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalComputeCostUsd: number;
  adsReviewed: number;
  adsLaunched: number;
  costPerVerifiedDecisionUsd: number;
  costPerAdUsd: number;
  fastTierSharePct: number;
  errorCount: number;
  monthlyBudgetUsd: number;
  budgetRemainingUsd: number;
}

export interface BrandOntologyRecord {
  brandSlug: string;
  productType: string;
  primaryMetric?: string;
  targetCacUsd?: number;
  angleTaxonomy: string[];
  attributionRule?: string;
  complianceRules: string[];
  updatedAt: string;
}

interface PersistedBrandBrainState {
  evidence: TypedEvidenceRecord[];
  events: BusinessEventRecord[];
  usage: BrandUsageEvent[];
  monthlyBudgetsUsd: Record<string, number>;
  ontologies: Record<string, BrandOntologyRecord>;
}

const DEFAULT_MONTHLY_BUDGET_USD = 500;

function resolveBrainDataDir(): string {
  if (process.env.ANDRIA_BRAND_BRAIN_DIR) return process.env.ANDRIA_BRAND_BRAIN_DIR;
  if (process.env.DATA_DIR) return path.join(process.env.DATA_DIR, "andria-brand-brain");
  try {
    if (fs.existsSync("/data")) {
      fs.accessSync("/data", fs.constants.W_OK);
      return "/data/andria-brand-brain";
    }
  } catch {
    // Fall back to /tmp when /data volume is absent
  }
  return "/tmp/andria-brand-brain";
}

function brainStatePath(workspaceId: string): string {
  const safe = sanitizeWorkspaceId(workspaceId);
  return path.join(resolveBrainDataDir(), `${safe}.json`);
}

function loadBrainState(workspaceId: string): PersistedBrandBrainState {
  const filePath = brainStatePath(workspaceId);
  try {
    if (fs.existsSync(filePath)) {
      const parsed = JSON.parse(
        fs.readFileSync(filePath, "utf8"),
      ) as Partial<PersistedBrandBrainState>;
      return {
        evidence: Array.isArray(parsed.evidence) ? parsed.evidence : [],
        events: Array.isArray(parsed.events) ? parsed.events : [],
        usage: Array.isArray(parsed.usage) ? parsed.usage : [],
        monthlyBudgetsUsd:
          parsed.monthlyBudgetsUsd && typeof parsed.monthlyBudgetsUsd === "object"
            ? parsed.monthlyBudgetsUsd
            : {},
        ontologies:
          parsed.ontologies && typeof parsed.ontologies === "object" ? parsed.ontologies : {},
      };
    }
  } catch {
    // Fall through to clean state
  }
  return { evidence: [], events: [], usage: [], monthlyBudgetsUsd: {}, ontologies: {} };
}

function saveBrainState(workspaceId: string, state: PersistedBrandBrainState): void {
  const filePath = brainStatePath(workspaceId);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state), { encoding: "utf8", mode: 0o600 });
  fs.renameSync(tmp, filePath);
}

export class BrandBrainStore {
  private readonly workspaceId: string;
  private state: PersistedBrandBrainState;
  private usageById: Map<string, BrandUsageEvent>;

  constructor(workspaceId = "default") {
    this.workspaceId = workspaceId;
    this.state = loadBrainState(workspaceId);
    this.usageById = new Map(this.state.usage.map((u) => [u.id, u]));
  }

  private persist(): void {
    saveBrainState(this.workspaceId, this.state);
  }

  upsertBrandOntology(
    input: Omit<BrandOntologyRecord, "updatedAt" | "angleTaxonomy" | "complianceRules"> & {
      angleTaxonomy?: string[];
      complianceRules?: string[];
      updatedAt?: string;
    },
  ): BrandOntologyRecord {
    const slug = sanitizeBrandSlug(input.brandSlug);
    const prev = this.state.ontologies[slug];
    const next: BrandOntologyRecord = {
      brandSlug: slug,
      productType: input.productType?.trim() || prev?.productType || "Unspecified",
      primaryMetric: input.primaryMetric?.trim() || prev?.primaryMetric,
      targetCacUsd: input.targetCacUsd ?? prev?.targetCacUsd,
      angleTaxonomy:
        input.angleTaxonomy !== undefined
          ? [...input.angleTaxonomy]
          : [...(prev?.angleTaxonomy ?? [])],
      attributionRule: input.attributionRule?.trim() || prev?.attributionRule,
      complianceRules:
        input.complianceRules !== undefined
          ? [...input.complianceRules]
          : [...(prev?.complianceRules ?? [])],
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    };
    this.state.ontologies[slug] = next;
    this.persist();
    return next;
  }

  getBrandOntology(brandSlug: string): BrandOntologyRecord | undefined {
    return this.state.ontologies[sanitizeBrandSlug(brandSlug)];
  }

  recordEvidence(
    record: Omit<TypedEvidenceRecord, "id" | "fetchedAt"> & { id?: string; fetchedAt?: string },
  ): TypedEvidenceRecord {
    const slug = sanitizeBrandSlug(record.brandSlug);
    const full: TypedEvidenceRecord = {
      ...record,
      brandSlug: slug,
      id: record.id ?? `ev_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      fetchedAt: record.fetchedAt ?? new Date().toISOString(),
    };
    const existingIdx = this.state.evidence.findIndex(
      (e) =>
        e.brandSlug === full.brandSlug &&
        e.source === full.source &&
        e.recordId === full.recordId &&
        e.metric === full.metric,
    );
    if (existingIdx >= 0) {
      this.state.evidence[existingIdx] = full;
    } else {
      this.state.evidence.push(full);
    }
    this.persist();
    return full;
  }

  listEvidence(brandSlug: string): TypedEvidenceRecord[] {
    const slug = sanitizeBrandSlug(brandSlug);
    return this.state.evidence.filter((e) => e.brandSlug === slug);
  }

  recordBusinessEvent(
    event: Omit<BusinessEventRecord, "id"> & { id?: string },
  ): BusinessEventRecord {
    const slug = sanitizeBrandSlug(event.brandSlug);
    const full: BusinessEventRecord = {
      ...event,
      brandSlug: slug,
      id: event.id ?? `evt_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    };
    const existingIdx = this.state.events.findIndex(
      (e) =>
        e.brandSlug === full.brandSlug &&
        e.eventType === full.eventType &&
        e.effectiveAt === full.effectiveAt &&
        e.summary.trim().toLowerCase() === full.summary.trim().toLowerCase(),
    );
    if (existingIdx >= 0) {
      this.state.events[existingIdx] = full;
    } else {
      this.state.events.push(full);
    }
    this.persist();
    return full;
  }

  getBusinessEvents(brandSlug: string, fromIso?: string, toIso?: string): BusinessEventRecord[] {
    const slug = sanitizeBrandSlug(brandSlug);
    return this.state.events
      .filter((e) => e.brandSlug === slug)
      .filter((e) => (!fromIso || e.effectiveAt >= fromIso) && (!toIso || e.effectiveAt <= toIso))
      .sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt));
  }

  /**
   * Reconcile cross-source evidence for a brand: preserves every source's metric definition,
   * detects false winners (e.g. Meta trial lift contradicted by Supabase refund spike),
   * and keeps confounded causes open (e.g. simultaneous hook + price/offer changes).
   */
  reconcileEvidence(brandSlug: string): DecisionReconciliationDiff[] {
    const slug = sanitizeBrandSlug(brandSlug);
    const records = this.listEvidence(slug);
    const events = this.getBusinessEvents(slug);
    const byEntity = new Map<string, TypedEvidenceRecord[]>();
    for (const rec of records) {
      const list = byEntity.get(rec.entityKey) ?? [];
      list.push(rec);
      byEntity.set(rec.entityKey, list);
    }

    const diffs: DecisionReconciliationDiff[] = [];
    for (const [entityKey, items] of byEntity.entries()) {
      const metaTrials = items.find(
        (r) => r.source === "meta_zernio" && /trial|sub|conv/i.test(r.metric),
      );
      const refundRate = items.find((r) => /refund/i.test(r.metric));
      const posthogTrials = items.find(
        (r) => r.source === "posthog" && /trial|sub|member/i.test(r.metric),
      );
      const notionBrief = items.find((r) => r.source === "notion");

      const openConfounds: string[] = [];
      if (
        notionBrief?.notes &&
        /hook/i.test(notionBrief.notes) &&
        /price|offer/i.test(notionBrief.notes)
      ) {
        openConfounds.push(
          "Hook and price/offer changed together in Notion brief (causal split unresolved)",
        );
      }
      for (const evt of events) {
        if (evt.eventType === "price_change" || evt.eventType === "offer_change") {
          openConfounds.push(`${evt.effectiveAt}: ${evt.title} (${evt.sourceRef})`);
        }
      }

      const preservedMetrics = items.map((r) => ({
        source: r.source,
        metric: r.metric,
        value: r.value,
        unit: r.unit,
        definition: r.metricDefinitionVersion,
      }));

      if (metaTrials && refundRate && refundRate.value >= 15) {
        diffs.push({
          entityKey,
          oldCall: `Scale ${entityKey} (Meta ${metaTrials.metric}: ${metaTrials.value})`,
          newCall: `Hold / audit ${entityKey} (false winner: ${refundRate.value}% refunds in ${refundRate.source})`,
          whyChanged: [
            `${refundRate.source} recorded ${refundRate.value}% ${refundRate.metric}`,
            posthogTrials ? `PostHog ${posthogTrials.metric}: ${posthogTrials.value}` : null,
            openConfounds.length > 0 ? `Confounded: ${openConfounds[0]}` : null,
          ]
            .filter(Boolean)
            .join("; "),
          preservedMetrics,
          openConfounds,
        });
      } else if (metaTrials && openConfounds.length > 0) {
        diffs.push({
          entityKey,
          oldCall: `Attribute lift to ${entityKey} creative`,
          newCall: `Inconclusive creative lift — structural confound present`,
          whyChanged: openConfounds.join("; "),
          preservedMetrics,
          openConfounds,
        });
      }
    }
    if (diffs.length === 0 && events.length > 0) {
      const confounds = events.filter(
        (e) =>
          e.eventType === "price_change" ||
          e.eventType === "offer_change" ||
          e.eventType === "landing_page",
      );
      if (confounds.length > 0) {
        diffs.push({
          entityKey: "Period Performance",
          oldCall: "Attribute volume/CAC shift to creative or ad spend alone",
          newCall: "Hold media attribution — active business confound(s) indexed",
          whyChanged: confounds
            .map((e) => `${e.effectiveAt} (${e.eventType}): ${e.summary}`)
            .join("; "),
          preservedMetrics: [],
          openConfounds: confounds.map((e) => `${e.effectiveAt}: ${e.title} (${e.sourceRef})`),
        });
      }
    }
    return diffs;
  }

  recordUsage(
    input: Omit<BrandUsageEvent, "id" | "timestamp" | "workspaceId"> & {
      id?: string;
      timestamp?: string;
    },
  ): BrandUsageEvent {
    const event: BrandUsageEvent = {
      ...input,
      brandSlug: sanitizeBrandSlug(input.brandSlug),
      workspaceId: this.workspaceId,
      id: input.id ?? `use_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      timestamp: input.timestamp ?? new Date().toISOString(),
    };
    if (input.id) {
      const existing = this.usageById.get(event.id);
      if (existing) return existing;
    }
    this.state.usage.push(event);
    this.usageById.set(event.id, event);
    this.persist();
    void emitAndriaPostHogEvent(event);
    return event;
  }

  recordUsageBatch(
    inputs: Array<Omit<BrandUsageEvent, "id" | "timestamp" | "workspaceId"> & { id?: string }>,
  ): BrandUsageEvent[] {
    const now = new Date().toISOString();
    const added: BrandUsageEvent[] = [];
    for (let i = 0; i < inputs.length; i++) {
      const input = inputs[i]!;
      const id = input.id ?? `use_${Date.now()}_${i}_${Math.random().toString(36).slice(2, 6)}`;
      const existing = input.id ? this.usageById.get(id) : undefined;
      if (existing) {
        added.push(existing);
        continue;
      }
      const event: BrandUsageEvent = {
        ...input,
        id,
        timestamp: now,
        workspaceId: this.workspaceId,
        brandSlug: sanitizeBrandSlug(input.brandSlug),
      };
      this.state.usage.push(event);
      this.usageById.set(id, event);
      added.push(event);
    }
    if (added.length > 0) this.persist();
    return added;
  }

  setMonthlyBudget(brandSlug: string, budgetUsd: number): void {
    this.state.monthlyBudgetsUsd[sanitizeBrandSlug(brandSlug)] = Math.max(0, budgetUsd);
    this.persist();
  }

  summarizeUsage(brandSlug: string): BrandUsageSummary {
    const slug = sanitizeBrandSlug(brandSlug);
    const events = this.state.usage.filter((u) => u.brandSlug === slug);
    const totalRuns = events.length;
    const decisionsCompleted = events.filter((e) => e.completed).length;
    const humanReworkCount = events.filter((e) => e.humanRework).length;
    const totalInputTokens = events.reduce((s, e) => s + e.inputTokens, 0);
    const totalOutputTokens = events.reduce((s, e) => s + e.outputTokens, 0);
    const totalComputeCostUsd = Number(events.reduce((s, e) => s + e.computeCostUsd, 0).toFixed(4));
    const adsReviewed = events.reduce((s, e) => s + e.adsReviewed, 0);
    const adsLaunched = events.reduce((s, e) => s + e.adsLaunched, 0);
    const fastTierCount = events.filter((e) => e.routingTier !== "frontier").length;
    const errorCount = events.filter((e) => Boolean(e.errorClass)).length;
    const monthlyBudgetUsd = this.state.monthlyBudgetsUsd[slug] ?? DEFAULT_MONTHLY_BUDGET_USD;

    return {
      brandSlug: slug,
      totalRuns,
      decisionsCompleted,
      humanReworkCount,
      completionRatePct:
        totalRuns > 0 ? Math.round((decisionsCompleted / totalRuns) * 1000) / 10 : 0,
      humanReworkRatePct:
        totalRuns > 0 ? Math.round((humanReworkCount / totalRuns) * 1000) / 10 : 0,
      totalInputTokens,
      totalOutputTokens,
      totalComputeCostUsd,
      adsReviewed,
      adsLaunched,
      costPerVerifiedDecisionUsd:
        decisionsCompleted > 0 ? Number((totalComputeCostUsd / decisionsCompleted).toFixed(4)) : 0,
      costPerAdUsd:
        adsReviewed + adsLaunched > 0
          ? Number((totalComputeCostUsd / (adsReviewed + adsLaunched)).toFixed(4))
          : 0,
      fastTierSharePct: totalRuns > 0 ? Math.round((fastTierCount / totalRuns) * 1000) / 10 : 0,
      errorCount,
      monthlyBudgetUsd,
      budgetRemainingUsd: Number(Math.max(0, monthlyBudgetUsd - totalComputeCostUsd).toFixed(2)),
    };
  }
}

export function formatBrandUsageSlackMarkdown(summary: BrandUsageSummary): string {
  return [
    `**${summary.brandSlug} — Metered Usage & Billing Ledger** (${summary.totalRuns} runs · $${summary.totalComputeCostUsd.toFixed(2)} compute · $${summary.budgetRemainingUsd.toFixed(2)} / $${summary.monthlyBudgetUsd} budget left)`,
    "",
    "| Metric | Value |",
    "| --- | --- |",
    `| Verified Decisions | ${summary.decisionsCompleted} (${summary.completionRatePct}% completion) |`,
    `| Human Rework Rate | ${summary.humanReworkRatePct}% (${summary.humanReworkCount} overrides/edits) |`,
    `| Compute Cost (USD) | $${summary.totalComputeCostUsd.toFixed(4)} |`,
    `| Cost / Verified Decision | $${summary.costPerVerifiedDecisionUsd.toFixed(4)} |`,
    `| Ads Reviewed / Launched | ${summary.adsReviewed} / ${summary.adsLaunched} ($${summary.costPerAdUsd.toFixed(4)}/ad) |`,
    `| Tokens (In / Out) | ${summary.totalInputTokens.toLocaleString()} / ${summary.totalOutputTokens.toLocaleString()} |`,
    `| Fast/Deterministic Routing | ${summary.fastTierSharePct}% |`,
    `| Errors | ${summary.errorCount} |`,
    "",
    `Source caveat: Billed from authoritative workspace ledger; PostHog telemetry mirrors non-PII spans under groups.brand=${summary.brandSlug}.`,
  ].join("\n");
}

export function formatReconciliationSlackMarkdown(
  brandSlug: string,
  diffs: DecisionReconciliationDiff[],
): string {
  if (diffs.length === 0) {
    return [
      `**${sanitizeBrandSlug(brandSlug)} — Evidence Index Reconciled** (0 conflicting recommendations).`,
      "Source caveat: All indexed records agree across connected sources; add business events via `Andria, log event <brand> | price_change | YYYY-MM-DD | summary`.",
    ].join("\n");
  }
  const rows = diffs.map(
    (d) => `| ${d.entityKey} | ${d.oldCall} | ${d.newCall} | ${d.whyChanged} |`,
  );
  return [
    `**${sanitizeBrandSlug(brandSlug)} — ${diffs.length} recommendation(s) updated after cross-source reconciliation:**`,
    "",
    "| Entity | Prior Call | Updated Call | Why Changed |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
    "Source caveat: All underlying source metric definitions are preserved separately; confounded causes remain open until isolated.",
  ].join("\n");
}

export function buildPostHogCapturePayload(
  event: BrandUsageEvent,
  apiKey: string,
): Record<string, unknown> {
  return {
    api_key: apiKey,
    event: event.errorClass ? "$exception" : "$ai_generation",
    distinct_id: `workspace:${event.workspaceId}`,
    timestamp: event.timestamp,
    properties: {
      $groups: { brand: event.brandSlug },
      workspace_id: event.workspaceId,
      brand_slug: event.brandSlug,
      andria_kind: event.kind,
      $ai_model: event.model,
      $ai_input_tokens: event.inputTokens,
      $ai_output_tokens: event.outputTokens,
      $ai_total_cost_usd: event.computeCostUsd,
      $ai_latency: event.durationMs / 1000,
      routing_tier: event.routingTier,
      ads_reviewed: event.adsReviewed,
      ads_launched: event.adsLaunched,
      decision_completed: event.completed,
      human_rework: event.humanRework,
      ...(event.errorClass ? { $exception_type: event.errorClass } : {}),
    },
  };
}

export async function emitAndriaPostHogEvent(
  event: BrandUsageEvent,
  fetchImpl: typeof fetch = fetch,
): Promise<boolean> {
  const apiKey = process.env.ANDRIA_POSTHOG_API_KEY?.trim();
  if (!apiKey) return false;
  const host = (process.env.ANDRIA_POSTHOG_HOST?.trim() || "https://us.i.posthog.com").replace(
    /\/+$/,
    "",
  );
  const payload = buildPostHogCapturePayload(event, apiKey);
  try {
    const res = await fetchImpl(`${host}/capture/`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(4_000),
    });
    return res.ok;
  } catch {
    return false;
  }
}

const brainStores = new Map<string, BrandBrainStore>();

export function getBrandBrainStore(workspaceId = "default"): BrandBrainStore {
  const key = sanitizeWorkspaceId(workspaceId);
  let store = brainStores.get(key);
  if (!store) {
    store = new BrandBrainStore(key);
    brainStores.set(key, store);
  }
  return store;
}

export function getIndexedBusinessEventsForBrand(
  brandSlug: string,
  workspaceId?: string,
): BusinessEventRecord[] {
  const slug = sanitizeBrandSlug(brandSlug);
  if (workspaceId) {
    const direct = getBrandBrainStore(workspaceId).getBusinessEvents(slug);
    if (direct.length > 0) return direct;
  }
  const dir = resolveBrainDataDir();
  try {
    if (!fs.existsSync(dir)) return [];
    const results: BusinessEventRecord[] = [];
    for (const entry of fs.readdirSync(dir)) {
      if (!entry.endsWith(".json")) continue;
      const ws = entry.slice(0, -5);
      const evts = loadBrainState(ws).events.filter((e) => e.brandSlug === slug);
      results.push(...evts);
    }
    return results.sort((a, b) => a.effectiveAt.localeCompare(b.effectiveAt));
  } catch {
    return [];
  }
}

export function formatBrandOntologySlackMarkdown(record: BrandOntologyRecord): string {
  return [
    `**${record.brandSlug} — Brand Ontology & Ground Truth:**`,
    "",
    "| Field | Value |",
    "|---|---|",
    `| Product Type | ${record.productType} |`,
    `| Primary Metric | ${record.primaryMetric ?? "Not set"} |`,
    `| Target CAC | ${record.targetCacUsd !== undefined ? `$${record.targetCacUsd}` : "Not set"} |`,
    `| Angle Taxonomy | ${record.angleTaxonomy.length > 0 ? record.angleTaxonomy.join(", ") : "Not set"} |`,
    `| Attribution Rule | ${record.attributionRule ?? "Not set"} |`,
    `| Compliance Rules | ${record.complianceRules.length > 0 ? record.complianceRules.join(" ; ") : "Not set"} |`,
  ].join("\n");
}

export function formatBrandBrainContextForWorkspace(workspaceId?: string): string | null {
  const ontologiesByBrand = new Map<string, BrandOntologyRecord>();
  const eventsByKey = new Map<string, BusinessEventRecord>();

  const collect = (state: PersistedBrandBrainState) => {
    for (const ont of Object.values(state.ontologies)) {
      const existing = ontologiesByBrand.get(ont.brandSlug);
      if (!existing || ont.updatedAt > existing.updatedAt) {
        ontologiesByBrand.set(ont.brandSlug, ont);
      }
    }
    for (const evt of state.events) {
      eventsByKey.set(`${evt.brandSlug}:${evt.id}`, evt);
    }
  };

  if (workspaceId) collect(loadBrainState(workspaceId));
  if (ontologiesByBrand.size === 0 && eventsByKey.size === 0) {
    const dir = resolveBrainDataDir();
    try {
      if (fs.existsSync(dir)) {
        for (const entry of fs.readdirSync(dir)) {
          if (!entry.endsWith(".json")) continue;
          collect(loadBrainState(entry.slice(0, -5)));
        }
      }
    } catch {
      // Ignore unreadable directory
    }
  }

  const sections: string[] = [];
  if (ontologiesByBrand.size > 0) {
    const lines = [
      "BRAND ONTOLOGY & GROUND TRUTH (strict per-brand facts — never contradict a brand productType or complianceRules, and never leak facts across brands):",
    ];
    for (const ont of [...ontologiesByBrand.values()].sort((a, b) =>
      a.brandSlug.localeCompare(b.brandSlug),
    )) {
      const parts = [`product=${ont.productType}`];
      if (ont.primaryMetric) parts.push(`metric=${ont.primaryMetric}`);
      if (ont.targetCacUsd !== undefined) parts.push(`target_cac=$${ont.targetCacUsd}`);
      if (ont.angleTaxonomy.length > 0) parts.push(`angles=[${ont.angleTaxonomy.join(", ")}]`);
      if (ont.attributionRule) parts.push(`attribution=${ont.attributionRule}`);
      if (ont.complianceRules.length > 0)
        parts.push(`compliance=[${ont.complianceRules.join(" ; ")}]`);
      lines.push(`- [${ont.brandSlug}] ${parts.join(" | ")}`);
    }
    sections.push(lines.join("\n"));
  }

  if (eventsByKey.size > 0) {
    const sorted = [...eventsByKey.values()].sort((a, b) =>
      a.effectiveAt.localeCompare(b.effectiveAt),
    );
    sections.push(
      [
        "INDEXED BUSINESS EVENTS & CONFOUNDS (check before crediting creative or ad spend):",
        ...sorted.map(
          (e) =>
            `- [${e.brandSlug}] ${e.effectiveAt} [${e.eventType}] ${e.summary} (source: ${e.source})`,
        ),
      ].join("\n"),
    );
  }

  return sections.length > 0 ? sections.join("\n\n") : null;
}
