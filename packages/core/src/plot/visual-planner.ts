/**
 * Systems-level Visual Intent & Data-Shape Compiler.
 *
 * Deterministically maps (question intent + actual data schema) to the right
 * chart grammar across Web and Messaging surfaces, upgrading lazy bar-chart
 * defaults while always respecting explicit user chart steering.
 */

export type VisualChartType =
  | "bar"
  | "horizontalBar"
  | "line"
  | "combo"
  | "waterfall"
  | "funnel"
  | "scatter"
  | "stackedBar"
  | "doughnut";

export type VisualIntent =
  | "pacing"
  | "trend"
  | "trend_efficiency"
  | "tradeoff"
  | "variance"
  | "funnel"
  | "mix"
  | "ranking";

export interface VisualPoint {
  label: string;
  x: number;
  y: number;
}

export interface VisualDataset {
  label: string;
  data?: Array<number | VisualPoint>;
  values?: Array<number | VisualPoint>;
  color?: string;
  borderDash?: number[];
  type?: "bar" | "line";
  yAxisID?: "y" | "y1" | string;
}

export interface VisualAnnotation {
  label: string;
  dateOrIndex: string | number;
  kind?: "price_change" | "offer_change" | "launch" | "policy";
}

export interface VisualChartSpec {
  type?: VisualChartType;
  title: string;
  subtitle?: string;
  labels: string[];
  values?: number[];
  points?: VisualPoint[];
  datasets?: VisualDataset[];
  unit?: string;
  secondaryUnit?: string;
  xUnit?: string;
  xLabel?: string;
  yLabel?: string;
  targetValue?: number;
  targetLabel?: string;
  stretchGoalValue?: number;
  stretchGoalLabel?: string;
  partialDayIndex?: number;
  annotations?: VisualAnnotation[];
}

export interface VisualDataShape {
  isTimeSeries: boolean;
  hasPoints: boolean;
  datasetCount: number;
  hasDualScale: boolean;
  hasSignedDeltas: boolean;
  isMonotonicFunnel: boolean;
  hasEmbeddedSpendInLabels: boolean;
}

export interface VisualPlanInput {
  question?: string;
  explicitType?: VisualChartType;
  intent?: VisualIntent;
}

export interface VisualPlanResult<T extends VisualChartSpec = VisualChartSpec> {
  spec: T;
  originalType: VisualChartType;
  chosenType: VisualChartType;
  upgraded: boolean;
  inferredIntent: VisualIntent;
  dataShape: VisualDataShape;
  reason: string;
}

