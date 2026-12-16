import { type ExecutiveVisualSpec, compileExecutiveChartSvg } from "@rakazo/core";
import sharp from "sharp";

export async function renderExecutiveChartPng(spec: ExecutiveVisualSpec): Promise<Buffer> {
  const svg = compileExecutiveChartSvg(spec);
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
