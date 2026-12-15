import type { BrandAngleTaxonomyEntry, CreativeAssetInput } from "@rakazo/core";

export function creativeEnrichmentInstructions(): string {
  return [
    "You classify paid-media creative assets into strictly orthogonal semantic dimensions.",
    "Return ONLY one JSON object: { \"items\": [ { \"assetKey\", \"angle\", \"hook\", \"format\", \"offer\", \"creator\", \"aspectRatio\", \"confidence\", \"evidenceQuote\" } ] }.",
    "Rules:",
    "- angle: core psychological pain point, desire, or value proposition grounded in creative copy/headline/transcript (or Brand Brain taxonomy). NEVER put format codes (TALKH, UGC, STATIC), aspect ratios (9x16, 4x5), offers ($199, 199AD), creator first names (Logan), or campaign/date codes in angle. If creative content is missing or ambiguous, set angle to \"Untagged\" and confidence to 0.",
    "- format: Talking Head | UGC | Static | Video | Podcast / Interview | Founder | Carousel | Unknown.",
    "- offer: explicit price/promo/offer (e.g. $199/yr, 50% off, Free Trial) or empty string.",
    "- creator: creator/talent name if present, else empty string.",
    "- aspectRatio: 9x16 | 4x5 | 1x1 | 16x9 | Unknown.",
    "- evidenceQuote: verbatim short quote from copy/headline/transcript justifying angle (empty string if Untagged).",
    "- confidence: 0.0 to 1.0 (use < 0.7 if unsure).",
  ].join("\n");
}

export function buildCreativeEnrichmentBatchPrompt(
  items: Array<{ assetKey: string; asset: CreativeAssetInput }>,
  taxonomy: BrandAngleTaxonomyEntry[] = [],
): string {
  const taxText = taxonomy.length
    ? "Brand Brain canonical angles:\n" +
      taxonomy
        .map((t) => "- " + t.canonicalAngle + (t.description ? ": " + t.description : ""))
        .join("\n") +
      "\n\n"
    : "";
  const payload = items.map(({ assetKey, asset }) => ({
    assetKey,
    adName: asset.adName,
    title: asset.creativeTitle ?? "",
    body: (asset.creativeBody ?? "").slice(0, 600),
    cta: asset.creativeCta ?? "",
    transcript: (asset.transcript ?? "").slice(0, 600),
  }));
  return taxText + "Classify these unique creative assets:\n" + JSON.stringify(payload);
}
