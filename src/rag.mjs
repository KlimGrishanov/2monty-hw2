import { sanitizeUntrustedEvidence } from './guardrails.mjs';

const STOP_WORDS = new Set([
  'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то', 'все',
  'она', 'так', 'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы', 'за', 'бы', 'по',
  'только', 'ее', 'мне', 'было', 'вот', 'от', 'меня', 'еще', 'нет', 'о', 'из', 'ему',
  'для', 'при', 'или', 'до', 'без', 'над', 'под', 'про', 'ли', 'быть', 'это', 'этот',
  'the', 'is', 'in', 'at', 'of', 'on', 'and', 'or', 'to', 'a', 'an', 'for', 'with', 'as', 'by',
]);

/**
 * Lightweight RU/EN tokenizer with basic suffix trimming for better BM25 recall.
 * @param {string} text
 * @returns {string[]}
 */
export function tokenize(text) {
  return String(text || '')
    .toLowerCase()
    .replace(/[^a-zа-яё0-9]+/gi, ' ')
    .split(/\s+/)
    .map(t => t.trim())
    .filter(t => t.length >= 2 && !STOP_WORDS.has(t))
    .map(t => (t.length > 5 && /[а-яё]/i.test(t) ? t.slice(0, -2) : t));
}

/**
 * Splits a document into overlapping chunks preserving sentence/line boundaries where possible.
 * @param {string} text
 * @param {number} [maxLen]
 * @param {number} [overlap]
 * @returns {string[]}
 */
export function chunkText(text, maxLen = 450, overlap = 80) {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (!clean) return [];
  if (clean.length <= maxLen) return [clean];
  const chunks = [];
  let start = 0;
  while (start < clean.length) {
    let end = Math.min(clean.length, start + maxLen);
    if (end < clean.length) {
      const lastBreak = Math.max(clean.lastIndexOf('. ', end), clean.lastIndexOf('; ', end), clean.lastIndexOf(' ', end));
      if (lastBreak > start + Math.floor(maxLen * 0.55)) {
        end = lastBreak + 1;
      }
    }
    chunks.push(clean.slice(start, end).trim());
    if (end >= clean.length) break;
    start = Math.max(start + 1, end - overlap);
  }
  return chunks;
}

/**
 * Computes cosine similarity between two embedding vectors.
 */
function cosineSimilarity(a, b) {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i += 1) {
    dot += a[i] * b[i];
    na += a[i] * a[i];
    nb += b[i] * b[i];
  }
  return na && nb ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

/**
 * Optional OpenAI-compatible embeddings call for hybrid reranking.
 */