const TIME_LABEL_RE =
  /^(?:\d{4}-\d{2}(?:-\d{2})?|\d{1,2}\/\d{1,2}(?:\/\d{2,4})?|(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*(?:\s+\d{1,2})?(?:[,\s]+\d{2,4})?|w\d{1,2}|wk\s*\d{1,2}|q[1-4](?:\s*\d{2,4})?|day\s*\d+|mon|tue|wed|thu|fri|sat|sun)$/i;

const FUNNEL_STAGE_RE =
  /\b(?:impression|click|visit|landing|lp|session|view|quiz|start|lead|signup|sign.?up|cart|add.?to.?cart|checkout|trial|order|paid|purchase|subscrib|member|convert|activat)\b/i;

const EMBEDDED_DOLLAR_RE = /\$([\d,.]+)\s*([kKmM])?/;

export function detectExplicitChartType(question?: string): VisualChartType | undefined {
  if (!question) return undefined;
  const q = question.toLowerCase();
  if (/\bscatter(?:\s+plot|\s+chart)?\b/.test(q)) return "scatter";
  if (/\bwaterfall(?:\s+chart|\s+bridge)?\b/.test(q)) return "waterfall";
  if (/\bfunnel(?:\s+chart)?\b/.test(q)) return "funnel";
  if (/\bstacked\s*bar\b|\bstacked\s+chart\b/.test(q)) return "stackedBar";
  if (/\bcombo(?:\s+chart)?\b|\bdual[- ]axis\b/.test(q)) return "combo";
  if (/\bline\s+(?:chart|graph|plot)\b|\bswitch\s+to\s+(?:a\s+)?(?:daily\s+)?line\b/.test(q))
    return "line";
  if (/\bdoughnut\b|\bdonut\b|\bpie\s+chart\b/.test(q)) return "doughnut";
  if (/\bhorizontal\s*bar\b/.test(q)) return "horizontalBar";
  if (/\bbar\s+(?:chart|graph|plot)\b|\bmake\s+(?:that|it)\s+a\s+bar\b/.test(q))
    return "horizontalBar";
  return undefined;
}

export function inferVisualIntent(question?: string, title?: string): VisualIntent {
  const combined = ((question ?? "") + " " + (title ?? "")).toLowerCase();
  if (
    /\b(?:waterfall|what\s+changed|variance|bridge|driver|decomp|delta\s+from|vs\.?\s+(?:sep|oct|nov|dec|last\s+month|prior)\s+bridge)\b/.test(
      combined,
    )
  )
    return "variance";
  if (
    /\b(?:funnel|drop[- ]?off|cro|checkout\s+step|quiz\s+to|conversion\s+step|stage\s+conversion)\b/.test(
      combined,
    )
  )
    return "funnel";
  if (
    /\b(?:on\s+pace|pacing|actual\s+vs\.?\s+plan|target\s+pace|run[- ]?rate|burn\s+rate)\b/.test(
      combined,
    )
  )
    return "pacing";
  if (
    /\b(?:mix\s+over|share\s+over|composition|split\s+over\s+time|breakdown\s+by\s+week|breakdown\s+by\s+day)\b/.test(
      combined,
    )
  )
    return "mix";
  if (
    /\b(?:scale\s+(?:vs\.?|or)\s+(?:cut|pause)|cut\s+(?:vs\.?|or)\s+scale|spend\s+(?:vs\.?|and)\s+(?:cac|cpa|roas)|efficiency\s+frontier|trade[- ]?off)\b/.test(
      combined,
    )
  )
    return "tradeoff";
  if (
    /\b(?:daily|weekly|monthly|day\s+by\s+day|week\s+over\s+week|over\s+time|over\s+(?:the\s+)?(?:last|past)\s+\d+\s*(?:days?|weeks?|months?)|trend|trajectory|move(?:d)?\s+from)\b/.test(
      combined,
    )
  ) {
    if (
      /\b(?:spend|budget|volume|impressions)\b/.test(combined) &&
      /\b(?:cac|cpa|cvr|roas|conversions?|orders?)\b/.test(combined)
    ) {
      return "trend_efficiency";
    }
    return "trend";
  }
  return "ranking";
}

function numericSeriesFromDataset(ds: VisualDataset): number[] {
  const raw = ds.data ?? ds.values ?? [];
  return raw.filter((v): v is number => typeof v === "number" && Number.isFinite(v));
}

function parseEmbeddedDollar(label: unknown): { cleanLabel: string; amount: number } | null {
  const str = String(label ?? "");
  const m = EMBEDDED_DOLLAR_RE.exec(str);
  if (!m) return null;
  const num = Number((m[1] ?? "").replace(/,/g, ""));
  if (!Number.isFinite(num) || num <= 0) return null;
  const suffix = (m[2] ?? "").toLowerCase();
  const mult = suffix === "m" ? 1_000_000 : suffix === "k" ? 1_000 : 1;
  const cleanLabel = str
    .replace(/\s*[·|—-]\s*\$[\d,.]+\s*[kKmM]?(?:\s*\([^)]*\))?/g, "")
    .replace(/\s*\(\$[\d,.]+\s*[kKmM]?\)/g, "")
    .trim();
  return { cleanLabel: cleanLabel || str, amount: Math.round(num * mult) };
}

