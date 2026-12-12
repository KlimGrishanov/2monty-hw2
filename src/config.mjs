import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const HW2_ROOT = path.resolve(__dirname, '..');

/**
 * Parses a simple .env file without mutating existing process.env keys.
 * @param {string} envPath
 * @returns {Record<string, string>}
 */
export function loadDotEnv(envPath = path.join(HW2_ROOT, '.env')) {
  const parsed = {};
  if (!fs.existsSync(envPath)) return parsed;
  const raw = fs.readFileSync(envPath, 'utf8');
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    parsed[key] = value;
  }
  return parsed;
}

/**
 * Resolves runtime configuration combining defaults, .env, and process.env.
 * @param {Partial<Record<string, string>>} [overrides]
 */
export function loadConfig(overrides = {}) {
  const fileEnv = loadDotEnv();
  const env = { ...fileEnv, ...process.env, ...overrides };

  const apiKey = env.DI_LLM_API_KEY || env.OPENAI_API_KEY || '';
  let llmMode = (env.DI_LLM_MODE || '').toLowerCase();
  if (!llmMode) {
    llmMode = apiKey ? 'openai' : 'demo';
  }
  if (llmMode !== 'openai' && llmMode !== 'demo') {
    llmMode = 'demo';
  }

  const dbPathRaw = env.DI_DB_PATH || './data/decision_intelligence.db';
  const dbPath = path.isAbsolute(dbPathRaw) ? dbPathRaw : path.resolve(HW2_ROOT, dbPathRaw);

  return {
    port: Number(env.PORT || 3020),
    host: env.HOST || '127.0.0.1',
    dbPath,
    agentVersion: env.AGENT_VERSION || 'v1.1',
    llm: {
      mode: llmMode,
      baseUrl: (env.DI_LLM_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      apiKey,
      model: env.DI_LLM_MODEL || 'gpt-4o-mini',
      embedModel: env.DI_LLM_EMBED_MODEL || '',
    },
    harness: {
      maxClarificationLoops: Number(env.MAX_CLARIFICATION_LOOPS || 3),
      maxToolCalls: Number(env.MAX_TOOL_CALLS || 24),
      runTimeoutMs: Number(env.RUN_TIMEOUT_MS || 60000),
      llmTimeoutMs: Number(env.LLM_TIMEOUT_MS || 20000),
      llmMaxRetries: Number(env.LLM_MAX_RETRIES || 2),
      maxTokensPerRun: Number(env.MAX_TOKENS_PER_RUN || 32000),
    },
    dashboardUrl: env.DI_DASHBOARD_URL || 'http://127.0.0.1:3030',
  };
}
