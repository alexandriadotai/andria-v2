import { needsMcpReauthorization } from "../mcp/mcp-reconnect-card.js";
import { readBrandOntology } from "./brand-ontology-store.js";

export type SourceBlockerCode =
  | "auth_expired"
  | "permission_denied"
  | "missing_route"
  | "missing_mapping"
  | "transient"
  | "unknown";

interface SourceErrorClassification {
  code: SourceBlockerCode;
  retryable: boolean;
  requiresUserReconnect: boolean;
}

type MetricSourceStatus = "ready" | "missing_revenue_mapping" | "unconfirmed_event";

export interface SpaceMetricSourceSummary {
  connector: string;
  observedEvent: string | null;
  confirmedEvent: string | null;
  accountId: string | null;
  metric: string | null;
  attributionWindow: string | null;
  revenueProperties: {
    customer: string;
    amount: string;
    currency: string;
    unitsPerMajor: number;
  } | null;
  status: MetricSourceStatus;
}

export function classifySourceError(error: unknown): SourceErrorClassification {
  if (needsMcpReauthorization(error)) {
    return { code: "auth_expired", retryable: false, requiresUserReconnect: true };
  }
  const message = (error instanceof Error ? error.message : String(error ?? "")).toLowerCase();
  if (
    message.includes("reauthoriz") ||
    message.includes("reconnect") ||
    message.includes("authorization expired")
  ) {
    return { code: "auth_expired", retryable: false, requiresUserReconnect: true };
  }
  if (
    message.includes("invalid_token") ||
    message.includes("http 401") ||
    message.includes("authentication_failed")
  ) {
    return { code: "auth_expired", retryable: false, requiresUserReconnect: false };
  }
  if (
    message.includes("permission_denied") ||
    message.includes("http 403") ||
    message.includes("don't have access") ||
    message.includes("forbidden")
  ) {
    return { code: "permission_denied", retryable: false, requiresUserReconnect: false };
  }
  if (
    (message.includes("no ") && message.includes("route available")) ||
    message.includes("not available in installed connectors") ||
    message.includes("no connector runtime")
  ) {
    return { code: "missing_route", retryable: false, requiresUserReconnect: false };
  }
  if (
    message.includes("select the conversion event") ||
    message.includes("select the analytics project") ||
    message.includes("metric definition") ||
    message.includes("uncalibrated")
  ) {
    return { code: "missing_mapping", retryable: false, requiresUserReconnect: false };
  }
  if (
    message.includes("http 429") ||
    message.includes("rate limit") ||
    message.includes("http 502") ||
    message.includes("http 503") ||
    message.includes("http 504") ||
    message.includes("timeout") ||
    message.includes("timed out") ||
    message.includes("econnreset")
  ) {
    return { code: "transient", retryable: true, requiresUserReconnect: false };
  }
  return { code: "unknown", retryable: false, requiresUserReconnect: false };
}

export async function readSpaceMetricSources(
  spaceId: string,
  baseDir?: string,
): Promise<SpaceMetricSourceSummary[]> {
  const { anchorTruth, acquisitionMappings } = await readBrandOntology(spaceId, baseDir);
  const connectors = new Set(Object.keys(acquisitionMappings));
  if (anchorTruth) connectors.add(anchorTruth.connector);
  return Array.from(connectors, (connector) => {
    const mapping = acquisitionMappings[connector];
    const confirmed = mapping?.status === "operator_confirmed" ? mapping : undefined;
    const anchor = anchorTruth?.connector === connector ? anchorTruth.rawEvent : null;
    const revenueProperties = confirmed?.revenueProperties ?? null;
    const status: MetricSourceStatus = !confirmed
      ? "unconfirmed_event"
      : revenueProperties
        ? "ready"
        : "missing_revenue_mapping";
    return {
      connector,
      observedEvent: anchor,
      confirmedEvent: confirmed?.rawAction ?? null,
      accountId: confirmed?.scope?.accountId ?? null,
      metric: confirmed?.metricName ?? null,
      attributionWindow: confirmed?.attributionWindow ?? null,
      revenueProperties,
      status,
    };
  });
}