export function analyzeVisualDataShape(spec: VisualChartSpec): VisualDataShape {
  const labels = Array.isArray(spec.labels) ? spec.labels.map((l) => String(l ?? "")) : [];
  const timeMatches = labels.filter((l) => TIME_LABEL_RE.test(l.trim())).length;
  const isTimeSeries = labels.length >= 3 && timeMatches / labels.length >= 0.65;

  const hasPoints =
    (Array.isArray(spec.points) && spec.points.length >= 1) ||
    Boolean(
      spec.datasets?.some((ds) =>
        (ds.data ?? ds.values)?.some(
          (item) =>
            item !== null &&
            typeof item === "object" &&
            typeof (item as VisualPoint).x === "number" &&
            typeof (item as VisualPoint).y === "number",
        ),
      ),
    );

  const datasets = Array.isArray(spec.datasets) ? spec.datasets : [];
  const datasetCount =
    datasets.length || (Array.isArray(spec.values) && spec.values.length > 0 ? 1 : 0);

  let hasDualScale = Boolean(spec.secondaryUnit && spec.secondaryUnit !== spec.unit);
  if (!hasDualScale && datasets.length >= 2) {
    const s0 = numericSeriesFromDataset(datasets[0]!);
    const s1 = numericSeriesFromDataset(datasets[1]!);
    const max0 = s0.length ? Math.max(...s0.map(Math.abs)) : 0;
    const max1 = s1.length ? Math.max(...s1.map(Math.abs)) : 0;
    const explicitDual =
      datasets.some((d) => d.yAxisID === "y1") || datasets.some((d) => d.type === "line");
    if (explicitDual || (max0 > 0 && max1 > 0 && Math.max(max0 / max1, max1 / max0) >= 4)) {
      hasDualScale = true;
    }
  }

  const vals = Array.isArray(spec.values) ? spec.values : [];
  const middleVals = vals.slice(1, -1);
  const runningEnd =
    vals.length >= 3 ? (vals[0] ?? 0) + middleVals.reduce((acc, v) => acc + v, 0) : NaN;
  const finalVal = vals[vals.length - 1] ?? 0;
  const reconcilesBridge =
    Number.isFinite(runningEnd) &&
    Math.abs(runningEnd - finalVal) <= Math.max(1, Math.abs(finalVal) * 0.05);
  const hasSignedDeltas =
    vals.length >= 3 &&
    middleVals.some((v) => v < 0) &&
    (vals[0] ?? 0) > 0 &&
    finalVal > 0 &&
    reconcilesBridge;

  const funnelLabelMatches = labels.filter((l) => FUNNEL_STAGE_RE.test(l)).length;
  const isMonotonicDown =
    vals.length >= 3 &&
    vals[0]! > 0 &&
    vals[vals.length - 1]! >= 0 &&
    vals[0]! > vals[vals.length - 1]! &&
    vals.every((v, idx) => idx === 0 || v <= vals[idx - 1]!);
  const isMonotonicFunnel =
    isMonotonicDown &&
    funnelLabelMatches >= 2 &&
    funnelLabelMatches / Math.max(1, labels.length) >= 0.5;

  const embeddedCount = labels.filter((l) => parseEmbeddedDollar(l) !== null).length;
  const hasEmbeddedSpendInLabels =
    labels.length >= 3 &&
    embeddedCount === labels.length &&
    Array.isArray(spec.values) &&
    spec.values.length === labels.length;

  return {
    isTimeSeries,
    hasPoints,
    datasetCount,
    hasDualScale,
    hasSignedDeltas,
    isMonotonicFunnel,
    hasEmbeddedSpendInLabels,
  };
}

function isGenericBarType(type?: VisualChartType): boolean {
  return !type || type === "bar" || type === "horizontalBar";
}

function matchYAxisMeta(text: string, explicitUnit?: string): { yLabel: string; unit?: string } | null {
  const lower = text.toLowerCase();
  if (/\broas\b/.test(lower)) return { yLabel: "ROAS", unit: explicitUnit ?? "x" };
  if (/\bcvr\b|conversion\s+rate/.test(lower)) return { yLabel: "CVR", unit: explicitUnit ?? "%" };
  if (/\bcpa\b/.test(lower)) return { yLabel: "CPA", unit: explicitUnit ?? "$" };
  if (/\bcac\b/.test(lower)) return { yLabel: "CAC", unit: explicitUnit ?? "$" };
  return null;
}

