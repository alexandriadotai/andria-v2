import type { BrandAngleOntologyEntry, CreativeAssetInput } from "@rakazo/core";

export function creativeEnrichmentInstructions(): string {
  return [
    "You are a paid-media creative intelligence system classifying unique creative assets into strictly orthogonal semantic dimensions.",
    "Return ONLY one JSON object: { \"items\": [ { \"assetKey\", \"angle\", \"hook\", \"format\", \"offer\", \"creator\", \"aspectRatio\", \"confidence\", \"evidenceQuote\" } ] }.",
    "Rules:",
    "- angle: core psychological pain point, desire, or value proposition understood from the creative copy, headline, CTA, transcript, or clear campaign concept (prefer the Brand Brain canonical angles when provided). NEVER put format labels (Talking Head, UGC, Static, TALKH), aspect ratios (9x16, 4x5), prices/offers ($199, 199AD), creator names (Logan), or opaque campaign/date/ID codes in angle. If there is genuinely no semantic signal, set angle to \"Pending enrichment\" and confidence to 0.",
    "- hook: concise opening claim or hook line from the creative content (empty string if unavailable).",
    "- format: Talking Head | UGC | Static | Video | Podcast / Interview | Founder | Carousel | Unknown.",
    "- offer: explicit price, discount, or offer if present (e.g. $199/yr, Free Trial), else empty string.",
    "- creator: creator/talent name if clearly identified, else empty string.",
    "- aspectRatio: 9x16 | 4x5 | 1x1 | 16x9 | Unknown.",
    "- evidenceQuote: verbatim short quote from the creative content or explicit semantic cue justifying angle (empty string if Pending enrichment).",
    "- confidence: 0.0 to 1.0 (use >= 0.7 only when clearly supported by evidence).",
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
      "Brand Brain canonical angles:\n" +
        ontology
          .map((t) => "- " + t.canonicalAngle + (t.description ? ": " + t.description : ""))
          .join("\n"),
    );
  }
  const payload = items.map(({ assetKey, asset }) => ({
    assetKey,
    adName: asset.adName,
    campaignName: asset.campaignName ?? "",
    adsetName: asset.adsetName ?? "",
    title: asset.creativeTitle ?? "",
    body: (asset.creativeBody ?? "").slice(0, 600),
    cta: asset.creativeCta ?? "",
    objectType: asset.objectType ?? "",
    dimensions: asset.mediaWidth && asset.mediaHeight ? asset.mediaWidth + "x" + asset.mediaHeight : "",
    transcript: (asset.transcript ?? "").slice(0, 600),
  }));
  parts.push("Classify these unique creative assets:\n" + JSON.stringify(payload));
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
