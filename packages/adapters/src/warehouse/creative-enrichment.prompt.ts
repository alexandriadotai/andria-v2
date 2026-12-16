import type { BrandAngleOntologyEntry, CreativeAssetInput } from "@rakazo/core";

export function creativeEnrichmentInstructions(): string {
  return [
    "You are a paid-media creative intelligence system classifying EVERY unique creative asset in the batch into strictly orthogonal semantic dimensions.",
    "Return ONLY one JSON object: { \"items\": [ { \"assetKey\", \"angle\", \"hook\", \"format\", \"offer\", \"creator\", \"aspectRatio\", \"confidence\", \"evidenceQuote\" } ] }.",
    "Return one output item for EVERY input assetKey in the batch — do not omit any assetKey.",
    "Rules:",
    "- angle: core psychological pain point, desire, or value proposition understood from title, body, transcript, adName, adsetName, or campaignName. When Brand Brain canonical angles are provided, you MUST assign each asset to the closest Brand Brain canonical angle (exact string match), or \"New Candidate\" only if it clearly represents a distinct strategic theme not covered by any canonical angle. NEVER put format labels (Talking Head, UGC, Static, TALKH), aspect ratios (9x16, 4x5), prices/offers ($199, 199AD), creator names (Logan), or opaque campaign/date/ID codes in angle. ONLY use \"Pending enrichment\" (confidence 0) if ALL text fields are completely opaque numeric IDs with zero semantic words.",
    "- hook: concise opening claim or hook line from the creative content (empty string if unavailable).",
    "- format: Talking Head | UGC | Static | Video | Podcast / Interview | Founder | Carousel | Unknown.",
    "- offer: explicit price, discount, or offer if present (e.g. $199/yr, Free Trial), else empty string.",
    "- creator: creator/talent name if clearly identified, else empty string.",
    "- aspectRatio: 9x16 | 4x5 | 1x1 | 16x9 | Unknown.",
    "- evidenceQuote: short verbatim word or phrase copied directly from title, body, transcript, adName, adsetName, or campaignName justifying the angle (empty string only if Pending enrichment).",
    "- confidence: 0.0 to 1.0 (>= 0.75 when clear copy/headline/concept cue; 0.55 to 0.74 when inferred from adName, adsetName, or campaignName semantic cues).",
  ].join("\n");
}

export function buildCreativeEnrichmentBatchPrompt(
  items: Array<{ assetKey: string; asset: CreativeAssetInput }>,
  ontology: BrandAngleOntologyEntry[] = [],
  brandContext?: string,
): string {
  const parts: string[] = [];
  if (brandContext?.trim()) {
    parts.push("Brand Brain context:\n" + brandContext.trim().slice(0, 1200));
  }
  if (ontology.length > 0) {
    parts.push(
      "Brand Brain canonical angles (MUST choose one of these exact strings, or \"New Candidate\"):\n" +
        ontology
          .map((t) => "- " + t.canonicalAngle + (t.description ? ": " + t.description : ""))
          .join("\n"),
    );
  }
  const payload = items.map(({ assetKey, asset }) => {
    const entry: Record<string, string> = {
      assetKey,
      adName: asset.adName,
    };
    if (asset.campaignName?.trim()) entry.campaignName = asset.campaignName.trim();
    if (asset.adsetName?.trim()) entry.adsetName = asset.adsetName.trim();
    if (asset.creativeTitle?.trim()) entry.title = asset.creativeTitle.trim();
    if (asset.creativeBody?.trim()) entry.body = asset.creativeBody.trim().slice(0, 500);
    if (asset.creativeCta?.trim()) entry.cta = asset.creativeCta.trim();
    if (asset.objectType?.trim()) entry.objectType = asset.objectType.trim();
    if (asset.mediaWidth && asset.mediaHeight) {
      entry.dimensions = asset.mediaWidth + "x" + asset.mediaHeight;
    }
    if (asset.transcript?.trim()) entry.transcript = asset.transcript.trim().slice(0, 500);
    return entry;
  });
  parts.push("Classify ALL " + items.length + " unique creative assets:\n" + JSON.stringify(payload));
  return parts.join("\n\n");
}

export function creativeEvalJudgeInstructions(): string {
  return [
    "You are the Eval-C semantic quality judge for paid-media creative enrichments.",
    "Grade each classified creative asset on 3 binary criteria (0 or 1):",
    "1. dimension_purity: angle is a genuine marketing/psychological theme (not a format, aspect ratio, price/offer, creator name, or opaque ID code).",
    "2. evidence_grounding: evidenceQuote genuinely supports the assigned angle without hallucination.",
    "3. orthogonal_accuracy: format, offer, creator, and aspectRatio are placed in their own fields cleanly.",
    "Return ONLY JSON: { \"scores\": [ { \"assetKey\", \"dimension_purity\", \"evidence_grounding\", \"orthogonal_accuracy\", \"reason\" } ], \"overall_pass\": boolean }.",
  ].join("\n");
}

export function brandTaxonomyDiscoveryInstructions(): string {
  return [
    "You are a growth strategist defining a brand's canonical creative-angle taxonomy.",
    "Given a brand's top-spending ads, cluster them into 5 to 8 mutually exclusive, high-level strategic angles.",
    "Rules:",
    "- Each canonicalAngle MUST be 2-4 words (e.g. 'Price & Value', 'Preventive Health', 'Biomarker Coverage', 'Medical Authority', 'Women\'s Health', 'Performance & Longevity', 'Seasonal Promo').",
    "- NEVER create near-duplicate angles (e.g. do NOT create 5 separate variants of Price/Value).",
    "- NEVER include formats (Talking Head, Static), aspect ratios (9x16), creator names, or internal ad codes.",
    "- Return STRICT JSON: { canonicalAngles: [{ canonicalAngle: string, description: string }] } with 5-8 items.",
  ].join("\n");
}

export function buildBrandTaxonomyDiscoveryPrompt(
  sampleAssets: readonly CreativeAssetInput[],
  brandContext = "",
): string {
  const samples = sampleAssets.slice(0, 40).map((a) => ({
    adName: a.adName,
    campaignName: a.campaignName ?? "",
    creativeTitle: a.creativeTitle ?? "",
    creativeBody: (a.creativeBody ?? "").slice(0, 300),
  }));
  return [
    brandContext ? "Brand context:\n" + brandContext : "",
    "Synthesize 5 to 8 mutually exclusive canonical creative angles for this brand from these top-spending ads:",
    JSON.stringify(samples, null, 2),
  ]
    .filter(Boolean)
    .join("\n\n");
}
