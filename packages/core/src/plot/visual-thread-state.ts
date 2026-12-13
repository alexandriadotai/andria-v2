/**
 * Bounded per-thread visual memory for question-intent context and
 * Grok-style deterministic in-place chart revisions (zero re-fetching).
 */
import { planVisual, type VisualChartSpec, type VisualChartType } from "./visual-planner.js";

export interface ThreadVisualRevision {
  type?: VisualChartType;
  targetValue?: number;
  targetLabel?: string;
  stretchGoalValue?: number;
  stretchGoalLabel?: string;
  excludeLabels?: string[];
  title?: string;
  subtitle?: string;
}

interface ThreadVisualEntry {
  lastQuestion?: string;
  lastSpec?: VisualChartSpec;
  updatedAt: number;
}

const MAX_THREADS = 256;
const threadVisuals = new Map<string, ThreadVisualEntry>();

function touch(threadId: string): ThreadVisualEntry {
  const existing = threadVisuals.get(threadId);
  if (existing) {
    threadVisuals.delete(threadId);
    existing.updatedAt = Date.now();
    threadVisuals.set(threadId, existing);
    return existing;
  }
  if (threadVisuals.size >= MAX_THREADS) {
    const oldest = threadVisuals.keys().next().value;
    if (oldest !== undefined) threadVisuals.delete(oldest);
  }
  const created: ThreadVisualEntry = { updatedAt: Date.now() };
  threadVisuals.set(threadId, created);
  return created;
}

export function recordThreadQuestion(threadId: string, question: string): void {
  const trimmed = question.trim();
  if (!threadId || !trimmed) return;
  touch(threadId).lastQuestion = trimmed;
}

export function getLastThreadQuestion(threadId: string): string | undefined {
  return threadVisuals.get(threadId)?.lastQuestion;
}

export function recordThreadVisual(threadId: string, spec: VisualChartSpec): void {
  if (!threadId) return;
  touch(threadId).lastSpec = structuredClone(spec);
}

export function getLastThreadVisual(threadId: string): VisualChartSpec | undefined {
  const spec = threadVisuals.get(threadId)?.lastSpec;
  return spec ? structuredClone(spec) : undefined;
}

export function reviseThreadVisual(
  threadId: string,
  revision: ThreadVisualRevision,
): VisualChartSpec | null {
  const prev = getLastThreadVisual(threadId);
  if (!prev) return null;

  let next: VisualChartSpec = {
    ...prev,
    ...(revision.title !== undefined ? { title: revision.title } : {}),
    ...(revision.subtitle !== undefined ? { subtitle: revision.subtitle } : {}),
    ...(revision.targetValue !== undefined ? { targetValue: revision.targetValue } : {}),
    ...(revision.targetLabel !== undefined ? { targetLabel: revision.targetLabel } : {}),
    ...(revision.stretchGoalValue !== undefined
      ? { stretchGoalValue: revision.stretchGoalValue }
      : {}),
    ...(revision.stretchGoalLabel !== undefined
      ? { stretchGoalLabel: revision.stretchGoalLabel }
      : {}),
  };

  if (revision.excludeLabels && revision.excludeLabels.length > 0) {
    const drop = revision.excludeLabels.map((s) => s.toLowerCase());
    const keepIndex: number[] = [];
    const nextLabels: string[] = [];
    next.labels.forEach((lbl, idx) => {
      const lower = String(lbl ?? "").toLowerCase();
      if (!drop.some((d) => lower.includes(d))) {
        keepIndex.push(idx);
        nextLabels.push(lbl);
      }
    });
    next = {
      ...next,
      labels: nextLabels,
      ...(Array.isArray(next.values)
        ? { values: keepIndex.map((idx) => next.values![idx]!).filter((v) => v !== undefined) }
        : {}),
      ...(Array.isArray(next.points)
        ? {
            points: next.points.filter(
              (p) => !drop.some((d) => p.label.toLowerCase().includes(d)),
            ),
          }
        : {}),
      ...(Array.isArray(next.datasets)
        ? {
            datasets: next.datasets.map((ds) => {
              const raw = ds.data ?? ds.values ?? [];
              const filtered = keepIndex
                .map((idx) => raw[idx])
                .filter((v): v is NonNullable<typeof v> => v !== undefined);
              return { ...ds, data: filtered, values: undefined };
            }),
          }
        : {}),
    };
  }

  if (revision.type) {
    next = planVisual(next, { explicitType: revision.type }).spec;
  }

  recordThreadVisual(threadId, next);
  return next;
}

export function clearThreadVisualsForTest(): void {
  threadVisuals.clear();
}
