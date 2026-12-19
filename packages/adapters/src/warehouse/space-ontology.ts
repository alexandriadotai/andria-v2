import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";
import { bestEffort } from "@rakazo/logging";
import { resolveBrandWarehouseDir } from "./brand-warehouse.js";
import { readSpaceMetricSources } from "./source-diagnostics.js";

type SpaceEntityKind =
  | "product"
  | "creator"
  | "offer"
  | "page"
  | "funnel"
  | "owner"
  | "rule"
  | "source_of_truth";

interface SpaceEntityRecord {
  id: string;
  kind: SpaceEntityKind;
  name: string;
  aliases: string[];
  owner: string | null;
  sourceOfTruth: string | null;
  freshnessHours: number | null;
  attributes: Record<string, string | number | boolean | null>;
  updatedAt: string;
  updatedBy: string;
}

interface SpaceGoldCase {
  id: string;
  prompt: string;
  expectedEntityId: string;
  expectedFields: Record<string, string | number | boolean | null>;
  recordedAt: string;
  recordedBy: string;
}

interface SpaceOntology {
  version: 1;
  spaceId: string;
  updatedAt: string;
  entities: SpaceEntityRecord[];
  goldCases: SpaceGoldCase[];
}

interface KnownUnknown {
  code:
    | "unconfirmed_event"
    | "missing_revenue_mapping"
    | "missing_owner"
    | "missing_source_of_truth";
  subject: string;
  question: string;
}

const spaceLocks = new Map<string, Promise<unknown>>();

function withSpaceLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const prev = spaceLocks.get(key) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  spaceLocks.set(key, next);
  void bestEffort(
    "finally",
    next.finally(() => {
      if (spaceLocks.get(key) === next) spaceLocks.delete(key);
    }),
  );
  return next;
}

function spaceOntologyPath(spaceId: string, baseDir?: string): string {
  return path.join(resolveBrandWarehouseDir(spaceId, baseDir), "space_ontology.json");
}

function emptySpaceOntology(spaceId: string): SpaceOntology {
  return {
    version: 1,
    spaceId,
    updatedAt: new Date().toISOString(),
    entities: [],
    goldCases: [],
  };
}

function normalizeToken(value: string): string {
  return value.trim().toLowerCase();
}

export async function readSpaceOntology(spaceId: string, baseDir?: string): Promise<SpaceOntology> {
  const file = spaceOntologyPath(spaceId, baseDir);
  try {
    const raw = await readFile(file, "utf8");
    const parsed = JSON.parse(raw) as Partial<SpaceOntology>;
    if (parsed && parsed.version === 1 && parsed.spaceId === spaceId) {
      return {
        version: 1,
        spaceId,
        updatedAt: parsed.updatedAt ?? new Date().toISOString(),
        entities: Array.isArray(parsed.entities) ? parsed.entities : [],
        goldCases: Array.isArray(parsed.goldCases) ? parsed.goldCases : [],
      };
    }
  } catch {
    // First run or unreadable file -> return clean empty space ontology
  }
  return emptySpaceOntology(spaceId);
}

async function writeSpaceOntology(
  spaceId: string,
  ontology: SpaceOntology,
  baseDir?: string,
): Promise<void> {
  const file = spaceOntologyPath(spaceId, baseDir);
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  await writeFile(tmp, JSON.stringify(ontology, null, 2), "utf8");
  await rename(tmp, file);
}

interface UpsertSpaceEntityInput {
  id: string;
  kind: SpaceEntityKind;
  name: string;
  aliases?: string[];
  owner?: string | null;
  sourceOfTruth?: string | null;
  freshnessHours?: number | null;
  attributes?: Record<string, string | number | boolean | null>;
  updatedBy: string;
}

export async function upsertSpaceEntity(
  spaceId: string,
  input: UpsertSpaceEntityInput,
  baseDir?: string,
): Promise<SpaceOntology> {
  const id = input.id.trim();
  const name = input.name.trim();
  if (!id || !name) throw new Error("Entity id and name are required.");
  return withSpaceLock(spaceOntologyPath(spaceId, baseDir), async () => {
    const current = await readSpaceOntology(spaceId, baseDir);
    const now = new Date().toISOString();
    const record: SpaceEntityRecord = {
      id,
      kind: input.kind,
      name,
      aliases: Array.from(new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean))),
      owner: input.owner?.trim() || null,
      sourceOfTruth: input.sourceOfTruth?.trim() || null,
      freshnessHours: input.freshnessHours ?? null,
      attributes: input.attributes ?? {},
      updatedAt: now,
      updatedBy: input.updatedBy.trim() || "operator",
    };
    const entities = [...current.entities.filter((e) => e.id !== id), record];
    const next: SpaceOntology = {
      ...current,
      updatedAt: now,
      entities,
    };
    await writeSpaceOntology(spaceId, next, baseDir);
    return next;
  });
}