function inferYAxisMeta(
  question?: string,
  title?: string,
  explicitUnit?: string,
): { yLabel: string; unit?: string } {
  return (
    matchYAxisMeta(title ?? "", explicitUnit) ??
    matchYAxisMeta(question ?? "", explicitUnit) ??
    { yLabel: "Value", unit: explicitUnit }
  );
}

function upgradeToScatterFromDatasets<T extends VisualChartSpec>(
  spec: T,
  question?: string,
): T | null {
  const datasets = spec.datasets ?? [];
  if (datasets.length >= 2 && spec.labels.length >= 2) {
    const xs = numericSeriesFromDataset(datasets[0]!);
    const ys = numericSeriesFromDataset(datasets[1]!);
    if (xs.length === spec.labels.length && ys.length === spec.labels.length) {
      const points: VisualPoint[] = spec.labels.map((label, idx) => ({
        label,
        x: xs[idx]!,
        y: ys[idx]!,
      }));
      return {
        ...spec,
        type: "scatter",
        points,
        xLabel: spec.xLabel ?? datasets[0]!.label,
        yLabel: spec.yLabel ?? datasets[1]!.label,
        xUnit: spec.xUnit ?? spec.unit ?? "$",
        unit: spec.secondaryUnit ?? spec.unit ?? "$",
      };
    }
  }
  if (
    spec.labels.length >= 2 &&
    Array.isArray(spec.values) &&
    spec.values.length === spec.labels.length
  ) {
    const parsed = spec.labels.map((l) => parseEmbeddedDollar(l));
    if (parsed.every((p): p is NonNullable<typeof p> => p !== null)) {
      const points: VisualPoint[] = parsed.map((p, idx) => ({
        label: p.cleanLabel,
        x: p.amount,
        y: spec.values![idx]!,
      }));
      const yMeta = inferYAxisMeta(question, spec.title, spec.unit);
      return {
        ...spec,
        type: "scatter",
        labels: parsed.map((p) => p.cleanLabel),
        points,
        xLabel: spec.xLabel ?? "Spend",
        yLabel: spec.yLabel ?? yMeta.yLabel,
        xUnit: spec.xUnit ?? "$",
        ...(yMeta.unit !== undefined ? { unit: yMeta.unit } : {}),
      };
    }
  }
  return null;
}

/**
 * Deterministically plans or upgrades a chart spec from question intent + data shape.
 * Explicit user steering always wins. Specialized non-bar specs emitted by the model
 * are preserved unless structurally incompatible.
 */
