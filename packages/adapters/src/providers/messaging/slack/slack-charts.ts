import { planVisual } from "@rakazo/core/visual-planner";
import { recordThreadVisual } from "@rakazo/core/visual-thread-state";
import {
  buildAnalyticalActionBlocks,
  extractActionButtonsSpec,
  parseActionButtonsLine,
  stripActionButtonTags,
} from "./slack-routine-actions.js";

export interface SlackChartBlockContext {
  question?: string;
  threadId?: string;
}

export interface SlackChartAnnotation {
  label: string;
  dateOrIndex: string | number;
  kind?: "price_change" | "offer_change" | "launch" | "policy";
}

export type SlackChartType =
  | "bar"
  | "horizontalBar"
  | "line"
  | "combo"
  | "waterfall"
  | "funnel"
  | "scatter"
  | "stackedBar"
  | "doughnut";

export interface SlackChartPoint {
  label: string;
  x: number;
  y: number;
}

export interface SlackChartSpec {
  type?: SlackChartType;
  title: string;
  subtitle?: string;
  labels: string[];
  values?: number[];
  points?: SlackChartPoint[];
  datasets?: Array<{
    label: string;
    data?: Array<number | SlackChartPoint>;
    values?: Array<number | SlackChartPoint>;
    color?: string;
    borderDash?: number[];
    type?: "bar" | "line";
    yAxisID?: "y" | "y1";
  }>;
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
  annotations?: SlackChartAnnotation[];
}

export interface VisualFidelityContext {
  hasPartialDay?: boolean;
  hasStretchGoal?: boolean;
  requiredGates?: string[];
  renderedText?: string;
}

export interface VisualFidelityResult {
  passed: boolean;
  violations: string[];
}

export function validateVisualFidelity(
  spec: SlackChartSpec,
  context: VisualFidelityContext = {},
): VisualFidelityResult {
  const violations: string[] = [];
  if (spec.type === "scatter") {
    const pts = extractScatterPoints(spec);
    if (pts.length === 0) {
      violations.push("Scatter chart has no points.");
    }
    if (pts.some((p) => !Number.isFinite(p.x) || !Number.isFinite(p.y))) {
      violations.push("Scatter chart contains non-finite numeric coordinates.");
    }
  } else {
    const primaryValues =
      spec.datasets?.[0]?.data ?? spec.datasets?.[0]?.values ?? spec.values ?? [];

    if (!spec.labels || spec.labels.length === 0) {
      violations.push("Chart has no labels.");
    }
    if (primaryValues.length !== spec.labels.length) {
      violations.push(
        `Label count (${spec.labels.length}) does not match data count (${primaryValues.length}).`,
      );
    }
    if (primaryValues.some((v) => !Number.isFinite(v))) {
      violations.push("Chart contains non-finite numeric values.");
    }
  }
  if (context.hasPartialDay) {
    const hasPartialIndex =
      typeof spec.partialDayIndex === "number" &&
      spec.partialDayIndex >= 0 &&
      spec.partialDayIndex < spec.labels.length;
    const hasPartialLabel = spec.labels.some((l) => /partial|mtd|incomplete/i.test(l));
    if (!hasPartialIndex && !hasPartialLabel) {
      violations.push(
        "Partial day is present in data but omitted from chart partialDayIndex/labels.",
      );
    }
  }
  if (context.hasStretchGoal) {
    if (typeof spec.stretchGoalValue !== "number" || !Number.isFinite(spec.stretchGoalValue)) {
      violations.push("Stretch goal is missing from chart spec.");
    } else if (!/stretch/i.test(spec.stretchGoalLabel ?? "")) {
      violations.push(
        "Stretch goal must be explicitly labeled as 'stretch' so it cannot read as a commitment.",
      );
    }
  }
  if (context.requiredGates && context.requiredGates.length > 0) {
    const corpus = [
      spec.title,
      spec.subtitle ?? "",
      ...spec.labels,
      ...(spec.annotations?.map((a) => a.label) ?? []),
      context.renderedText ?? "",
    ]
      .join(" ")
      .toLowerCase();
    for (const gate of context.requiredGates) {
      if (!corpus.includes(gate.toLowerCase())) {
        violations.push(`Required gate omitted from visual/summary: ${gate}`);
      }
    }
  }
  return { passed: violations.length === 0, violations };
}

export interface PacingInput {
  spendActualUsd: number;
  spendPlanUsd?: number;
  posthogMembersActual?: number;
  posthogMembersPlan?: number;
  metaConversions?: number;
  missingAccounts?: string[];
  partialDayIncluded?: boolean;
}

