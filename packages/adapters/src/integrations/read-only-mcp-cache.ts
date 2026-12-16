/**
 * Bounded, tenant-scoped, write-invalidating short-TTL cache + in-flight deduplicator
 * for verified read-only remote MCP tool calls.
 */

interface ReadOnlyMcpCacheOptions {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
}

interface CacheEntry<T> {
  value: T;
  expiresAt: number;
  scopePrefix: string;
}

export function stableSerializeArgs(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => stableSerializeArgs(item)).join(",") + "]";
  }
  const keys = Object.keys(value as Record<string, unknown>).sort();
  return (
    "{" +
    keys
      .map(
        (k) => JSON.stringify(k) + ":" + stableSerializeArgs((value as Record<string, unknown>)[k]),
      )
      .join(",") +
    "}"
  );
}

function isUncacheableResult(value: unknown): boolean {
  if (value && typeof value === "object" && "structuredContent" in value) {
    const content = value.structuredContent;
    if (content && typeof content === "object" && "executionId" in content) return true;
  }
  return (
    value !== null && typeof value === "object" && (value as { isError?: unknown }).isError === true
  );
}

export class ReadOnlyMcpCache {
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private readonly entries = new Map<string, CacheEntry<unknown>>();
  private readonly inFlight = new Map<string, Promise<unknown>>();
  private hits = 0;
  private misses = 0;

  constructor(options: ReadOnlyMcpCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? 90_000;
    this.maxEntries = options.maxEntries ?? 256;
    this.now = options.now ?? (() => Date.now());
  }

  private scopePrefix(spaceId: string, installId: string): string {
    return spaceId + "::" + installId + "::";
  }

  private buildKey(spaceId: string, installId: string, toolName: string, args: unknown): string {
    return this.scopePrefix(spaceId, installId) + toolName + "::" + stableSerializeArgs(args);
  }

  invalidateScope(spaceId: string, installId: string): void {
    const prefix = this.scopePrefix(spaceId, installId);
    for (const key of this.entries.keys()) {
      if (key.startsWith(prefix)) this.entries.delete(key);
    }
  }

  async execute<T>(params: {
    spaceId: string;
    installId: string;
    toolName: string;
    args: unknown;
    readOnly: boolean;
    run: () => Promise<T>;
  }): Promise<T> {
    if (!params.readOnly) {
      this.invalidateScope(params.spaceId, params.installId);
      return params.run();
    }

    const key = this.buildKey(params.spaceId, params.installId, params.toolName, params.args);
    const nowMs = this.now();
    const cached = this.entries.get(key);
    if (cached && cached.expiresAt > nowMs) {
      this.hits++;
      // Refresh LRU position
      this.entries.delete(key);
      this.entries.set(key, cached);
      return cached.value as T;
    }
    if (cached) this.entries.delete(key);

    const existing = this.inFlight.get(key);
    if (existing) {
      this.hits++;
      return existing as Promise<T>;
    }

    this.misses++;
    const scopePrefix = this.scopePrefix(params.spaceId, params.installId);
    const promise = params
      .run()
      .then((result) => {
        if (!isUncacheableResult(result)) {
          if (this.entries.size >= this.maxEntries) {
            const oldestKey = this.entries.keys().next().value;
            if (oldestKey !== undefined) this.entries.delete(oldestKey);
          }
          this.entries.set(key, {
            value: result,
            expiresAt: this.now() + this.ttlMs,
            scopePrefix,
          });
        }
        return result;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });

    this.inFlight.set(key, promise);
    return promise;
  }

  stats(): { hits: number; misses: number; size: number } {
    return { hits: this.hits, misses: this.misses, size: this.entries.size };
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
    this.hits = 0;
    this.misses = 0;
  }
}
