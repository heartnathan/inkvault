/**
 * Embeddings + hybrid search.
 *
 * Default: Workers AI `@cf/google/embeddinggemma-300m` (Google, multilingual incl. 正體中文 (zh-TW)).
 * Free tier: 10,000 neurons/day.
 *
 * Configurable with env vars (all optional):
 *   EMBEDDING_PROVIDER   "workers-ai" (default) | "custom"
 *   EMBEDDING_MODEL      workers-ai: any `@cf/...` text-embedding model (default embeddinggemma-300m)
 *                        custom: the provider's model id (required)
 *   EMBEDDING_BASE_URL   custom only (required): base URL of the provider's /embeddings endpoint,
 *                        e.g. https://api.mistral.ai/v1 — the request goes to `${EMBEDDING_BASE_URL}/embeddings`
 *   EMBEDDING_API_KEY    custom only (required); SECRET — `npx wrangler secret put EMBEDDING_API_KEY`
 *   EMBEDDING_DIMENSIONS custom only, optional output dimensions (models that support it)
 *
 * The custom provider is OFF unless EMBEDDING_PROVIDER="custom" and BASE_URL, MODEL and API_KEY are set;
 * nothing about the provider is hard-coded (it only has to speak the common `/embeddings` request format:
 * POST { model, input } → { data: [{ embedding: [...] }] }).
 * Each stored vector records the model it came from; semantic search only compares vectors from the
 * active model, so after switching model re-embed with POST /api/search/reindex.
 */

import { keywordSearch } from "./fts";

export const DEFAULT_WORKERS_AI_MODEL = "@cf/google/embeddinggemma-300m";
/** @deprecated kept for compatibility; use embeddingModelId(env). */
export const EMBEDDING_MODEL = DEFAULT_WORKERS_AI_MODEL;

interface EmbeddingEnv {
  AI?: Ai;
  EMBEDDING_PROVIDER?: string;
  EMBEDDING_MODEL?: string;
  EMBEDDING_BASE_URL?: string;
  EMBEDDING_API_KEY?: string;
  EMBEDDING_DIMENSIONS?: string;
}

const clean = (v: unknown): string | undefined =>
  typeof v === "string" && v.trim() ? v.trim() : undefined;

export type EmbeddingProvider = "workers-ai" | "custom";

function customConfig(env: Env): { baseUrl: string; model: string; apiKey: string; dims?: number } | null {
  const e = env as unknown as EmbeddingEnv;
  const baseUrl = clean(e.EMBEDDING_BASE_URL)?.replace(/\/+$/, "").replace(/\/embeddings$/, "");
  const model = clean(e.EMBEDDING_MODEL);
  const apiKey = clean(e.EMBEDDING_API_KEY);
  if (!baseUrl || !model || !apiKey) return null;
  const d = Number(clean(e.EMBEDDING_DIMENSIONS));
  return { baseUrl, model, apiKey, dims: Number.isFinite(d) && d > 0 ? Math.floor(d) : undefined };
}

/** The provider actually in use (the custom one only when fully configured). */
export function embeddingProvider(env: Env): EmbeddingProvider | null {
  const e = env as unknown as EmbeddingEnv;
  const p = (clean(e.EMBEDDING_PROVIDER) ?? "workers-ai").toLowerCase();
  if (p === "custom") {
    if (customConfig(env)) return "custom";
    console.warn("[ai] EMBEDDING_PROVIDER=custom needs EMBEDDING_BASE_URL, EMBEDDING_MODEL and EMBEDDING_API_KEY; using Workers AI");
  }
  return e.AI ? "workers-ai" : null;
}

/** True when some embedding provider is available. */
export function embeddingAvailable(env: Env): boolean {
  return embeddingProvider(env) !== null;
}

