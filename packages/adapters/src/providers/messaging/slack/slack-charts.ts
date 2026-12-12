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
        : `scales:{x:{grid:{display:false},border:{display:false},ticks:{color:'#0f172a',font:{size:12,weight:'bold'}}},y:{beginAtZero:true,grace:'14%',grid:{color:'#f1f5f9'},border:{display:false},ticks:{color:'#64748b',font:{size:11},callback:${fmt}}}},`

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

export function buildSlackChartMessageBlocks(body: string): unknown[] {
  const blocks: unknown[] = [];
  const textBuffer: string[] = [];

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
