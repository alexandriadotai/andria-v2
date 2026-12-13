export interface SlackChartAnnotation {
  label: string;
  dateOrIndex: string | number;
  kind?: "price_change" | "offer_change" | "launch" | "policy";
}

export interface SlackChartSpec {
  type?: "bar" | "horizontalBar" | "line" | "doughnut";
  title: string;
  subtitle?: string;
  labels: string[];
  values?: number[];
  datasets?: Array<{ label: string; data: number[]; color?: string; borderDash?: number[]; type?: "bar" | "line" }>;
  unit?: string;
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
  const primaryValues = spec.datasets?.[0]?.data ?? spec.values ?? [];

  if (!spec.labels || spec.labels.length === 0) {
    violations.push("Chart has no labels.");
  }
  if (primaryValues.length !== spec.labels.length) {
    violations.push(`Label count (${spec.labels.length}) does not match data count (${primaryValues.length}).`);
  }
  if (primaryValues.some((v) => !Number.isFinite(v))) {
    violations.push("Chart contains non-finite numeric values.");
  }
  if (context.hasPartialDay) {
    const hasPartialIndex =
      typeof spec.partialDayIndex === "number" &&
      spec.partialDayIndex >= 0 &&
      spec.partialDayIndex < spec.labels.length;
    const hasPartialLabel = spec.labels.some((l) => /partial|mtd|incomplete/i.test(l));
    if (!hasPartialIndex && !hasPartialLabel) {
      violations.push("Partial day is present in data but omitted from chart partialDayIndex/labels.");
    }
  }
  if (context.hasStretchGoal) {
    if (typeof spec.stretchGoalValue !== "number" || !Number.isFinite(spec.stretchGoalValue)) {
      violations.push("Stretch goal is missing from chart spec.");
    } else if (!/stretch/i.test(spec.stretchGoalLabel ?? "")) {
      violations.push("Stretch goal must be explicitly labeled as 'stretch' so it cannot read as a commitment.");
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
    metaConversionsSeparate: typeof input.metaConversions === "number" ? input.metaConversions : null,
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

export function buildQuickChartUrl(spec: SlackChartSpec): string {
  const isHorizontal = !spec.type || spec.type === "horizontalBar";
  const chartJsType = isHorizontal ? "bar" : spec.type;
  const unit = spec.unit ?? "";
  const fmt = buildFormatterExpr(unit);

  const effectiveLabels = spec.labels.map((lbl, idx) =>
    typeof spec.partialDayIndex === "number" && idx === spec.partialDayIndex && !/partial/i.test(lbl)
      ? `${lbl} (partial)`
      : lbl,
  );

  const baseColors = pickBarColors(spec.values ?? [], effectiveLabels, unit).map((c, idx) =>
    typeof spec.partialDayIndex === "number" && idx === spec.partialDayIndex ? "#f59e0b" : c,
  );

  const datasets: Array<Record<string, unknown>> =
    spec.datasets && spec.datasets.length > 0
      ? spec.datasets.map((ds, idx) => ({
          ...(ds.type ? { type: ds.type } : {}),
          label: ds.label,
          data: ds.data,
          backgroundColor: ds.color ?? (idx === 0 ? "#0f172a" : "#059669"),
          ...(ds.borderDash ? { borderDash: ds.borderDash, borderColor: ds.color ?? "#dc2626", fill: false } : {}),
          borderRadius: 6,
          barThickness: 22,
        }))
      : [
          {
            label: spec.title,
            data: spec.values ?? [],
            backgroundColor: baseColors,
            borderRadius: 6,
            barThickness: 24,
          },
        ];

  if (typeof spec.targetValue === "number" && Number.isFinite(spec.targetValue) && chartJsType !== "doughnut") {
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
    });
  }
  if (typeof spec.stretchGoalValue === "number" && Number.isFinite(spec.stretchGoalValue) && chartJsType !== "doughnut") {
    datasets.push({
      type: "line",
      label: /stretch/i.test(spec.stretchGoalLabel ?? "") ? spec.stretchGoalLabel : `${spec.stretchGoalLabel ?? "Goal"} (stretch)`,
      data: effectiveLabels.map(() => spec.stretchGoalValue),
      borderColor: "#7c3aed",
      backgroundColor: "#7c3aed",
      borderDash: [3, 3],
      borderWidth: 2,
      pointRadius: 0,
      fill: false,
    });
  }

  const annotationNote =
    spec.annotations && spec.annotations.length > 0
      ? spec.annotations.map((a) => `[${a.dateOrIndex}: ${a.label}]`).join(" · ")
      : "";
  const combinedSubtitle = [spec.subtitle, annotationNote].filter(Boolean).join(" · ");

  const subtitleBlock = combinedSubtitle
    ? `subtitle:{display:true,text:${JSON.stringify(combinedSubtitle)},align:'start',color:'#64748b',font:{size:12,weight:'normal'},padding:{bottom:14}},`
    : "";

  const scalesBlock =
    chartJsType === "doughnut"
      ? ""
      : isHorizontal
        ? `scales:{x:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}},y:{grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}}},`
        : `scales:{x:{grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}},y:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}}},`;

  const cfgJs = `{type:${JSON.stringify(chartJsType)},data:{labels:${JSON.stringify(effectiveLabels)},datasets:${JSON.stringify(datasets)}},options:{${isHorizontal ? "indexAxis:'y'," : ""}layout:{padding:{top:12,right:44,bottom:12,left:12}},${scalesBlock}plugins:{legend:{display:${datasets.length > 1},position:'bottom',labels:{color:'#334155',font:{size:11}}},title:{display:true,text:${JSON.stringify(spec.title)},align:'start',color:'#0f172a',font:{size:16,weight:'bold'},padding:{bottom:${spec.subtitle ? 4 : 14}}},${subtitleBlock}datalabels:{display:true,anchor:'end',align:'end',offset:6,color:'#0f172a',font:{weight:'bold',size:12},formatter:${fmt}}}}}`;

  const fullUrl =
    "https://quickchart.io/chart?version=4&width=780&height=360&devicePixelRatio=2&backgroundColor=%23ffffff&c=" +
    encodeURIComponent(cfgJs);
  if (fullUrl.length <= 3000 || (spec.targetValue === undefined && spec.stretchGoalValue === undefined)) {
    return fullUrl;
  }
  const stretchText = /stretch/i.test(spec.stretchGoalLabel ?? "")
    ? spec.stretchGoalLabel
    : `${spec.stretchGoalLabel ?? "Goal"} (stretch)`;
  const extraNotes = [
    typeof spec.targetValue === "number" ? `${spec.targetLabel ?? "Plan"}: ${spec.targetValue}` : null,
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
  return body
    .split("\n")
    .filter((l) => !CHART_LINE_RE.test(l.trim()))
    .join("\n")
    .trim();
}

function splitMarkdownTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "");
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

function buildSlackTableBlock(headerCells: string[], bodyRows: string[][]): Record<string, unknown> | null {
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
    const noticeRow = [`… (+${hiddenRows} more rows omitted)`, ...Array.from({ length: colCount - 1 }, () => "")];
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
  return "```\n" + fmtRow(allRows[0] ?? []) + "\n" + sep + "\n" + allRows.slice(1).map(fmtRow).join("\n") + "\n```";
}

export function hasRichSlackFormatting(body: string): boolean {
  if (body.includes("[CREATOR_ACTION:") || body.includes("[CHART:{")) return true;
  const lines = body.split("\n");
  for (let i = 0; i < lines.length - 1; i++) {
    if (TABLE_ROW_RE.test((lines[i] ?? "").trim()) && TABLE_SEP_RE.test((lines[i + 1] ?? "").trim())) {
      return true;
    }
  }
  return false;
}

export function buildSlackChartMessageBlocks(body: string): unknown[] {
  const blocks: unknown[] = [];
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

    // 1. Inline [CHART:{...}] -> native Slack image block
    const chartMatch = CHART_LINE_RE.exec(trimmed);
    if (chartMatch) {
      let parsed: SlackChartSpec | null = null;
      try {
        parsed = JSON.parse(chartMatch[1]!) as SlackChartSpec;
      } catch {
        parsed = null;
      }
      if (parsed && parsed.title && Array.isArray(parsed.labels) && parsed.labels.length > 0) {
        const url = buildQuickChartUrl(parsed);
        if (url.length <= 3000) {
          flushText();
          blocks.push({
            type: "image",
            title: { type: "plain_text", text: parsed.title.slice(0, 120) },
            image_url: url,
            alt_text: parsed.title.slice(0, 120),
          });
          continue;
        }
      }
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
        const tableBlock = emittedTableCount === 0 ? buildSlackTableBlock(headerCells, bodyRows) : null;
        if (tableBlock) {
          blocks.push(tableBlock);
          emittedTableCount++;
        } else {
          const fallback = formatFallbackMonospaceTable(headerCells, bodyRows);
          if (fallback.length <= 2900) {
            blocks.push({ type: "section", text: { type: "mrkdwn", text: fallback } });
          } else {
            const inner = fallback.replace(/^\`\`\`\n/, "").replace(/\n\`\`\`$/, "");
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
  // Slack allows up to 50 blocks per message; surface truncation explicitly and keep any trailing caveat
  if (blocks.length <= 50) return blocks;
  const lastBlock = blocks[blocks.length - 1] as { type?: string } | undefined;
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
