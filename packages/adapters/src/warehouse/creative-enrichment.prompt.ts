import type { BrandAngleOntologyEntry, CreativeAssetInput } from "@rakazo/core";

export function creativeEnrichmentInstructions(): string {
  return [
    "You are a paid-media creative intelligence classifier. Classify EVERY input assetKey in the batch into compact JSON.",
    'Return ONLY one minified JSON object: {"items":[{"k":"<assetKey>","a":"<angle>","d":"<deliveryIdentity>","p":0.8,"q":"<verbatim cue>","h":"<hook>","f":"<format>","o":"<offer>","c":"<creator>","ar":"<aspectRatio>"}]}.',
    "OMIT optional keys (h, f, o, c, ar) when unknown or empty to keep output compact. Never omit any input assetKey.",
    "Rules:",
    '- a (angle): When Brand Brain canonical angles are provided, MUST be one of those EXACT canonical angle strings for EVERY asset. NEVER output "New Candidate", "Pending enrichment", or "Untagged" when canonical angles are provided — assign every ad to its closest canonical angle using title, body, transcript, adName, adsetName, campaignName, or brand positioning. NEVER put format (Talking Head, UGC, Static), aspect ratio (9x16), price ($199), creator name, or opaque codes in a.',
    '- d (deliveryIdentity): REQUIRED for EVERY asset. MUST be exactly "Partnership / Creator" (partnership, whitelisted, creator-handle, influencer-handle, collab, spark, or branded-content ads run through a creator/partner handle or campaign) OR "Brand Handle" (ads delivered from the brand\'s own owned account, including brand-run UGC/founder/studio ads).',
    "- q (evidenceQuote): 1-5 verbatim words copied directly from adName/adsetName/campaignName/title/body justifying a.",
    "- p (confidence): 0.0-1.0 (>=0.75 clear copy/concept; 0.55-0.74 inferred from ad/adset/campaign naming).",
    "- h (hook, optional): concise opening claim or hook line from the creative copy/title if clearly present.",
    "- f (required, use native media metadata or grounded creative evidence, Unknown only if unsupported): Talking Head | UGC | Static | Video | Podcast / Interview | Founder | Carousel.",
    "- o (offer, optional): explicit price/discount (e.g. $199/yr).",
    "- c (creator, optional): talent/creator name if clearly named.",
    "- ar (aspectRatio, optional): 9x16 | 4x5 | 1x1 | 16x9.",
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
      "Brand Brain canonical angles (MUST choose ONE of these exact strings for EVERY asset — NEVER output New Candidate or Pending enrichment):\n" +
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
  parts.push(
    "Classify ALL " + items.length + " unique creative assets:\n" + JSON.stringify(payload),
  );
  return parts.join("\n\n");
}

export function creativeEvalJudgeInstructions(): string {
  return [
    "You are the Eval-C semantic quality judge for paid-media creative enrichments.",
    "Grade each classified creative asset on 3 binary criteria (0 or 1):",
    "1. dimension_purity: angle is a genuine marketing/psychological theme (not a format, aspect ratio, price/offer, creator name, or opaque ID code).",
    "2. evidence_grounding: evidenceQuote genuinely supports the assigned angle without hallucination.",
    "3. orthogonal_accuracy: format, offer, creator, and aspectRatio are placed in their own fields cleanly.",
    'Return ONLY JSON: { "scores": [ { "assetKey", "dimension_purity", "evidence_grounding", "orthogonal_accuracy", "reason" } ], "overall_pass": boolean }.',
  ].join("\n");
}

export function brandTaxonomyDiscoveryInstructions(): string {
  return [
    "You are a growth strategist defining a brand's canonical creative-angle taxonomy.",
    "Given a brand's top-spending ads, cluster them into 5 to 8 mutually exclusive, high-level strategic angles.",
    "Rules:",
    "- Each canonicalAngle MUST be 2-4 words (e.g. 'Price & Value', 'Preventive Health', 'Biomarker Coverage', 'Medical Authority', 'Women's Health', 'Performance & Longevity', 'Seasonal Promo').",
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
