export interface SlackChartSpec {
  type?: "bar" | "horizontalBar" | "line" | "doughnut";
  title: string;
  labels: string[];
  values?: number[];
  datasets?: Array<{ label: string; data: number[]; color?: string }>;
  unit?: string;
}

const CHART_LINE_RE = /^\[CHART:(\{.+\})\]$/;

function pickBarColors(values: number[], unit?: string): string[] {
  if (values.length === 0) return ["#0f172a"];
  const min = Math.min(...values);
  const max = Math.max(...values);
  const isCostMetric = unit === "$" || unit === "USD";
  return values.map((v) => {
    if (isCostMetric && v === min) return "#059669";
    if (isCostMetric && v === max && values.length > 2) return "#dc2626";
    return "#1e293b";
  });
}

export function buildQuickChartUrl(spec: SlackChartSpec): string {
  const chartType = spec.type ?? "horizontalBar";
  const unit = spec.unit ?? "";
  const datasets =
    spec.datasets && spec.datasets.length > 0
      ? spec.datasets.map((ds, idx) => ({
          label: ds.label,
          data: ds.data,
          backgroundColor: ds.color ?? (idx === 0 ? "#0f172a" : "#059669"),
          borderRadius: 6,
          barPercentage: 0.65,
        }))
      : [
          {
            label: spec.title,
            data: spec.values ?? [],
            backgroundColor: pickBarColors(spec.values ?? [], unit),
            borderRadius: 6,
            barPercentage: 0.62,
          },
        ];

  const cfg = {
    type: chartType,
    data: { labels: spec.labels, datasets },
    options: {
      legend: { display: datasets.length > 1, position: "bottom" },
      title: {
        display: true,
        text: spec.title,
        fontSize: 15,
        fontColor: "#0f172a",
        padding: 14,
      },
      layout: { padding: { top: 8, right: 32, bottom: 8, left: 8 } },
      scales:
        chartType === "doughnut"
          ? undefined
          : {
              xAxes: [{ gridLines: { color: "#f1f5f9" }, ticks: { beginAtZero: true, fontColor: "#475569" } }],
              yAxes: [{ gridLines: { display: false }, ticks: { beginAtZero: true, fontColor: "#0f172a", fontStyle: "bold" } }],
            },
      plugins: {
        datalabels: {
          display: true,
          anchor: "end",
          align: "end",
          color: "#0f172a",
          font: { weight: "bold", size: 11 },
        },
      },
    },
  };

  return (
    "https://quickchart.io/chart?width=760&height=360&devicePixelRatio=2&backgroundColor=%23ffffff&c=" +
    encodeURIComponent(JSON.stringify(cfg))
  );
}

function toSlackMrkdwn(md: string): string {
  return md
    .replace(/\*\*([^*]+)\*\*/g, "*$1*")
    .replace(/^#{1,4}\s+(.+)$/gm, "*$1*")
    .trim();
}

export function stripChartTags(body: string): string {
  return body
    .split("\n")
    .filter((l) => !CHART_LINE_RE.test(l.trim()))
    .join("\n")
    .trim();
}

export function buildSlackChartMessageBlocks(body: string): unknown[] {
  const blocks: unknown[] = [];
  const textBuffer: string[] = [];

  const flushText = () => {
    const chunk = toSlackMrkdwn(textBuffer.join("\n"));
    textBuffer.length = 0;
    if (!chunk) return;
    // Slack section text limit is 3000 chars
    for (let i = 0; i < chunk.length; i += 2900) {
      blocks.push({
        type: "section",
        text: { type: "mrkdwn", text: chunk.slice(i, i + 2900) },
      });
    }
  };

  for (const rawLine of body.split("\n")) {
    const match = CHART_LINE_RE.exec(rawLine.trim());
    if (match) {
      let parsed: SlackChartSpec | null = null;
      try {
        parsed = JSON.parse(match[1]!) as SlackChartSpec;
      } catch {
        parsed = null;
      }
      if (parsed && parsed.title && Array.isArray(parsed.labels) && parsed.labels.length > 0) {
        flushText();
        blocks.push({
          type: "image",
          title: { type: "plain_text", text: parsed.title.slice(0, 120) },
          image_url: buildQuickChartUrl(parsed),
          alt_text: parsed.title.slice(0, 120),
        });
        continue;
      }
    }
    textBuffer.push(rawLine);
  }
  flushText();
  return blocks;
}
