import { appendFile, mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import type { CreativeEnrichmentRecord } from "@alexandria/core";
import { queryBrandWarehouseSql, resolveBrandWarehouseDir } from "./brand-warehouse.js";
import { asNumber } from "./warehouse-connector.js";

const CREATIVE_CHECKPOINT_FILE = "creative_enrichments_checkpoint.jsonl";
export const activeCreativeBackfillSpaces = new Set<string>();

export async function appendCreativeEnrichmentCheckpoint(
  spaceId: string,
  records: readonly CreativeEnrichmentRecord[],
  baseDir?: string,
): Promise<void> {
  const nonPending = records.filter(
    (r) =>
      r.provenance === "multimodal_llm" ||
      r.provenance === "brand_ontology_override" ||
      r.provenance === "closed_taxonomy_fallback",
  );
  if (nonPending.length === 0) return;
  const dir = resolveBrandWarehouseDir(spaceId, baseDir);
  await mkdir(dir, { recursive: true });
  const lines = nonPending.map((r) => JSON.stringify(r)).join("\n") + "\n";
  await appendFile(path.join(dir, CREATIVE_CHECKPOINT_FILE), lines, "utf8");
}

export async function loadCreativeEnrichmentCheckpoint(
  spaceId: string,
  baseDir?: string,
): Promise<Map<string, CreativeEnrichmentRecord>> {
  const out = new Map<string, CreativeEnrichmentRecord>();
  try {
    const raw = await readFile(
      path.join(resolveBrandWarehouseDir(spaceId, baseDir), CREATIVE_CHECKPOINT_FILE),
      "utf8",
    );
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const rec = JSON.parse(trimmed) as CreativeEnrichmentRecord;
        if (rec && typeof rec.assetKey === "string" && rec.assetKey.trim()) {
          out.set(rec.assetKey.trim(), rec);
        }
      } catch {
        // Ignore truncated trailing line after an abrupt crash
      }
    }
  } catch {
    // No checkpoint file yet
  }
  return out;
}

export async function loadExistingCreativeEnrichmentCache(
  spaceId: string,
): Promise<Map<string, CreativeEnrichmentRecord>> {
  const cache = new Map<string, CreativeEnrichmentRecord>();
  try {
    const allRows: Record<string, unknown>[] = [];
    for (let page = 0; page < 10; page++) {
      const res = await queryBrandWarehouseSql({
        spaceId,
        rawPredictions: true,
        sql: `SELECT * FROM meta__creative_enrichments LIMIT 1000 OFFSET ${page * 1000}`,
        limit: 1000,
      });
      allRows.push(...res.rows);
      if (res.rows.length < 1000) break;
    }
    for (const r of allRows) {
      const assetKey = String(r.asset_key ?? "").trim();
      if (!assetKey) continue;
      cache.set(assetKey, {
        assetKey,
        adId: String(r.ad_id ?? ""),
        creativeId: String(r.creative_id ?? ""),
        angle: String(r.angle ?? "Untagged"),
        hook: String(r.hook ?? ""),
        format: String(r.format ?? "Unknown") as CreativeEnrichmentRecord["format"],
        offer: String(r.offer ?? ""),
        creator: String(r.creator ?? ""),
        aspectRatio: String(r.aspect_ratio ?? "Unknown") as CreativeEnrichmentRecord["aspectRatio"],
        deliveryIdentity: (String(r.delivery_identity ?? "").trim() || undefined) as
          | CreativeEnrichmentRecord["deliveryIdentity"]
          | undefined,
        deliveryIdentityProvenance: (String(r.delivery_identity_provenance ?? "").trim() ||
          undefined) as CreativeEnrichmentRecord["deliveryIdentityProvenance"] | undefined,
        provenance: String(
          r.provenance ?? "pending_enrichment",
        ) as CreativeEnrichmentRecord["provenance"],
        confidence: asNumber(r.confidence),
        evidenceQuote: String(r.evidence_quote ?? ""),
        contentFetched: Boolean(r.content_fetched),
        creativeTitle: String(r.creative_title ?? ""),
        creativeBody: String(r.creative_body ?? ""),
        enrichedAt: String(r.enriched_at ?? new Date().toISOString()),
      });
    }
  } catch {
    // Table does not exist yet on first cold sync
  }
  // Merge durable JSONL batch checkpoints written during any prior sync or interrupted backfill
  const checkpoint = await loadCreativeEnrichmentCheckpoint(spaceId);
  for (const [k, rec] of checkpoint.entries()) {
    const existing = cache.get(k);
    if (
      !existing ||
      existing.provenance === "pending_enrichment" ||
      existing.angle === "Untagged" ||
      (existing.format === "Unknown" && rec.format !== "Unknown") ||
      rec.provenance === "brand_ontology_override" ||
      ((!existing.deliveryIdentity || existing.deliveryIdentity === "Unknown") &&
        rec.deliveryIdentity &&
        rec.deliveryIdentity !== "Unknown")
    ) {
      cache.set(k, rec);
    }
  }
  return cache;
}
