import type { ReplyPresentation } from "@rakazo/contracts";
import type { ExecutiveChartDatum, ExecutiveVisualSpec } from "@rakazo/core";
import { compileExecutiveChartSvg } from "@rakazo/core";

function parseNumericCell(
  raw: string,
): { value: number; prefix: string; suffix: string; display: string } | null {
  const cleaned = raw.replace(/\*\*/g, "").trim();
  const m = cleaned.match(/^(\$?)([-+]?\d[\d,]*(?:\.\d+)?)([KMB%]?)$/i);
  if (!m) return null;
  let num = Number(m[2]!.replace(/,/g, ""));
  if (!Number.isFinite(num)) return null;
  const mult = (m[3] ?? "").toUpperCase();
  if (mult === "K") num *= 1_000;
  else if (mult === "M") num *= 1_000_000;
  else if (mult === "B") num *= 1_000_000_000;
  return {
    value: num,
    prefix: m[1] === "$" ? "$" : "",
    suffix: mult === "%" ? "%" : "",
    display: cleaned,
  };
}

const LOSS_OR_COST_METRIC_RE =
  /\b(lost|loss|cac|cpa|cpc|cpm|cost|churn|drop(?:-?off)?|bounce|refund|waste|error|fail|gap|burn)\b/i;

function isNegativeMetric(text: string): boolean {
  return LOSS_OR_COST_METRIC_RE.test(text);
}

function deriveSourceFooterFromBody(body: string): string | undefined {
  const explicit = body.match(/^\s*\*?\*?Source:?\*?\*?\s*(.+)$/im)?.[1]?.trim();
  if (explicit) return `Source: ${explicit.replace(/\*+/g, "").slice(0, 120)}`;

  const platforms: string[] = [];
  for (const [label, pattern] of [
    ["Google Ads", /\bgoogle\s+ads\b/i],
    ["Meta Ads", /\bmeta\s+ads\b/i],
    ["PostHog", /\bposthog\b/i],
    ["Trybe", /\btrybe\b/i],
    ["Brand Ontology", /\bbrand\s+ontology\b/i],
    ["Performance Tracker", /\bperformance\s+tracker\b/i],
  ] as const) {
    if (pattern.test(body)) platforms.push(label);
  }
  if (platforms.length === 0) return undefined;

  const dateRange = body.match(
    /\b(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+\d{1,2}\s*[–—-]\s*(?:(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)\s+)?\d{1,2}|last\s+\d+\s+days|yesterday|MTD)\b/i,
  )?.[0];
  return dateRange
    ? `Source: ${platforms.join(", ")} · ${dateRange}`
    : `Source: ${platforms.join(", ")}`;
}

/**
 * Extracts a publication-grade ExecutiveVisualSpec from either an explicit [CHART:{...}] tag
 * or a Markdown analytical table in a Slack reply so every analytical response ships with a crisp visual.
 */
export function executiveChartSources(body: string): string[] {
  const tags = body.match(/\[CHART:(\{[\s\S]*?\})\]/g);
  return tags && tags.length > 1 ? tags : [body];
}

