export interface SlackChartSpec {
  type?: "bar" | "horizontalBar" | "line" | "doughnut";
  title: string;
  subtitle?: string;
  labels: string[];
  values?: number[];
  datasets?: Array<{ label: string; data: number[]; color?: string }>;
  unit?: string;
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

  const datasets =
    spec.datasets && spec.datasets.length > 0
      ? spec.datasets.map((ds, idx) => ({
          label: ds.label,
          data: ds.data,
          backgroundColor: ds.color ?? (idx === 0 ? "#0f172a" : "#059669"),
          borderRadius: 6,
          barThickness: 22,
        }))
      : [
          {
            label: spec.title,
            data: spec.values ?? [],
            backgroundColor: pickBarColors(spec.values ?? [], spec.labels, unit),
            borderRadius: 6,
            barThickness: 24,
          },
        ];

  const subtitleBlock = spec.subtitle
    ? `subtitle:{display:true,text:${JSON.stringify(spec.subtitle)},align:'start',color:'#64748b',font:{size:12,weight:'normal'},padding:{bottom:14}},`
    : "";

  const scalesBlock =
    chartJsType === "doughnut"
      ? ""
      : isHorizontal
        ? `scales:{x:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}},y:{grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}}},`
        : `scales:{x:{grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}},y:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}}},`;

  const cfgJs = `{type:${JSON.stringify(chartJsType)},data:{labels:${JSON.stringify(spec.labels)},datasets:${JSON.stringify(datasets)}},options:{${isHorizontal ? "indexAxis:'y'," : ""}layout:{padding:{top:12,right:44,bottom:12,left:12}},${scalesBlock}plugins:{legend:{display:${datasets.length > 1},position:'bottom',labels:{color:'#334155',font:{size:11}}},title:{display:true,text:${JSON.stringify(spec.title)},align:'start',color:'#0f172a',font:{size:16,weight:'bold'},padding:{bottom:${spec.subtitle ? 4 : 14}}},${subtitleBlock}datalabels:{display:true,anchor:'end',align:'end',offset:6,color:'#0f172a',font:{weight:'bold',size:12},formatter:${fmt}}}}}`;

  return (
    "https://quickchart.io/chart?version=4&width=780&height=360&devicePixelRatio=2&backgroundColor=%23ffffff&c=" +
    encodeURIComponent(cfgJs)
  );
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
