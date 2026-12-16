/**
 * Executive Server-Side Visual Compiler (Economist / McKinsey Grammar).
 *
 * Decouples semantic intent from visual styling: takes a typed ExecutiveVisualSpec
 * and compiles a locked, high-DPI SVG (ready for sharp -> 2x retina PNG and native Slack upload).
 */

type ExecutiveChartFamily = "ranked_bar" | "line" | "scatter";

export interface ExecutiveChartDatum {
  label: string;
  value: number;
  secondaryValue?: number;
  highlight?: "positive" | "negative" | "neutral";
  annotation?: string;
}

export interface ExecutiveVisualSpec {
  actionTitle: string;
  subtitle?: string;
  chartFamily: ExecutiveChartFamily;
  items: ExecutiveChartDatum[];
  valuePrefix?: string;
  valueSuffix?: string;
  targetValue?: number;
  targetLabel?: string;
  sourceFooter?: string;
}

function escXml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function fmtVal(n: number, prefix = "", suffix = ""): string {
  const abs = Math.abs(n);
  const core =
    abs >= 1_000_000
      ? (n / 1_000_000).toFixed(1) + "M"
      : abs >= 10_000
        ? (n / 1_000).toFixed(1) + "K"
        : abs >= 100
          ? Math.round(n).toLocaleString("en-US")
          : Number.isInteger(n)
            ? String(n)
            : n.toFixed(1);
  return prefix + core + suffix;
}