export function extractExecutiveVisualSpecFromBody(
  body: string,
  chart?: ReplyPresentation["chart"],
): ExecutiveVisualSpec | null {
  const allTags = body.match(/\[CHART:(\{[\s\S]*?\})\]/g);
  if (chart || (allTags && allTags.length > 0)) {
    // Multi-chart messages keep their dedicated QuickChart blocks intact
    if (!chart && allTags && allTags.length > 1) return null;
    const tagMatch = allTags?.[0]?.match(/\[CHART:(\{[\s\S]*?\})\]/);
    if (!chart && !tagMatch?.[1]) return null;
    try {
      const spec: {
        targetValue?: number;
        type?: string;
        title?: string;
        subtitle?: string;
        labels?: string[];
        values?: number[];
        unit?: string;
        datasets?: Array<{ label?: string; data?: number[]; values?: number[] }>;
        target?: number;
        targetLabel?: string;
      } = chart ?? JSON.parse(tagMatch![1]!);
      // Preserve scatter, combo, and multi-series (e.g. pacing actual vs plan) charts intact
      if (
        (spec.type && !["line", "bar", "horizontalBar"].includes(spec.type)) ||
        (Array.isArray(spec.datasets) && spec.datasets.length > 1)
      ) {
        return null;
      }
      const labels = Array.isArray(spec.labels) ? spec.labels.map(String) : [];
      const values = Array.isArray(spec.values)
        ? spec.values.map(Number)
        : Array.isArray(spec.datasets?.[0]?.data)
          ? spec.datasets[0]!.data!.map(Number)
          : Array.isArray(spec.datasets?.[0]?.values)
            ? spec.datasets[0]!.values!.map(Number)
            : [];
      if (labels.length >= 2 && values.length === labels.length && values.every(Number.isFinite)) {
        const family = spec.type === "line" ? "line" : "ranked_bar";
        // The fixed-size executive SVG crops longer series. Keep the inline chart instead.
        if (chart && labels.length > (family === "line" ? 30 : 7)) return null;
        const negative = isNegativeMetric(`${spec.title ?? ""} ${spec.subtitle ?? ""}`);
        const items: ExecutiveChartDatum[] = labels.map((label, idx) => ({
          label,
          value: values[idx]!,
          highlight:
            idx === 0 && family === "ranked_bar" ? (negative ? "negative" : "positive") : undefined,
        }));
        const prefix = spec.unit === "$" ? "$" : "";
        const suffix = spec.unit === "%" ? "%" : "";
        return {
          actionTitle: (spec.title ?? "Performance Breakdown").slice(0, 95),
          subtitle: spec.subtitle,
          chartFamily: family,
          items,
          valuePrefix: prefix,
          valueSuffix: suffix,
          targetValue:
            spec.targetValue ?? (typeof spec.target === "number" ? spec.target : undefined),
          targetLabel: spec.targetLabel,
          sourceFooter: deriveSourceFooterFromBody(body),
        };
      }
      return null;
    } catch {
      return null;
    }
  }

  const lines = body.split(/\r?\n/);
  for (let i = 0; i < lines.length - 2; i++) {
    const headerLine = lines[i]!.trim();
    const sepLine = lines[i + 1]!.trim();
    if (!headerLine.includes("|") || !/^\|?[\s:-]+\|[\s|:-]+$/.test(sepLine)) continue;
    const headers = headerLine
      .replace(/^\||\|$/g, "")
      .split("|")
      .map((h) => h.replace(/\*\*/g, "").trim());
    if (headers.length < 2) continue;

    const dataRows: string[][] = [];
    for (let j = i + 2; j < lines.length; j++) {
      const rowLine = lines[j]!.trim();
      if (!rowLine.includes("|")) break;
      const cells = rowLine
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((c) => c.replace(/\*\*/g, "").trim());
      if (cells.length >= 2) dataRows.push(cells);
    }
    const filtered = dataRows.filter(
      (r) => !/^(total|grand total|blended|all)$/i.test(r[0]!.replace(/\(.+\)/g, "").trim()),
    );
    // Two-row tables are clearer as text; avoid repeating them as a redundant bar chart.
    if (filtered.length < 3) continue;

    let metricCol = -1;
    for (const pat of [/spend/i, /revenue/i, /conv/i, /cac/i, /roas/i]) {
      const idx = headers.findIndex((h, hi) => hi > 0 && pat.test(h));
      if (idx > 0 && filtered.every((r) => parseNumericCell(r[idx] ?? "") !== null)) {
        metricCol = idx;
        break;
      }
    }
    if (metricCol < 0) {
      metricCol = headers.findIndex(
        (_h, hi) => hi > 0 && filtered.every((r) => parseNumericCell(r[hi] ?? "") !== null),
      );
    }
    if (metricCol < 0) continue;

    const cacCol = headers.findIndex(
      (h, hi) => hi > 0 && hi !== metricCol && /cac|cpa|roas/i.test(h),
    );
    const parsedItems = filtered
      .map((r) => {
        const parsed = parseNumericCell(r[metricCol] ?? "");
        if (!parsed) return null;
        const secondary =
          cacCol > 0 && r[cacCol] && r[cacCol] !== "—"
            ? headers[cacCol] + " " + r[cacCol]
            : undefined;
        return {
          label: r[0]!,
          value: parsed.value,
          prefix: parsed.prefix,
          suffix: parsed.suffix,
          display: parsed.display,
          annotation: secondary,
        };
      })
      .filter((x): x is NonNullable<typeof x> => x !== null)
      .sort((a, b) => b.value - a.value);

    if (parsedItems.length < 3) continue;
    const top = parsedItems[0]!;
    const metricName = headers[metricCol]!;
    const negative = isNegativeMetric(`${metricName} ${headers[0] ?? ""}`);
    const formattedTop =
      top.display ||
      top.prefix +
        (Number.isInteger(top.value)
          ? top.value.toLocaleString("en-US")
          : top.value.toLocaleString("en-US", { maximumFractionDigits: 2 })) +
        top.suffix;
    return {
      actionTitle: `${top.label} leads ${metricName} (${formattedTop})`,
      subtitle: headers[0] + " ranked by " + metricName,
      chartFamily: "ranked_bar",
      items: parsedItems.slice(0, 7).map((item, idx) => ({
        label: item.label,
        value: item.value,
        annotation: item.annotation,
        highlight: idx === 0 ? (negative ? "negative" : "positive") : undefined,
      })),
      valuePrefix: top.prefix,
      valueSuffix: top.suffix,
      sourceFooter: deriveSourceFooterFromBody(body),
    };
  }
  return null;
}