export interface PacingSummary {
  overallPaceStatus: "on_track" | "ahead" | "behind" | "undetermined";
  spendPacePct: number | null;
  membersPacePct: number | null;
  metaConversionsSeparate: number | null;
  verifiedSliceNote: string;
  missingInputs: string[];
}

export function computePacingSummary(input: PacingInput): PacingSummary {
  const missingInputs: string[] = [];
  if (typeof input.spendPlanUsd !== "number" || input.spendPlanUsd <= 0) {
    missingInputs.push("spend_plan");
  }
  if (input.missingAccounts && input.missingAccounts.length > 0) {
    missingInputs.push(`missing_accounts:${input.missingAccounts.join(",")}`);
  }

  const spendPacePct =
    typeof input.spendPlanUsd === "number" && input.spendPlanUsd > 0
      ? Math.round((input.spendActualUsd / input.spendPlanUsd) * 1000) / 10
      : null;

  const membersPacePct =
    typeof input.posthogMembersActual === "number" &&
    typeof input.posthogMembersPlan === "number" &&
    input.posthogMembersPlan > 0
      ? Math.round((input.posthogMembersActual / input.posthogMembersPlan) * 1000) / 10
      : null;

  let overallPaceStatus: PacingSummary["overallPaceStatus"] = "undetermined";
  if (missingInputs.length === 0 && spendPacePct !== null) {
    const primaryPace = membersPacePct ?? spendPacePct;
    if (primaryPace >= 95 && primaryPace <= 105) overallPaceStatus = "on_track";
    else if (primaryPace > 105) overallPaceStatus = "ahead";
    else overallPaceStatus = "behind";
  }

  const verifiedSliceNote =
    missingInputs.length > 0
      ? `Verified slice only (${input.spendActualUsd.toLocaleString()} spend); overall pace undetermined due to ${missingInputs.join(", ")}.`
      : `Complete pacing: spend ${spendPacePct}% of plan${membersPacePct !== null ? `, PostHog members ${membersPacePct}% of plan` : ""}${typeof input.metaConversions === "number" ? ` (Meta pixel conversions reported separately: ${input.metaConversions})` : ""}.`;

  return {
    overallPaceStatus,
    spendPacePct,
    membersPacePct,
    metaConversionsSeparate:
      typeof input.metaConversions === "number" ? input.metaConversions : null,
    verifiedSliceNote,
    missingInputs,
  };
}

const CHART_LINE_RE = /^\[CHART:(\{.+\})\]$/;
const TABLE_ROW_RE = /^\|.+\|$/;
const TABLE_SEP_RE = /^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/;
const HEADING_RE = /^#{1,3}\s+(.+)$/;
const DIVIDER_RE = /^-{3,}$/;
const CAVEAT_RE = /^(?:\*{1,2})?(?:Source caveat|Caveat|Note|Attribution):(?:\*{1,2})?\s*(.+)$/i;
const NUMERIC_CELL_RE = /^[+-]?[$€£¥]?[\d,.]+[%KMBkmb]?$/;

function pickBarColors(values: number[], labels: string[], unit?: string): string[] {
  if (values.length === 0) return ["#0f172a"];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const isCostMetric = unit === "$" || unit === "USD";
  return values.map((v, i) => {
    const lbl = (labels[i] ?? "").toLowerCase();
    if (lbl.includes("blend") || lbl.includes("avg") || lbl.includes("average")) return "#dc2626";
    if (isCostMetric && v === min) return "#059669";
    if (isCostMetric && v === max && values.length > 2) return "#dc2626";
    return "#1e293b";
  });
}

function buildFormatterExpr(unit?: string): string {
  if (unit === "$" || unit === "USD") {
    return 'function(v){return v>=1e6?"$"+(v/1e6).toFixed(2)+"M":v>=1e4?"$"+Math.round(v/1e3)+"K":"$"+Number(v).toLocaleString();}';
  }
  if (unit === "%") {
    return 'function(v){return v+"%";}';
  }
  return "function(v){return Number(v).toLocaleString();}";
}

const SERIES_PALETTE = ["#0f172a", "#059669", "#2563eb", "#7c3aed", "#d97706", "#dc2626"];

function extractScatterPoints(spec: SlackChartSpec): Array<SlackChartPoint & { color?: string }> {
  if (Array.isArray(spec.points) && spec.points.length > 0) {
    return spec.points;
  }
  const pts: Array<SlackChartPoint & { color?: string }> = [];
  for (const ds of spec.datasets ?? []) {
    const raw = ds?.data ?? ds?.values;
    if (!Array.isArray(raw)) continue;
    for (const item of raw) {
      if (
        item &&
        typeof item === "object" &&
        typeof item.x === "number" &&
        typeof item.y === "number"
      ) {
        pts.push({
          label: typeof item.label === "string" ? item.label : "",
          x: item.x,
          y: item.y,
          ...(typeof ds.color === "string" ? { color: ds.color } : {}),
        });
      }
    }
  }
  return pts;
}

