import type { ReplyPresentation } from "@alexandria/contracts";
import { planVisual } from "@alexandria/core/visual-planner";
import { recordThreadVisual } from "@alexandria/core/visual-thread-state";
import type { SlackChartSpec } from "./slack-chart-spec.js";
import { buildQuickChartUrl, extractScatterPoints } from "./slack-chart-spec.js";
import {
  buildAnalyticalActionBlocks,
  extractActionButtonsSpec,
  parseActionButtonsLine,
  stripActionButtonTags,
} from "./slack-routine-actions.js";

export type {
  PacingInput,
  PacingSummary,
  SlackChartAnnotation,
  SlackChartPoint,
  SlackChartSpec,
  SlackChartType,
  VisualFidelityContext,
  VisualFidelityResult,
} from "./slack-chart-spec.js";
export {
  buildQuickChartUrl,
  computePacingSummary,
  validateVisualFidelity,
} from "./slack-chart-spec.js";

interface SlackChartBlockContext {
  presentation?: ReplyPresentation;
  question?: string;
  threadId?: string;
}

const CHART_LINE_RE = /^\[CHART:(\{.+\})\]$/;
const TABLE_ROW_RE = /^\|.+\|$/;
const TABLE_SEP_RE = /^\|\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?$/;
const HEADING_RE = /^#{1,3}\s+(.+)$/;
const DIVIDER_RE = /^-{3,}$/;
const CAVEAT_RE = /^(?:\*{1,2})?(?:Source caveat|Caveat|Note|Attribution):(?:\*{1,2})?\s*(.+)$/i;
const NUMERIC_CELL_RE = /^[+-]?[$€£¥]?[\d,.]+[%KMBkmb]?$/;

function toSlackMrkdwn(md: string): string {
  return md
    .replace(/\*\*([^*]+)\*\*/g, "*$1*")
    .replace(/^#{1,4}\s+(.+)$/gm, "*$1*")
    .replace(/^\s*-\s+/gm, "• ")
    .trim();
}

function stripLegacyMarker(line: string) {
  const marker = line.search(/\[(?:CHART|ACTION_BUTTONS):/);
  return marker < 0 ? line : line.slice(0, marker).trimEnd();
}

export function stripChartTags(body: string): string {
  return stripActionButtonTags(body.split("\n").map(stripLegacyMarker).join("\n").trim());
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

const MARKDOWN_LINK_RE = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g;

function buildTableCell(raw: string, boldHeader: boolean): Record<string, unknown> {
  const isBold = boldHeader || /^\*\*.*\*\*$/.test(raw.trim());
  const clean = stripInlineMarkdown(raw) || "—";
  const style = isBold ? { bold: true } : undefined;
  const linkElements: Array<Record<string, unknown>> = [];
  let cursor = 0;
  for (const match of clean.matchAll(MARKDOWN_LINK_RE)) {
    const start = match.index ?? 0;
    if (start > cursor) {
      linkElements.push({
        type: "text",
        text: clean.slice(cursor, start),
        ...(style ? { style } : {}),
      });
    }
    linkElements.push({
      type: "link",
      url: match[2]!,
      text: match[1]!,
      ...(style ? { style } : {}),
    });
    cursor = start + match[0].length;
  }
  if (linkElements.length > 0) {
    if (cursor < clean.length) {
      linkElements.push({ type: "text", text: clean.slice(cursor), ...(style ? { style } : {}) });
    }
    return {
      type: "rich_text",
      elements: [{ type: "rich_text_section", elements: linkElements }],
    };
  }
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
  if (
    body.includes("[CREATOR_ACTION:") ||
    body.includes("[CHART:") ||
    body.includes("[ACTION_BUTTONS:")
  )
    return true;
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

  function appendChart(parsed: SlackChartSpec | null) {
    const hasData =
      (Array.isArray(parsed?.labels) && parsed.labels.length > 0) ||
      (parsed?.type === "scatter" && extractScatterPoints(parsed).length > 0);
    if (parsed?.title && hasData) {
      // A prepared chart must compile identically at validation and delivery, even on another thread.
      const planned = planVisual(parsed, {
        question: context.presentation ? undefined : context.question,
      });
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
  }
  const chart = context.presentation?.chart;
  if (chart) appendChart(chart.type === "scatter" ? { ...chart, labels: [] } : chart);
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
      if (!context.presentation) appendChart(parsed);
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

    textBuffer.push(stripLegacyMarker(rawLine));
  }
  flushText();
  const explicitActionSpec = context.presentation
    ? context.presentation.buttons
    : extractActionButtonsSpec(body);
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