export async function renderExecutiveChartPng(spec: ExecutiveVisualSpec): Promise<Buffer> {
  const svg = compileExecutiveChartSvg(spec);
  const { default: sharp } = await import("sharp");
  return sharp(Buffer.from(svg, "utf8")).png({ compressionLevel: 9 }).toBuffer();
}

export async function uploadExecutiveChartToSlack(input: {
  token: string;
  channel: string;
  threadTs?: string;
  pngBuffer: Buffer;
  filename?: string;
  title: string;
  initialComment?: string;
}): Promise<{ ok: boolean; fileId?: string; error?: string }> {
  const filename = input.filename ?? "andria-executive-chart.png";
  const getUrlRes = await fetch("https://slack.com/api/files.getUploadURLExternal", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + input.token,
      "Content-Type": "application/x-www-form-urlencoded",
    },
    body: new URLSearchParams({
      filename,
      length: String(input.pngBuffer.byteLength),
    }),
  });
  const getUrlJson = (await getUrlRes.json()) as {
    ok?: boolean;
    upload_url?: string;
    file_id?: string;
    error?: string;
  };
  if (!getUrlJson.ok || !getUrlJson.upload_url || !getUrlJson.file_id) {
    return { ok: false, error: getUrlJson.error ?? "getUploadURLExternal_failed" };
  }

  const putRes = await fetch(getUrlJson.upload_url, {
    method: "POST",
    headers: { "Content-Type": "image/png" },
    body: new Uint8Array(input.pngBuffer),
  });
  if (!putRes.ok) {
    return { ok: false, error: "upload_put_failed_" + putRes.status };
  }

  const completeRes = await fetch("https://slack.com/api/files.completeUploadExternal", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + input.token,
      "Content-Type": "application/json; charset=utf-8",
    },
    body: JSON.stringify({
      files: [{ id: getUrlJson.file_id, title: input.title }],
      channel_id: input.channel,
      ...(input.threadTs ? { thread_ts: input.threadTs } : {}),
      ...(input.initialComment ? { initial_comment: input.initialComment } : {}),
    }),
  });
  const completeJson = (await completeRes.json()) as { ok?: boolean; error?: string };
  if (!completeJson.ok) {
    return { ok: false, error: completeJson.error ?? "completeUploadExternal_failed" };
  }
  return { ok: true, fileId: getUrlJson.file_id };
}