export function buildQuickChartUrl(spec: SlackChartSpec): string {
  const kind: SlackChartType = spec.type ?? "horizontalBar";
  const isHorizontal = kind === "horizontalBar" || kind === "funnel";
  const isStacked = kind === "stackedBar";
  const isWaterfall = kind === "waterfall";
  const isScatter = kind === "scatter";
  const isLine = kind === "line";
  const isCombo = kind === "combo";
  const chartJsType =
    kind === "horizontalBar" ||
    kind === "funnel" ||
    kind === "waterfall" ||
    kind === "stackedBar" ||
    kind === "combo"
      ? "bar"
      : kind;
  const unit = spec.unit ?? "";
  const fmt = buildFormatterExpr(unit);
  const fmtSecondary = buildFormatterExpr(spec.secondaryUnit ?? unit);
  const fmtX = buildFormatterExpr(spec.xUnit ?? unit);

  const annotationNote =
    spec.annotations && spec.annotations.length > 0
      ? spec.annotations
          .map((a) => {
            const label = typeof a.label === "string" ? a.label.trim() : "";
            if (!label) return "";
            const loc =
              a.dateOrIndex !== undefined &&
              a.dateOrIndex !== null &&
              String(a.dateOrIndex).trim() !== ""
                ? String(a.dateOrIndex).trim()
                : "";
            return loc ? `[${loc}: ${label}]` : label;
          })
          .filter(Boolean)
          .join(" · ")
      : "";
  const subtitleParts = [spec.subtitle, annotationNote]
    .filter(Boolean)
    .flatMap((part) =>
      String(part)
        .split(" · ")
        .map((s) => s.trim()),
    )
    .filter(Boolean);
  const seenSubtitle = new Set<string>();
  const combinedSubtitle = subtitleParts
    .filter((part) => {
      const key = part.toLowerCase();
      if (seenSubtitle.has(key)) return false;
      seenSubtitle.add(key);
      return true;
    })
    .join(" · ");
  const subtitleBlock = combinedSubtitle
    ? `subtitle:{display:true,text:${JSON.stringify(combinedSubtitle)},align:'start',color:'#64748b',font:{size:12,weight:'normal'},padding:{bottom:14}},`
    : "";

  if (isScatter) {
    const rawPts = extractScatterPoints(spec).map((p) => ({
      x: p.x,
      y: p.y,
      label: String(p.label ?? "").slice(0, 22),
      color: p.color,
    }));
    // Drop synthetic zero-conversion sentinel values (e.g. 999999 CAC) even when >=50% of points use them.
    const nonSentinelPts = rawPts.filter((p) => p.y < 100_000);
    const nonSentinelYs = nonSentinelPts.map((p) => p.y).sort((a, b) => a - b);
    const medianRealY = nonSentinelYs.length
      ? nonSentinelYs[Math.floor(nonSentinelYs.length / 2)]!
      : 0;
    const basePts =
      nonSentinelPts.length >= 2 && medianRealY > 0 && medianRealY < 10_000
        ? nonSentinelPts
        : rawPts;

    const buildScatterUrlFor = (
      ptsInput: Array<{ x: number; y: number; label: string; color?: string }>,
      includeTarget: boolean,
      showDatalabels: boolean,
    ) => {
      const pointColors = ptsInput.map(
        (p) =>
          p.color ??
          (typeof spec.targetValue === "number"
            ? p.y <= spec.targetValue
              ? "#059669"
              : "#dc2626"
            : "#2563eb"),
      );
      const scatterDatasets: Array<Record<string, unknown>> = [
        {
          label: spec.title,
          data: showDatalabels
            ? ptsInput.map(({ x, y, label }) => ({ x, y, label }))
            : ptsInput.map(({ x, y }) => ({ x, y })),
          backgroundColor: pointColors,
          borderColor: "#ffffff",
          borderWidth: 1.5,
          pointRadius: 7,
        },
      ];
      if (
        includeTarget &&
        typeof spec.targetValue === "number" &&
        Number.isFinite(spec.targetValue) &&
        ptsInput.length > 0
      ) {
        const xs = ptsInput.map((p) => p.x);
        const minX = Math.min(0, ...xs);
        const maxX = Math.max(...xs) * 1.1;
        scatterDatasets.push({
          type: "line",
          label: spec.targetLabel ?? "Target",
          data: [
            { x: minX, y: spec.targetValue },
            { x: maxX, y: spec.targetValue },
          ],
          borderColor: "#059669",
          borderDash: [6, 4],
          borderWidth: 2,
          pointRadius: 0,
          fill: false,
        });
      }
      const xTitle = spec.xLabel
        ? `,title:{display:true,text:${JSON.stringify(spec.xLabel)},color:'#475569',font:{size:11}}`
        : "";
      const yTitle = spec.yLabel
        ? `,title:{display:true,text:${JSON.stringify(spec.yLabel)},color:'#475569',font:{size:11}}`
        : "";
      const dlBlock = showDatalabels
        ? "datalabels:{display:true,align:'top',offset:4,color:'#0f172a',font:{weight:'bold',size:10},formatter:function(v){return v&&v.label?v.label:'';}}"
        : "datalabels:{display:false}";
      const scatterCfg = `{type:'scatter',data:{datasets:${JSON.stringify(scatterDatasets)}},options:{layout:{padding:{top:12,right:48,bottom:12,left:12}},scales:{x:{beginAtZero:true,grace:'12%',grid:{color:'#f1f5f9'},ticks:{color:'#64748b',font:{size:11},callback:${fmtX}}${xTitle}},y:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}${yTitle}}},plugins:{legend:{display:${scatterDatasets.length > 1},position:'bottom'},title:{display:true,text:${JSON.stringify(spec.title)},align:'start',color:'#0f172a',font:{size:16,weight:'bold'},padding:{bottom:${combinedSubtitle ? 4 : 14}}},${subtitleBlock}${dlBlock}}}}`;
      return (
        "https://quickchart.io/chart?version=4&width=780&height=360&devicePixelRatio=2&backgroundColor=%23ffffff&c=" +
        encodeURIComponent(scatterCfg)
      );
    };

    const full = buildScatterUrlFor(basePts, true, true);
    if (full.length <= 3000) return full;

    // Compact step 1: keep ALL points with shorter labels before dropping any series/campaigns.
    const shortAll = basePts.map((p) => ({ ...p, label: p.label.slice(0, 12) }));
    const compactShortAll = buildScatterUrlFor(shortAll, true, true);
    if (compactShortAll.length <= 3000) return compactShortAll;

    // Compact step 2: keep ALL points without inline datalabels (omits label strings from JSON).
    const allNoLabels = buildScatterUrlFor(basePts, true, false);
    if (allNoLabels.length <= 3000) return allNoLabels;

    const allLean = buildScatterUrlFor(basePts, false, false);
    if (allLean.length <= 3000) return allLean;

    // Compact step 3: trim to top-8 highest-spend points, keeping the target line if it fits <= 3000 chars.
    const top8 = [...basePts].sort((a, b) => b.x - a.x).slice(0, 8);
    const top8WithTarget = buildScatterUrlFor(top8, true, false);
    if (top8WithTarget.length <= 3000) return top8WithTarget;
    return buildScatterUrlFor(top8, false, false);
  }

  const rawValues = spec.values ?? [];
  const effectiveLabels = spec.labels.map((lbl, idx) => {
    let next = lbl;
    if (kind === "funnel" && idx > 0 && rawValues[idx - 1] && rawValues[idx - 1]! > 0) {
      const stepPct = Math.round(((rawValues[idx] ?? 0) / rawValues[idx - 1]!) * 100);
      next = `${lbl} (${stepPct}%)`;
    }
    if (
      typeof spec.partialDayIndex === "number" &&
      idx === spec.partialDayIndex &&
      !/partial/i.test(next)
    ) {
      next = `${next} (partial)`;
    }
    return next;
  });

  const baseColors =
    kind === "funnel"
      ? rawValues.map(
          (_, idx) => SERIES_PALETTE[Math.min(idx, SERIES_PALETTE.length - 1)] ?? "#0f172a",
        )
      : pickBarColors(rawValues, effectiveLabels, unit).map((c, idx) =>
          typeof spec.partialDayIndex === "number" && idx === spec.partialDayIndex ? "#f59e0b" : c,
        );

  let datasets: Array<Record<string, unknown>>;
  let hasSecondaryAxis = false;

  if (isWaterfall) {
    let running = 0;
    const ranges: Array<[number, number]> = [];
    const wfColors: string[] = [];
    rawValues.forEach((v, idx) => {
      if (idx === 0) {
        ranges.push([0, v]);
        running = v;
        wfColors.push("#1e293b");
      } else if (idx === rawValues.length - 1) {
        ranges.push([0, v]);
        wfColors.push("#0f172a");
      } else {
        const start = running;
        const end = running + v;
        ranges.push([Math.min(start, end), Math.max(start, end)]);
        running = end;
        wfColors.push(v >= 0 ? "#059669" : "#dc2626");
      }
    });
    datasets = [
      {
        label: spec.title,
        data: ranges,
        backgroundColor: wfColors,
        borderRadius: 6,
        barThickness: 28,
      },
    ];
  } else if (spec.datasets && spec.datasets.length > 0) {
    datasets = spec.datasets.map((ds, idx) => {
      const dsData = ds.data ?? ds.values ?? [];
      const dsType = ds.type ?? (isLine ? "line" : isCombo && idx > 0 ? "line" : "bar");
      const color = ds.color ?? SERIES_PALETTE[idx % SERIES_PALETTE.length]!;
      const rawAxis = ds.yAxisID;
      const yAxisID =
        rawAxis === "y"
          ? undefined
          : rawAxis === "y1" || (isCombo && dsType === "line") || (rawAxis && idx > 0)
            ? "y1"
            : undefined;
      if (yAxisID === "y1") hasSecondaryAxis = true;
      if (dsType === "line") {
        return {
          type: "line",
          label: ds.label,
          data: dsData,
          borderColor: color,
          backgroundColor: color,
          borderWidth: 2.5,
          pointRadius: ds.borderDash ? 0 : 4,
          tension: 0.25,
          fill: false,
          ...(ds.borderDash ? { borderDash: ds.borderDash } : {}),
          ...(yAxisID ? { yAxisID } : {}),
        };
      }
      return {
        type: "bar",
        label: ds.label,
        data: dsData,
        backgroundColor: color,
        borderRadius: 6,
        barThickness: isStacked ? 26 : 22,
        ...(yAxisID ? { yAxisID } : {}),
      };
    });
  } else if (isLine) {
    datasets = [
      {
        label: spec.title,
        data: rawValues,
        borderColor: "#0f172a",
        backgroundColor: "#0f172a",
        borderWidth: 2.5,
        pointRadius: 4,
        tension: 0.25,
        fill: false,
      },
    ];
  } else {
    datasets = [
      {
        label: spec.title,
        data: rawValues,
        backgroundColor: baseColors,
        borderRadius: 6,
        barThickness: 24,
      },
    ];
  }

  const targetAxis = hasSecondaryAxis ? "y1" : undefined;
  if (
    typeof spec.targetValue === "number" &&
    Number.isFinite(spec.targetValue) &&
    chartJsType !== "doughnut"
  ) {
    datasets.push({
      type: "line",
      label: spec.targetLabel ?? "Plan target",
      data: effectiveLabels.map(() => spec.targetValue),
      borderColor: "#059669",
      backgroundColor: "#059669",
      borderDash: [6, 4],
      borderWidth: 2,
      pointRadius: 0,
      fill: false,
      ...(targetAxis ? { yAxisID: targetAxis } : {}),
    });
  }
  if (
    typeof spec.stretchGoalValue === "number" &&
    Number.isFinite(spec.stretchGoalValue) &&
    chartJsType !== "doughnut"
  ) {
    datasets.push({
      type: "line",
      label: /stretch/i.test(spec.stretchGoalLabel ?? "")
        ? spec.stretchGoalLabel
        : `${spec.stretchGoalLabel ?? "Goal"} (stretch)`,
      data: effectiveLabels.map(() => spec.stretchGoalValue),
      borderColor: "#7c3aed",
      backgroundColor: "#7c3aed",
      borderDash: [3, 3],
      borderWidth: 2,
      pointRadius: 0,
      fill: false,
      ...(targetAxis ? { yAxisID: targetAxis } : {}),
    });
  }

  const secondaryAxisBlock = hasSecondaryAxis
    ? `,y1:{position:'right',beginAtZero:true,grace:'14%',grid:{drawOnChartArea:false},border:{display:false},ticks:{color:'#059669',font:{size:11},callback:${fmtSecondary}}}`
    : "";

  const scalesBlock =
    chartJsType === "doughnut"
      ? ""
      : isHorizontal
        ? `scales:{x:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}},y:{grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}}},`
        : `scales:{x:{${isStacked ? "stacked:true," : ""}grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}},y:{${isStacked ? "stacked:true," : ""}beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}}${secondaryAxisBlock}},`;

  const secondaryUnitDiffers = hasSecondaryAxis && (spec.secondaryUnit ?? unit) !== unit;
  const datalabelsFmt = isWaterfall
    ? `function(v,ctx){var raw=${JSON.stringify(rawValues)}[ctx.dataIndex];var prefix=ctx.dataIndex>0&&ctx.dataIndex<${rawValues.length - 1}&&raw>0?'+':'';return prefix+(${fmt})(raw);}`
    : secondaryUnitDiffers
      ? `function(v,c){return c.dataset.yAxisID==='y1'?(${fmtSecondary})(v):(${fmt})(v);}`
      : fmt;

  const buildCfg = (withDatalabels: boolean) =>
    `{type:${JSON.stringify(chartJsType)},data:{labels:${JSON.stringify(effectiveLabels)},datasets:${JSON.stringify(datasets)}},options:{${isHorizontal ? "indexAxis:'y'," : ""}layout:{padding:{top:12,right:44,bottom:12,left:12}},${scalesBlock}plugins:{legend:{display:${datasets.length > 1},position:'bottom',labels:{color:'#334155',font:{size:11}}},title:{display:true,text:${JSON.stringify(spec.title)},align:'start',color:'#0f172a',font:{size:16,weight:'bold'},padding:{bottom:${combinedSubtitle ? 4 : 14}}},${subtitleBlock}datalabels:${withDatalabels ? `{display:${!isStacked},anchor:'end',align:'end',offset:6,color:'#0f172a',font:{weight:'bold',size:11},formatter:${datalabelsFmt}}` : "{display:false}"}}}}`;

  const fullUrl =
    "https://quickchart.io/chart?version=4&width=780&height=360&devicePixelRatio=2&backgroundColor=%23ffffff&c=" +
    encodeURIComponent(buildCfg(true));
  if (fullUrl.length <= 3000) {
    return fullUrl;
  }
  if (spec.targetValue === undefined && spec.stretchGoalValue === undefined) {
    const compactUrl =
      "https://quickchart.io/chart?version=4&width=780&height=360&devicePixelRatio=2&backgroundColor=%23ffffff&c=" +
      encodeURIComponent(buildCfg(false));
    return compactUrl.length < fullUrl.length ? compactUrl : fullUrl;
  }
  const stretchText = /stretch/i.test(spec.stretchGoalLabel ?? "")
    ? spec.stretchGoalLabel
    : `${spec.stretchGoalLabel ?? "Goal"} (stretch)`;
  const extraNotes = [
    typeof spec.targetValue === "number"
      ? `${spec.targetLabel ?? "Plan"}: ${spec.targetValue}`
      : null,
    typeof spec.stretchGoalValue === "number" ? `${stretchText}: ${spec.stretchGoalValue}` : null,
  ].filter(Boolean);
  return buildQuickChartUrl({
    ...spec,
    targetValue: undefined,
    stretchGoalValue: undefined,
    subtitle: [spec.subtitle, ...extraNotes].filter(Boolean).join(" · "),
  });
}