export function compileExecutiveChartSvg(spec: ExecutiveVisualSpec): string {
  const W = 1200;
  const H = 680;
  const padL = 220;
  const padR = 110;
  const padT = 130;
  const padB = 90;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;
  const prefix = spec.valuePrefix ?? "";
  const suffix = spec.valueSuffix ?? "";

  const items =
    spec.chartFamily === "ranked_bar" ? spec.items.slice(0, 7) : spec.items.slice(0, 30);
  const maxData = Math.max(1, ...items.map((d) => d.value), spec.targetValue ?? 0);
  const maxVal = maxData * 1.15;

  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">`,
    `<rect width="${W}" height="${H}" fill="#FFFFFF"/>`,
    `<rect x="0" y="0" width="${W}" height="6" fill="#0F766E"/>`,
    `<text x="48" y="56" font-family="Inter, -apple-system, BlinkMacSystemFont, sans-serif" font-size="26" font-weight="700" fill="#0F172A">${escXml(spec.actionTitle.slice(0, 95))}</text>`,
  ];

  if (spec.subtitle) {
    parts.push(
      `<text x="48" y="88" font-family="Inter, -apple-system, BlinkMacSystemFont, sans-serif" font-size="16" fill="#475569">${escXml(spec.subtitle.slice(0, 120))}</text>`,
    );
  }

  if (spec.chartFamily === "ranked_bar" && items.length > 0) {
    const rowH = Math.min(58, Math.floor(plotH / items.length));
    const barH = Math.max(22, Math.floor(rowH * 0.62));
    items.forEach((d, idx) => {
      const y = padT + idx * rowH + Math.floor((rowH - barH) / 2);
      const barW = Math.max(2, Math.round((Math.max(0, d.value) / maxVal) * plotW));
      const fill =
        d.highlight === "positive"
          ? "#0F766E"
          : d.highlight === "negative"
            ? "#DC2626"
            : idx === 0
              ? "#0F766E"
              : "#CBD5E1";
      const textWeight = idx === 0 || d.highlight ? "700" : "500";
      parts.push(
        `<text x="${padL - 16}" y="${y + barH * 0.68}" text-anchor="end" font-family="Inter, -apple-system, sans-serif" font-size="15" font-weight="${textWeight}" fill="#1E293B">${escXml(d.label.slice(0, 26))}</text>`,
        `<rect x="${padL}" y="${y}" width="${barW}" height="${barH}" rx="4" fill="${fill}"/>`,
        `<text x="${padL + barW + 10}" y="${y + barH * 0.68}" font-family="Inter, -apple-system, sans-serif" font-size="15" font-weight="600" fill="#0F172A">${escXml(fmtVal(d.value, prefix, suffix) + (d.annotation ? " · " + d.annotation : ""))}</text>`,
      );
    });
    if (typeof spec.targetValue === "number" && spec.targetValue > 0) {
      const tx = padL + Math.round((spec.targetValue / maxVal) * plotW);
      parts.push(
        `<line x1="${tx}" y1="${padT - 12}" x2="${tx}" y2="${padT + items.length * rowH + 8}" stroke="#DC2626" stroke-width="2" stroke-dasharray="6,4"/>`,
        `<text x="${tx + 6}" y="${padT - 18}" font-family="Inter, -apple-system, sans-serif" font-size="13" font-weight="600" fill="#DC2626">${escXml(spec.targetLabel ?? "Target: " + fmtVal(spec.targetValue, prefix, suffix))}</text>`,
      );
    }
  } else if (spec.chartFamily === "line" && items.length > 0) {
    const left = 96;
    const lineW = W - left - padR;
    const rawMin = Math.min(0, ...items.map((d) => d.value), spec.targetValue ?? 0);
    const rawMax = Math.max(0, ...items.map((d) => d.value), spec.targetValue ?? 0);
    const minY = rawMin < 0 ? rawMin * 1.15 : 0;
    const maxY = rawMax > 0 ? rawMax * 1.15 : 1;
    const spanY = Math.max(1e-6, maxY - minY);
    const pts = items.map((d, idx) => {
      const x = items.length === 1 ? left + lineW / 2 : left + (idx / (items.length - 1)) * lineW;
      const y = padT + plotH - ((d.value - minY) / spanY) * plotH;
      return { x, y, d };
    });
    const pathD = pts
      .map((p, i) => (i === 0 ? "M" : "L") + p.x.toFixed(1) + "," + p.y.toFixed(1))
      .join(" ");
    if (minY < 0) {
      const zeroY = padT + plotH - ((0 - minY) / spanY) * plotH;
      parts.push(
        `<line x1="${left}" y1="${zeroY.toFixed(1)}" x2="${left + lineW}" y2="${zeroY.toFixed(1)}" stroke="#94A3B8" stroke-width="1.5" stroke-dasharray="4,4"/>`,
      );
    }
    parts.push(
      `<line x1="${left}" y1="${padT + plotH}" x2="${left + lineW}" y2="${padT + plotH}" stroke="#E2E8F0" stroke-width="1.5"/>`,
      `<path d="${pathD}" fill="none" stroke="#0F766E" stroke-width="3.5" stroke-linejoin="round" stroke-linecap="round"/>`,
    );
    pts.forEach((p, idx) => {
      parts.push(`<circle cx="${p.x.toFixed(1)}" cy="${p.y.toFixed(1)}" r="5" fill="#0F766E"/>`);
      if (
        idx === 0 ||
        idx === pts.length - 1 ||
        idx % Math.max(1, Math.ceil(pts.length / 6)) === 0
      ) {
        parts.push(
          `<text x="${p.x.toFixed(1)}" y="${padT + plotH + 24}" text-anchor="middle" font-family="Inter, -apple-system, sans-serif" font-size="13" fill="#64748B">${escXml(p.d.label.slice(0, 12))}</text>`,
        );
      }
    });
    const last = pts[pts.length - 1]!;
    parts.push(
      `<text x="${(last.x + 12).toFixed(1)}" y="${(last.y + 5).toFixed(1)}" font-family="Inter, -apple-system, sans-serif" font-size="15" font-weight="700" fill="#0F766E">${escXml(fmtVal(last.d.value, prefix, suffix))}</text>`,
    );
    if (typeof spec.targetValue === "number" && Number.isFinite(spec.targetValue)) {
      const ty = padT + plotH - ((spec.targetValue - minY) / spanY) * plotH;
      parts.push(
        `<line x1="${left}" y1="${ty.toFixed(1)}" x2="${left + lineW}" y2="${ty.toFixed(1)}" stroke="#DC2626" stroke-width="2" stroke-dasharray="6,4"/>`,
        `<text x="${left + lineW}" y="${(ty - 8).toFixed(1)}" text-anchor="end" font-family="Inter, -apple-system, sans-serif" font-size="13" font-weight="600" fill="#DC2626">${escXml(spec.targetLabel ?? "Target: " + fmtVal(spec.targetValue, prefix, suffix))}</text>`,
      );
    }
  }

  if (spec.sourceFooter) {
    parts.push(
      `<line x1="48" y1="${H - 46}" x2="${W - 48}" y2="${H - 46}" stroke="#E2E8F0" stroke-width="1"/>`,
      `<text x="48" y="${H - 22}" font-family="Inter, -apple-system, sans-serif" font-size="13" fill="#64748B">${escXml(spec.sourceFooter.slice(0, 140))}</text>`,
    );
  }

  parts.push("</svg>");
  return parts.join("");
}