export function planVisual<T extends VisualChartSpec>(
  spec: T,
  input: VisualPlanInput = {},
): VisualPlanResult<T> {
  const originalType: VisualChartType = spec.type ?? "horizontalBar";
  const explicitType = input.explicitType ?? detectExplicitChartType(input.question);
  const inferredIntent = input.intent ?? inferVisualIntent(input.question, spec.title);
  const dataShape = analyzeVisualDataShape(spec);

  // 1. Explicit user steering always wins (unless structurally impossible, e.g. scatter with no 2D data).
  if (explicitType) {
    if (explicitType === "scatter" && !dataShape.hasPoints) {
      const converted = upgradeToScatterFromDatasets(spec, input.question);
      if (converted) {
        return {
          spec: converted,
          originalType,
          chosenType: "scatter",
          upgraded: originalType !== "scatter",
          inferredIntent,
          dataShape,
          reason: "Applied explicit user chart type (scatter) and structured points from data.",
        };
      }
      return {
        spec,
        originalType,
        chosenType: originalType,
        upgraded: false,
        inferredIntent,
        dataShape,
        reason: "Kept original chart type because scatter requires (x, y) coordinates.",
      };
    }
    return {
      spec: { ...spec, type: explicitType },
      originalType,
      chosenType: explicitType,
      upgraded: originalType !== explicitType,
      inferredIntent,
      dataShape,
      reason: "Applied explicit user chart type (" + explicitType + ").",
    };
  }

  // 2. Preserve already-specialized non-bar chart types when structurally valid.
  if (!isGenericBarType(spec.type)) {
    return {
      spec,
      originalType,
      chosenType: originalType,
      upgraded: false,
      inferredIntent,
      dataShape,
      reason: "Preserved specialized chart type (" + originalType + ").",
    };
  }

  // 3. Data-shape + intent upgrades for generic bar/horizontalBar defaults.
  if (dataShape.hasPoints) {
    return {
      spec: { ...spec, type: "scatter" },
      originalType,
      chosenType: "scatter",
      upgraded: true,
      inferredIntent,
      dataShape,
      reason: "Upgraded generic bar to scatter because spec carries (x, y) point data.",
    };
  }

  if (
    (dataShape.hasSignedDeltas && (!dataShape.isTimeSeries || inferredIntent === "variance")) ||
    (!dataShape.isTimeSeries &&
      inferredIntent === "variance" &&
      (spec.values?.length ?? 0) >= 3 &&
      (spec.values ?? []).some((v) => v < 0))
  ) {
    return {
      spec: { ...spec, type: "waterfall" },
      originalType,
      chosenType: "waterfall",
      upgraded: true,
      inferredIntent: "variance",
      dataShape,
      reason: "Upgraded generic bar to waterfall for signed variance bridge data.",
    };
  }

  if (
    dataShape.isMonotonicFunnel ||
    (inferredIntent === "funnel" && (spec.values?.length ?? 0) >= 3)
  ) {
    return {
      spec: { ...spec, type: "funnel" },
      originalType,
      chosenType: "funnel",
      upgraded: true,
      inferredIntent: "funnel",
      dataShape,
      reason: "Upgraded generic bar to funnel for monotonic stage drop-off data.",
    };
  }

  if (dataShape.isTimeSeries) {
    if (dataShape.datasetCount >= 2 && dataShape.hasDualScale) {
      const datasets = (spec.datasets ?? []).map((ds, idx) => ({
        ...ds,
        type: ds.type ?? (idx === 0 ? ("bar" as const) : ("line" as const)),
        yAxisID: ds.yAxisID ?? (idx === 0 ? "y" : "y1"),
      }));
      return {
        spec: { ...spec, type: "combo", datasets },
        originalType,
        chosenType: "combo",
        upgraded: true,
        inferredIntent: "trend_efficiency",
        dataShape,
        reason: "Upgraded generic bar to dual-axis combo for time-indexed multi-scale metrics.",
      };
    }
    if (dataShape.datasetCount >= 2 && inferredIntent === "mix") {
      return {
        spec: { ...spec, type: "stackedBar" },
        originalType,
        chosenType: "stackedBar",
        upgraded: true,
        inferredIntent: "mix",
        dataShape,
        reason: "Upgraded generic bar to stackedBar for time-indexed composition mix.",
      };
    }
    return {
      spec: { ...spec, type: "line" },
      originalType,
      chosenType: "line",
      upgraded: true,
      inferredIntent: inferredIntent === "pacing" ? "pacing" : "trend",
      dataShape,
      reason: "Upgraded generic bar to line for chronological time-series data.",
    };
  }

  if (
    inferredIntent === "tradeoff" &&
    (dataShape.datasetCount >= 2 || dataShape.hasEmbeddedSpendInLabels)
  ) {
    const converted = upgradeToScatterFromDatasets(spec, input.question);
    if (converted) {
      return {
        spec: converted,
        originalType,
        chosenType: "scatter",
        upgraded: true,
        inferredIntent: "tradeoff",
        dataShape,
        reason: "Upgraded generic bar to scatter for 2-metric scale-vs-cut tradeoff.",
      };
    }
  }

  if (inferredIntent === "mix" && dataShape.datasetCount >= 2) {
    return {
      spec: { ...spec, type: "stackedBar" },
      originalType,
      chosenType: "stackedBar",
      upgraded: true,
      inferredIntent: "mix",
      dataShape,
      reason: "Upgraded generic bar to stackedBar for multi-series composition.",
    };
  }

  return {
    spec: { ...spec, type: "horizontalBar" },
    originalType,
    chosenType: "horizontalBar",
    upgraded: false,
    inferredIntent,
    dataShape,
    reason: "Kept horizontalBar for single-metric ranked categorical comparison.",
  };
}