/** The model id stored alongside each vector (e.g. "@cf/google/embeddinggemma-300m" or "custom:api.example.com/model@512"). */
export function embeddingModelId(env: Env): string {
  if (embeddingProvider(env) === "custom") {
    const c = customConfig(env)!;
    let host = c.baseUrl;
    try { host = new URL(c.baseUrl).host; } catch { /* keep raw */ }
    return `custom:${host}/${c.model}${c.dims ? `@${c.dims}` : ""}`;
  }
  const m = clean((env as unknown as EmbeddingEnv).EMBEDDING_MODEL);
  // Only accept a Workers AI model id here (a custom provider's model name would make AI.run fail).
  return m && m.startsWith("@cf/") ? m : DEFAULT_WORKERS_AI_MODEL;
}

function pickVector(raw: unknown): number[] | null {
  if (!Array.isArray(raw)) return null;
  if (Array.isArray(raw[0])) return raw[0] as number[];
  if (typeof raw[0] === "number") return raw as number[];
  return null;
}

async function customEmbedding(env: Env, text: string): Promise<number[] | null> {
  const c = customConfig(env);
  if (!c) return null;
  const body: Record<string, unknown> = { model: c.model, input: text };
  if (c.dims) body.dimensions = c.dims;
  const res = await fetch(`${c.baseUrl}/embeddings`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${c.apiKey}` },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    console.error("[ai] Custom embedding HTTP", res.status, (await res.text().catch(() => "")).slice(0, 200));
    return null;
  }
  const json = (await res.json().catch(() => null)) as any;
  return pickVector(json?.data?.[0]?.embedding ?? json?.data ?? json?.embedding);
}

export interface SearchResult {
  id: string;
  title: string;
  snippet?: string;
  score: number;
  source: "keyword" | "semantic" | "hybrid";
}

/**
 * Generate an embedding with the configured provider (Workers AI by default).
 * Returns null if no provider is available or the call fails.
 */
export async function generateEmbedding(env: Env, text: string): Promise<number[] | null> {
  const provider = embeddingProvider(env);
  if (!provider) return null;

  try {
    // Truncate to stay within model context limits.
    const truncated = text.slice(0, 4000) || " ";
    let vector: number[] | null;
    if (provider === "custom") {
      vector = await customEmbedding(env, truncated);
    } else {
      const response = await (env as unknown as EmbeddingEnv).AI!.run(embeddingModelId(env) as any, { text: truncated } as any);
      vector = pickVector((response as any)?.data);
      if (!vector) console.error("[ai] Unexpected embedding shape:", JSON.stringify(response).slice(0, 200));
    }
    return vector && vector.length > 0 ? vector : null;
  } catch (err) {
    console.error("[ai] Embedding generation failed:", err);
    return null;
  }
}

/**
 * Store embedding vector for a note.
 */
export async function storeEmbedding(
  db: D1Database,
  noteId: string,
  vector: number[],
  model: string,
): Promise<void> {
  const ts = Date.now();
  await db
    .prepare(
      `INSERT INTO note_embeddings (note_id, vector, model, dimensions, created_at, updated_at)
       VALUES (?1, ?2, ?3, ?4, ?5, ?5)
       ON CONFLICT(note_id) DO UPDATE SET vector = excluded.vector, model = excluded.model, updated_at = excluded.updated_at`,
    )
    .bind(noteId, JSON.stringify(vector), model, vector.length, ts)
    .run();
}

/**
 * Get embedding for a note.
 */
export async function getEmbedding(
  db: D1Database,
  noteId: string,
): Promise<{ vector: number[]; model: string } | null> {
  const row = await db
    .prepare(`SELECT vector, model FROM note_embeddings WHERE note_id = ?1`)
    .bind(noteId)
    .first<{ vector: string; model: string }>();

  if (!row) return null;

  try {
    return { vector: JSON.parse(row.vector), model: row.model };
  } catch {
    return null;
  }
}

/**
 * Cosine similarity between two vectors.
 */
export function cosineSimilarity(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

/**
 * Get all embeddings for an account.
 */
export async function getAccountEmbeddings(
  db: D1Database,
  accountId: string,
  model?: string,
): Promise<Array<{ note_id: string; vector: number[] }>> {
  const { results } = await db
    .prepare(
      `SELECT ne.note_id, ne.vector
         FROM note_embeddings ne
         JOIN notes n ON n.id = ne.note_id
        WHERE n.account_id = ?1 AND n.deleted_at IS NULL
          AND (?2 IS NULL OR ne.model = ?2)`,
    )
    .bind(accountId, model ?? null)
    .all<{ note_id: string; vector: string }>();

  return (results ?? [])
    .map((r) => {
      try {
        return { note_id: r.note_id, vector: JSON.parse(r.vector) };
      } catch {
        return null;
      }
    })
    .filter((r): r is { note_id: string; vector: number[] } => r !== null);
}

/**
 * Semantic search: find notes most similar to query embedding.
 */
export async function semanticSearch(
  db: D1Database,
  queryEmbedding: number[],
  accountId: string,
  limit: number,
  model?: string,
): Promise<SearchResult[]> {
  const embeddings = await getAccountEmbeddings(db, accountId, model);

  // Compute cosine similarity for each note.
  const scored = embeddings
    .map((e) => ({
      note_id: e.note_id,
      score: cosineSimilarity(queryEmbedding, e.vector),
    }))
    .filter((s) => s.score > 0.1) // threshold to filter noise
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  // Fetch note details.
  const results: SearchResult[] = [];
  for (const s of scored) {
    const note = await db
      .prepare(`SELECT id, title FROM notes WHERE id = ?1`)
      .bind(s.note_id)
      .first<{ id: string; title: string }>();

    if (note) {
      results.push({
        id: note.id,
        title: note.title,
        score: s.score,
        source: "semantic",
      });
    }
  }

  return results;
}

/**
 * Hybrid search: combine keyword (FTS5) and semantic results using RRF.
 */
export async function hybridSearch(
  db: D1Database,
  env: Env,
  query: string,
  accountId: string,
  limit: number = 20,
): Promise<SearchResult[]> {
  const k = 60; // RRF constant

  // Get keyword results (shared, injection-safe, CJK-aware; see worker/fts.ts).
  const snippets = new Map<string, string>();
  const hits = await keywordSearch(db, accountId, query, limit);
  const keywordResults: SearchResult[] = hits.map((r, i) => {
    if (r.snippet) snippets.set(r.id, r.snippet);
    return {
      id: r.id,
      title: r.title,
      snippet: r.snippet ?? undefined,
      score: 1 / (k + i + 1),
      source: "keyword" as const,
    };
  });

  // Get semantic results (if AI available).
  let semanticResults: SearchResult[] = [];
  if (embeddingAvailable(env)) {
    const queryEmbedding = await generateEmbedding(env, query);
    if (queryEmbedding) {
      semanticResults = await semanticSearch(db, queryEmbedding, accountId, limit, embeddingModelId(env));
      // Apply RRF scoring.
      semanticResults = semanticResults.map((r, i) => ({
        ...r,
        score: 1 / (k + i + 1),
      }));
    }
  }

  // Merge with RRF.
  const scores = new Map<string, { score: number; sources: Set<string> }>();

  for (const r of keywordResults) {
    const existing = scores.get(r.id);
    if (existing) {
      existing.score += r.score;
      existing.sources.add("keyword");
    } else {
      scores.set(r.id, { score: r.score, sources: new Set(["keyword"]) });
    }
  }

  for (const r of semanticResults) {
    const existing = scores.get(r.id);
    if (existing) {
      existing.score += r.score;
      existing.sources.add("semantic");
    } else {
      scores.set(r.id, { score: r.score, sources: new Set(["semantic"]) });
    }
  }

  // Sort by combined score and fetch full details.
  const sorted = [...scores.entries()]
    .sort((a, b) => b[1].score - a[1].score)
    .slice(0, limit);

  const finalResults: SearchResult[] = [];
  for (const [id, data] of sorted) {
    const note = await db
      .prepare(`SELECT id, title FROM notes WHERE id = ?1`)
      .bind(id)
      .first<{ id: string; title: string }>();

    if (note) {
      finalResults.push({
        id: note.id,
        title: note.title,
        snippet: snippets.get(id),
        score: data.score,
        source: data.sources.size > 1 ? "hybrid" : (data.sources.has("keyword") ? "keyword" : "semantic"),
      });
    }
  }

  return finalResults;
}