function toSlackMrkdwn(md: string): string {
  return md
    .replace(/\*\*([^*]+)\*\*/g, "*$1*")
    .replace(/^#{1,4}\s+(.+)$/gm, "*$1*")
    .replace(/^\s*-\s+/gm, "• ")
    .trim();
}

export function stripChartTags(body: string): string {
  return stripActionButtonTags(
    body
      .split("\n")
      .filter((l) => !CHART_LINE_RE.test(l.trim()) && !parseActionButtonsLine(l))
      .join("\n")
      .trim(),
  );
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line
    .trim()
    .replace(/^\|/, "")
    .replace(/(?<!\\)\|$/, "");
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!;
    if (ch === "\\" && trimmed[i + 1] === "|") {
      cur += "|";
      i++;
    } else if (ch === "|") {
      cells.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  cells.push(cur.trim());
  return cells;
}

function stripInlineMarkdown(cell: string): string {
  return cell
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .trim();
}

function buildTableCell(raw: string, boldHeader: boolean): Record<string, unknown> {
  const isBold = boldHeader || /^\*\*.*\*\*$/.test(raw.trim());
  const clean = stripInlineMarkdown(raw) || "—";
  if (isBold) {
    return {
      type: "rich_text",
      elements: [
        {
          type: "rich_text_section",
          elements: [{ type: "text", text: clean, style: { bold: true } }],
        },
      ],
    };
  }
  return { type: "raw_text", text: clean };
}

function buildSlackTableBlock(
  headerCells: string[],
  bodyRows: string[][],
): Record<string, unknown> | null {
  const colCount = headerCells.length;
  if (colCount < 2 || colCount > 20 || bodyRows.length === 0) return null;

  const maxDataRows = 98;
  const hiddenRows = Math.max(0, bodyRows.length - maxDataRows);
  const visibleRows = bodyRows.slice(0, maxDataRows);
  const normalizedRows = visibleRows.map((row) => {
    const padded = row.slice(0, colCount);
    while (padded.length < colCount) padded.push("—");
    return padded;
  });
  if (hiddenRows > 0) {
    const noticeRow = [
      `… (+${hiddenRows} more rows omitted)`,
      ...Array.from({ length: colCount - 1 }, () => ""),
    ];
    normalizedRows.push(noticeRow);
  }

  const columnSettings = Array.from({ length: colCount }, (_, colIdx) => {
    if (colIdx === 0) return { align: "left", is_wrapped: true };
    const numericCount = normalizedRows.filter((row) =>
      NUMERIC_CELL_RE.test(stripInlineMarkdown(row[colIdx] ?? "")),
    ).length;
    return numericCount >= Math.ceil(normalizedRows.length * 0.6)
      ? { align: "right" }
      : { align: "left", is_wrapped: true };
  });

  const rows = [
    headerCells.slice(0, colCount).map((cell) => buildTableCell(cell, true)),
    ...normalizedRows.map((row) => row.map((cell) => buildTableCell(cell, false))),
  ];

  // Guard Slack's 10,000-character aggregate cell limit
  const totalChars = rows.reduce(
    (sum, row) =>
      sum +
      row.reduce((rSum, cell) => {
        if (typeof cell.text === "string") return rSum + cell.text.length;
        return rSum + JSON.stringify(cell).length;
      }, 0),
    0,
  );
  if (totalChars > 9500) return null;

  return {
    type: "table",
    column_settings: columnSettings,
    rows,
  };
}

function formatFallbackMonospaceTable(headerCells: string[], bodyRows: string[][]): string {
  const allRows = [headerCells, ...bodyRows].map((r) => r.map(stripInlineMarkdown));
  const widths = headerCells.map((_, idx) =>
    Math.min(28, Math.max(...allRows.map((r) => (r[idx] ?? "").length), 3)),
  );
  const fmtRow = (r: string[]) =>
    r.map((cell, idx) => cell.slice(0, widths[idx]).padEnd(widths[idx] ?? 3)).join("  ");
  const sep = widths.map((w) => "─".repeat(w)).join("  ");
  return (
    "```\n" +
    fmtRow(allRows[0] ?? []) +
    "\n" +
    sep +
    "\n" +
    allRows.slice(1).map(fmtRow).join("\n") +
    "\n```"
  );
}

export function hasRichSlackFormatting(body: string): boolean {
  if (body.includes("[CREATOR_ACTION:") || body.includes("[CHART:{")) return true;
  const lines = body.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    if (
      TABLE_ROW_RE.test((lines[i] ?? "").trim()) &&
      TABLE_SEP_RE.test((lines[i + 1] ?? "").trim())
    ) {
      return true;
    }
  }
  return false;
}

export function buildSlackChartMessageBlocks(
  body: string,
  context: SlackChartBlockContext = {},
): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const textBuffer: string[] = [];
  let emittedTableCount = 0;

  const flushText = () => {
    const chunk = toSlackMrkdwn(textBuffer.join("\n"));
    textBuffer.length = 0;
    if (!chunk) return;
    for (let i = 0; i < chunk.length; i += 2900) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: chunk.slice(i, i + 2900) },
      });
    }
  };

  const lines = body.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i] ?? "";
    const trimmed = rawLine.trim();

    // 0. Inline [ACTION_BUTTONS:{...}] -> parsed separately, never leaked as text
    if (parseActionButtonsLine(trimmed)) {
      continue;
    }

    // 1. Inline [CHART:{...}] -> native Slack image block
    const chartMatch = CHART_LINE_RE.exec(trimmed);
    if (chartMatch) {
      let parsed: SlackChartSpec | null = null;
      const rawJson = chartMatch[1]!.trim();
      try {
        parsed = JSON.parse(rawJson) as SlackChartSpec;
      } catch {
        if (/}\s*}$/.test(rawJson)) {
          try {
            parsed = JSON.parse(rawJson.replace(/\s*}$/, "")) as SlackChartSpec;
          } catch {
            parsed = null;
          }
        }
      }
      const hasData =
        (Array.isArray(parsed?.labels) && parsed.labels.length > 0) ||
        (parsed?.type === "scatter" && extractScatterPoints(parsed).length > 0);
      if (parsed?.title && hasData) {
        const planned = planVisual(parsed, { question: context.question });
        const compiled = planned.spec;
        if (context.threadId) {
          recordThreadVisual(context.threadId, compiled);
        }
        let url = buildQuickChartUrl(compiled);
        if (
          url.length > 3000 &&
          (compiled.type === "line" || compiled.type === "combo") &&
          Array.isArray(compiled.labels) &&
          compiled.labels.length > 5
        ) {
          const n = compiled.labels.length;
          for (const maxPts of [10, 7, 5]) {
            if (url.length <= 3000 || n <= maxPts) break;
            const stride = Math.max(1, Math.ceil((n - 1) / (maxPts - 1)));
            const indices: number[] = [];
            for (let idx = n - 1; idx >= 0; idx -= stride) {
              indices.unshift(idx);
            }
            const pick = <T>(arr: readonly T[] | undefined): T[] | undefined =>
              Array.isArray(arr) ? indices.map((idx) => arr[idx] as T) : undefined;
            const remappedPartial =
              typeof compiled.partialDayIndex === "number"
                ? indices.indexOf(compiled.partialDayIndex)
                : -1;
            const downsampled: SlackChartSpec = {
              ...compiled,
              labels: indices.map((idx) => compiled.labels[idx] ?? ""),
              values: pick(compiled.values),
              datasets: compiled.datasets?.map((ds) => ({
                ...ds,
                data: pick(ds.data),
                values: pick(ds.values),
              })),
              partialDayIndex: remappedPartial >= 0 ? remappedPartial : undefined,
            };
            url = buildQuickChartUrl(downsampled);
          }
        }
        if (url.length <= 3000) {
          flushText();
          blocks.push({
            type: "image",
            title: { type: "plain_text", text: compiled.title.slice(0, 120) },
            image_url: url,
            alt_text: compiled.title.slice(0, 120),
          });
        }
      }
      // Never leak raw [CHART:{...}] tags as plain text into Slack.
      continue;
    }

    // 2. Markdown pipe table -> native Slack Block Kit table block (max 1 per message)
    if (
      i + 1 < lines.length &&
      TABLE_ROW_RE.test(trimmed) &&
      TABLE_SEP_RE.test((lines[i + 1] ?? "").trim())
    ) {
      const headerCells = splitMarkdownTableRow(trimmed);
      const bodyRows: string[][] = [];
      let j = i + 2;
      while (j < lines.length && TABLE_ROW_RE.test((lines[j] ?? "").trim())) {
        bodyRows.push(splitMarkdownTableRow(lines[j] ?? ""));
        j++;
      }
      if (bodyRows.length > 0 && headerCells.length >= 2) {
        flushText();
        const tableBlock =
          emittedTableCount === 0 ? buildSlackTableBlock(headerCells, bodyRows) : null;
        if (tableBlock) {
          blocks.push(tableBlock);
          emittedTableCount++;
        } else {
          const fallback = formatFallbackMonospaceTable(headerCells, bodyRows);
          if (fallback.length <= 2900) {
            blocks.push({ type: "section", text: { type: "mrkdwn", text: fallback } });
          } else {
            const inner = fallback.replace(/^```\n/, "").replace(/\n```$/, "");
            for (let k = 0; k < inner.length; k += 2850) {
              blocks.push({
                type: "section",
                text: { type: "mrkdwn", text: "```\n" + inner.slice(k, k + 2850) + "\n```" },
              });
            }
          }
        }
        i = j - 1;
        continue;
      }
    }

    // 3. Horizontal rule -> native Slack divider
    if (DIVIDER_RE.test(trimmed)) {
      flushText();
      blocks.push({ type: "divider" });
      continue;
    }

    // 4. Markdown heading -> compact Slack header block
    const headingMatch = HEADING_RE.exec(trimmed);
    if (headingMatch) {
      const headingText = stripInlineMarkdown(headingMatch[1] ?? "").slice(0, 140);
      if (headingText) {
        flushText();
        blocks.push({
          type: "header",
          text: { type: "plain_text", text: headingText, emoji: true },
        });
        continue;
      }
    }

    // 5. Source caveat line -> subtle muted Slack context footer
    const caveatMatch = CAVEAT_RE.exec(trimmed);
    if (caveatMatch) {
      flushText();
      blocks.push({
        type: "context",
        elements: [{ type: "mrkdwn", text: `_${toSlackMrkdwn(trimmed)}_` }],
      });
      continue;
    }

    textBuffer.push(rawLine);
  }
  flushText();
  const explicitActionSpec = extractActionButtonsSpec(body);
  const hasChartOrTable = blocks.some((b) => b.type === "image" || b.type === "table");
  const actionBlocks = buildAnalyticalActionBlocks({
    question: context?.question,
    spec: explicitActionSpec,
    hasChartOrTable,
  });
  if (actionBlocks.length > 0 && blocks.length + actionBlocks.length <= 50) {
    blocks.push(...actionBlocks);
  }
  // Slack allows up to 50 blocks per message; surface truncation explicitly and keep any trailing caveat
  if (blocks.length <= 50) return blocks;
  const lastBlock = blocks[blocks.length - 1]!;
  const hasTrailingCaveat = lastBlock?.type === "context";
  const noticeBlock = {
    type: "context",
    elements: [
      {
        type: "mrkdwn",
        text: `_… ${blocks.length - (hasTrailingCaveat ? 48 : 49)} additional section(s) omitted to fit Slack's 50-block limit._`,
      },
    ],
  };
  return hasTrailingCaveat
    ? [...blocks.slice(0, 48), noticeBlock, lastBlock]
    : [...blocks.slice(0, 49), noticeBlock];
}