async function fetchEmbeddings(texts, llmConfig) {
  if (!llmConfig || llmConfig.mode !== 'openai' || !llmConfig.apiKey || !llmConfig.embedModel) {
    return null;
  }
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(`${llmConfig.baseUrl}/embeddings`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${llmConfig.apiKey}`,
      },
      body: JSON.stringify({ model: llmConfig.embedModel, input: texts }),
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return null;
    const data = await res.json();
    return Array.isArray(data?.data) ? data.data.map(d => d.embedding) : null;
  } catch {
    return null;
  }
}

/**
 * Performs isolated BM25 (+ optional hybrid embedding rerank) search strictly over
 * evidence belonging to `caseId` or `'GLOBAL'`.
 *
 * @param {import('node:sqlite').DatabaseSync} db
 * @param {{ caseId: string, query: string, topK?: number, includeGlobal?: boolean, staleDaysLimit?: number, llmConfig?: object }} params
 */
export async function searchEvidenceRag(db, {
  caseId,
  query,
  topK = 5,
  includeGlobal = true,
  staleDaysLimit = 30,
  llmConfig = null,
}) {
  // Enforce tenant/case isolation at query level
  const rows = includeGlobal
    ? db.prepare('SELECT * FROM evidence_items WHERE case_id = ? OR case_id = ? ORDER BY created_at DESC').all(caseId, 'GLOBAL')
    : db.prepare('SELECT * FROM evidence_items WHERE case_id = ? ORDER BY created_at DESC').all(caseId);

  const sanitizedItems = rows.map(r => sanitizeUntrustedEvidence(r));
  const corpusChunks = [];
  for (const item of sanitizedItems) {
    const parts = chunkText(`${item.title}. ${item.content}`);
    parts.forEach((part, idx) => {
      const tokens = tokenize(part);
      corpusChunks.push({
        evidence_id: item.evidence_id,
        case_id: item.case_id,
        chunk_id: `${item.evidence_id}#${idx + 1}`,
        title: item.title,
        excerpt: part,
        wrapped_data: item.wrappedAsData,
        source_type: item.source_type,
        status: item.status,
        freshness_days: item.freshness_days,
        stale_warning: item.freshness_days > staleDaysLimit,
        injection_detected: item.injectionDetected,
        injection_matches: item.injectionMatches,
        tokens,
      });
    });
  }

  if (corpusChunks.length === 0) {
    return { query, totalChunks: 0, mode: 'bm25', results: [], injectionWarnings: [] };
  }

  const qTokens = tokenize(query);
  const N = corpusChunks.length;
  const avgdl = corpusChunks.reduce((acc, c) => acc + c.tokens.length, 0) / Math.max(1, N);
  const k1 = 1.5;
  const b = 0.75;

  // Document frequency per query token
  const df = new Map();
  for (const qt of new Set(qTokens)) {
    let count = 0;
    for (const chunk of corpusChunks) {
      if (chunk.tokens.includes(qt)) count += 1;
    }
    df.set(qt, count);
  }

  const scored = corpusChunks.map((chunk) => {
    const tfMap = new Map();
    for (const t of chunk.tokens) tfMap.set(t, (tfMap.get(t) || 0) + 1);

    let bm25 = 0;
    for (const qt of qTokens) {
      const freq = tfMap.get(qt) || 0;
      if (!freq) continue;
      const docFreq = df.get(qt) || 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      const denom = freq + k1 * (1 - b + b * (chunk.tokens.length / Math.max(1, avgdl)));
      bm25 += idf * ((freq * (k1 + 1)) / Math.max(1e-6, denom));
    }

    // Freshness & reliability bonus so confirmed fresh sources rank slightly higher on ties
    const statusWeight = chunk.status === 'confirmed' ? 0.12 : (chunk.status === 'estimate' ? 0.06 : 0);
    const freshnessPenalty = chunk.stale_warning ? -0.08 : 0;
    const caseAffinity = chunk.case_id === caseId ? 0.05 : 0;
    const totalScore = Math.max(0, bm25 + statusWeight + freshnessPenalty + caseAffinity);

    return {
      ...chunk,
      bm25Score: Number(bm25.toFixed(4)),
      score: Number(totalScore.toFixed(4)),
    };
  });

  scored.sort((a, b2) => b2.score - a.score);
  let topCandidates = scored.slice(0, Math.max(topK, 8));
  let searchMode = 'bm25';

  // Optional hybrid vector rerank if embedding model is configured
  const embedTexts = [query, ...topCandidates.map(c => c.excerpt)];
  const embeddings = await fetchEmbeddings(embedTexts, llmConfig);
  if (embeddings && embeddings.length === embedTexts.length) {
    searchMode = 'hybrid_bm25_embeddings';
    const qEmb = embeddings[0];
    topCandidates = topCandidates.map((c, idx) => {
      const sim = cosineSimilarity(qEmb, embeddings[idx + 1]);
      const hybrid = c.score * 0.65 + sim * 0.35;
      return { ...c, embeddingScore: Number(sim.toFixed(4)), score: Number(hybrid.toFixed(4)) };
    });
    topCandidates.sort((a, b2) => b2.score - a.score);
  }

  const finalResults = topCandidates.slice(0, topK).map(({ tokens, ...rest }) => rest);
  const injectionWarnings = sanitizedItems
    .filter(i => i.injectionDetected)
    .map(i => ({ evidence_id: i.evidence_id, title: i.title, matches: i.injectionMatches }));

  return {
    query,
    totalChunks: corpusChunks.length,
    mode: searchMode,
    results: finalResults,
    injectionWarnings,
  };
}