export async function resolveSpaceEntity(
  spaceId: string,
  query: string,
  kind?: SpaceEntityKind,
  baseDir?: string,
): Promise<SpaceEntityRecord | null> {
  const needle = normalizeToken(query);
  if (!needle) return null;
  const ontology = await readSpaceOntology(spaceId, baseDir);
  const candidates = kind ? ontology.entities.filter((e) => e.kind === kind) : ontology.entities;
  return (
    candidates.find(
      (e) =>
        normalizeToken(e.id) === needle ||
        normalizeToken(e.name) === needle ||
        e.aliases.some((alias) => normalizeToken(alias) === needle),
    ) ?? null
  );
}

interface SpaceCorrectionInput {
  entity: UpsertSpaceEntityInput;
  prompt: string;
  expectedFields: Record<string, string | number | boolean | null>;
  caseId?: string;
}

export async function recordSpaceCorrection(
  spaceId: string,
  input: SpaceCorrectionInput,
  baseDir?: string,
): Promise<{ ontology: SpaceOntology; goldCase: SpaceGoldCase }> {
  const prompt = input.prompt.trim();
  if (!prompt) throw new Error("Correction prompt is required for gold eval capture.");
  return withSpaceLock(spaceOntologyPath(spaceId, baseDir), async () => {
    const current = await readSpaceOntology(spaceId, baseDir);
    const now = new Date().toISOString();
    const id = input.entity.id.trim();
    const name = input.entity.name.trim();
    if (!id || !name) throw new Error("Entity id and name are required.");
    const updatedBy = input.entity.updatedBy.trim() || "operator";
    const record: SpaceEntityRecord = {
      id,
      kind: input.entity.kind,
      name,
      aliases: Array.from(
        new Set((input.entity.aliases ?? []).map((a) => a.trim()).filter(Boolean)),
      ),
      owner: input.entity.owner?.trim() || null,
      sourceOfTruth: input.entity.sourceOfTruth?.trim() || null,
      freshnessHours: input.entity.freshnessHours ?? null,
      attributes: input.entity.attributes ?? {},
      updatedAt: now,
      updatedBy,
    };
    const goldId = input.caseId?.trim() || `gold:${id}:${Date.now()}`;
    const goldCase: SpaceGoldCase = {
      id: goldId,
      prompt,
      expectedEntityId: id,
      expectedFields: input.expectedFields,
      recordedAt: now,
      recordedBy: updatedBy,
    };
    const next: SpaceOntology = {
      ...current,
      updatedAt: now,
      entities: [...current.entities.filter((e) => e.id !== id), record],
      goldCases: [...current.goldCases.filter((g) => g.id !== goldId), goldCase],
    };
    await writeSpaceOntology(spaceId, next, baseDir);
    return { ontology: next, goldCase };
  });
}

export async function computeKnownUnknowns(
  spaceId: string,
  baseDir?: string,
): Promise<KnownUnknown[]> {
  const [metricSources, spaceOntology] = await Promise.all([
    readSpaceMetricSources(spaceId, baseDir),
    readSpaceOntology(spaceId, baseDir),
  ]);
  const unknowns: KnownUnknown[] = [];
  for (const source of metricSources) {
    if (source.status === "unconfirmed_event") {
      unknowns.push({
        code: "unconfirmed_event",
        subject: source.connector,
        question: `Confirm the authoritative conversion event for ${source.connector}${source.observedEvent ? ` (observed: ${source.observedEvent})` : ""}.`,
      });
    } else if (
      source.status === "missing_revenue_mapping" &&
      (source.observedEvent !== null || source.attributionWindow === "default")
    ) {
      unknowns.push({
        code: "missing_revenue_mapping",
        subject: source.connector,
        question: `Confirm buyer ID, revenue amount, currency, and unit scale properties for ${source.connector}.`,
      });
    }
  }
  for (const entity of spaceOntology.entities) {
    if (
      (entity.kind === "product" || entity.kind === "offer" || entity.kind === "page") &&
      !entity.owner
    ) {
      unknowns.push({
        code: "missing_owner",
        subject: entity.id,
        question: `Who owns ${entity.kind} "${entity.name}"?`,
      });
    }
    if (
      (entity.kind === "offer" || entity.kind === "page" || entity.kind === "rule") &&
      !entity.sourceOfTruth
    ) {
      unknowns.push({
        code: "missing_source_of_truth",
        subject: entity.id,
        question: `Which connector or document is the source of truth for ${entity.kind} "${entity.name}"?`,
      });
    }
  }
  return unknowns;
}
