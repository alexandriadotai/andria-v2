import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import type {
  BrandAngleOntologyEntry,
  CreativeGoldExample,
  MultiConnectorBrandOntology,
  OntologyProposal,
  SetGovernedMetricInput,
} from "@rakazo/core";
import {
  createDefaultGoogleAdsImpressionShareDefinitions,
  createEmptyBrandOntology,
  normalizeAcquisitionMapping,
  normalizeCanonicalFormat,
  reconcileBrandOntology,
  setGovernedMetricDefinition,
} from "@rakazo/core";
import { bestEffort } from "@rakazo/logging";
import {
  invalidateBrandWarehouseTablesBySource,
  resolveBrandWarehouseDir,
} from "./brand-warehouse.js";

function ontologyPath(spaceId: string, baseDir?: string): string {
  return path.join(resolveBrandWarehouseDir(spaceId, baseDir), "brand_ontology.json");
}

function warehouseSourceForConnector(connector: string): string {
  const norm = connector.trim().toLowerCase();
  if (norm === "meta_ads" || norm === "meta") return "meta";
  if (norm === "google_ads" || norm === "google") return "google";
  if (norm === "tiktok_ads" || norm === "tiktok") return "tiktok";
  return norm.replace(/_ads$/, "");
}

export async function readBrandOntology(
  spaceId: string,
  baseDir?: string,
): Promise<MultiConnectorBrandOntology> {
  const file = ontologyPath(spaceId, baseDir);
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<MultiConnectorBrandOntology>;
    if (parsed && parsed.version === 1 && parsed.spaceId === spaceId) {
      const normalizedMappings: MultiConnectorBrandOntology["acquisitionMappings"] = {};
      for (const [connector, mapping] of Object.entries(parsed.acquisitionMappings ?? {})) {
        normalizedMappings[connector] = normalizeAcquisitionMapping(connector, mapping);
      }
      return {
        version: 1,
        spaceId,
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        anchorTruth: parsed.anchorTruth ?? null,
        acquisitionMappings: normalizedMappings,
        canonicalAngles: Array.isArray(parsed.canonicalAngles) ? parsed.canonicalAngles : [],
        brandHandles: parsed.brandHandles ?? [],
        canonicalDeliveryIdentities:
          parsed.canonicalDeliveryIdentities ??
          createEmptyBrandOntology(spaceId).canonicalDeliveryIdentities,
        creativeGold: parsed.creativeGold ?? [],
        metricDefinitions: {
          ...createDefaultGoogleAdsImpressionShareDefinitions(),
          ...(parsed.metricDefinitions ?? {}),
        },
        ...(parsed.cacDefinitions ? { cacDefinitions: parsed.cacDefinitions } : {}),
        ...(parsed.businessLineMappings
          ? { businessLineMappings: parsed.businessLineMappings }
          : {}),
        proposals: parsed.proposals ?? {},
      };
    }
  } catch {
    // First run or unreadable file -> return clean empty ontology
  }
  return createEmptyBrandOntology(spaceId);
}

async function writeBrandOntology(
  spaceId: string,
  ontology: MultiConnectorBrandOntology,
  baseDir?: string,
): Promise<void> {
  const file = ontologyPath(spaceId, baseDir);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = file + ".tmp." + process.pid + "." + Date.now();
  await writeFile(tmp, JSON.stringify(ontology, null, 2), "utf8");
  await rename(tmp, file);
}

const ontologyLocks = new Map<string, Promise<unknown>>();

function withOntologyLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = ontologyLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  ontologyLocks.set(key, next);
  void bestEffort(
    "finally",
    next.finally(() => {
      if (ontologyLocks.get(key) === next) ontologyLocks.delete(key);
    }),
  );
  return next;
}

export async function submitOntologyProposal(
  spaceId: string,
  proposal: OntologyProposal,
  baseDir?: string,
): Promise<MultiConnectorBrandOntology> {
  return withOntologyLock(ontologyPath(spaceId, baseDir), async () => {
    const existing = await readBrandOntology(spaceId, baseDir);
    const next = reconcileBrandOntology(existing, [proposal]);
    await writeBrandOntology(spaceId, next, baseDir);
    return next;
  });
}

export async function saveGovernedMetricDefinition(
  spaceId: string,
  input: SetGovernedMetricInput,
  baseDir?: string,
): Promise<{ ontology: MultiConnectorBrandOntology; invalidatedTables: string[] }> {
  return withOntologyLock(ontologyPath(spaceId, baseDir), async () => {
    const existing = await readBrandOntology(spaceId, baseDir);
    const next = setGovernedMetricDefinition(existing, input);
    await writeBrandOntology(spaceId, next, baseDir);
    const source = warehouseSourceForConnector(input.connector);
    const invalidatedTables = await invalidateBrandWarehouseTablesBySource(
      spaceId,
      [source, "brand"],
      baseDir,
    );
    return { ontology: next, invalidatedTables };
  });
}

export async function saveCanonicalAngles(
  spaceId: string,
  canonicalAngles: BrandAngleOntologyEntry[],
  baseDir?: string,
): Promise<MultiConnectorBrandOntology> {
  return withOntologyLock(ontologyPath(spaceId, baseDir), async () => {
    const existing = await readBrandOntology(spaceId, baseDir);
    const next: MultiConnectorBrandOntology = {
      ...existing,
      updatedAt: new Date().toISOString(),
      canonicalAngles,
    };
    await writeBrandOntology(spaceId, next, baseDir);
    return next;
  });
}

export async function saveCreativeGold(
  spaceId: string,
  example: CreativeGoldExample,
  baseDir?: string,
) {
  return withOntologyLock(ontologyPath(spaceId, baseDir), async () => {
    const current = await readBrandOntology(spaceId, baseDir);
    const { source, assetKey, dimension, expected } = example;
    const valid =
      dimension === "angle"
        ? current.canonicalAngles.some((a) => a.canonicalAngle === expected)
        : expected !== "Unknown" && normalizeCanonicalFormat(expected) === expected;
    if (!valid) throw new Error("Choose an existing canonical label.");
    const remaining = (current.creativeGold ?? []).filter(
      (g) => g.source !== source || g.assetKey !== assetKey || g.dimension !== dimension,
    );
    await writeBrandOntology(
      spaceId,
      { ...current, creativeGold: [...remaining, example], updatedAt: new Date().toISOString() },
      baseDir,
    );
  });
}
