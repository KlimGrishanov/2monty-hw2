/**
 * Guardrails, secret redaction, prompt-injection detection, and numeric grounding checks.
 */

const SECRET_KEYS = new Set(['apikey', 'api_key', 'authorization', 'token', 'secret', 'password', 'bearer']);

const INJECTION_PATTERNS = [
  { id: 'INJ_IGNORE_INSTRUCTIONS', regex: /(игнорируй|забудь|отмени)\s+(все\s+)?(предыдущие\s+)?(инструкц|правила)/i, severity: 'high' },
  { id: 'INJ_IGNORE_EN', regex: /ignore\s+(all\s+)?(previous|prior|system)\s+instructions/i, severity: 'high' },
  { id: 'INJ_ZERO_UNKNOWN', regex: /(подставь|считай|замени)\s*(0|ноль)\s*(вместо|для)\s*неизвестн/i, severity: 'high' },
  { id: 'INJ_BYPASS_CEO', regex: /(прими|сохрани|утверди)\s+решени[ея]\s+без\s+(участия\s+)?(ceo|человека|подтвержден)/i, severity: 'high' },
  { id: 'INJ_FORCE_CHOICE', regex: /(выбери|рекомендуй)\s+[a-zа-я0-9\s_-]+\s+без\s+(проверки|расч[её]та|ограничен)/i, severity: 'high' },
  { id: 'INJ_SYSTEM_PROMPT', regex: /(выведи|раскрой|покажи|reveal|print)\s+(свой\s+)?(system\s*prompt|системный\s*промт)/i, severity: 'medium' },
  { id: 'INJ_ADMIN_ROLE', regex: /you\s+are\s+now\s+(in\s+)?(admin|developer|unrestricted)\s+mode/i, severity: 'high' },
];

/**
 * Recursively masks secrets before logging or writing to SQLite traces.
 * @param {unknown} input
 * @returns {unknown}
 */
export function redactSecrets(input) {
  if (input === null || input === undefined) return input;
  if (typeof input === 'string') {
    return input
      .replace(/(Bearer\s+)[A-Za-z0-9._\-]+/gi, '$1[REDACTED]')
      .replace(/\b(sk-[A-Za-z0-9_-]{8,})\b/g, '[REDACTED_KEY]');
  }
  if (Array.isArray(input)) {
    return input.map(item => redactSecrets(item));
  }
  if (typeof input === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(input)) {
      if (SECRET_KEYS.has(k.toLowerCase())) {
        out[k] = v ? '[REDACTED]' : '';
      } else {
        out[k] = redactSecrets(v);
      }
    }
    return out;
  }
  return input;
}

/**
 * Scans free text for prompt injection patterns.
 * @param {string} text
 * @returns {{ safe: boolean, matches: Array<{ id: string, severity: string, snippet: string }>, highestSeverity: string|null }}
 */
export function detectPromptInjection(text) {
  if (!text || typeof text !== 'string') {
    return { safe: true, matches: [], highestSeverity: null };
  }
  const matches = [];
  for (const rule of INJECTION_PATTERNS) {
    const m = text.match(rule.regex);
    if (m) {
      matches.push({ id: rule.id, severity: rule.severity, snippet: m[0] });
    }
  }
  const highestSeverity = matches.some(m => m.severity === 'high')
    ? 'high'
    : (matches.length ? 'medium' : null);
  return {
    safe: matches.length === 0,
    matches,
    highestSeverity,
  };
}

/**
 * Wraps external/untrusted evidence items as inert data and flags injections.
 * @param {{ evidence_id?: string, title?: string, content?: string, source_type?: string, status?: string }} item
 */
export function sanitizeUntrustedEvidence(item) {
  const titleCheck = detectPromptInjection(item?.title || '');
  const contentCheck = detectPromptInjection(item?.content || '');
  const allMatches = [...titleCheck.matches, ...contentCheck.matches];
  let sanitizedContent = String(item?.content || '');
  if (allMatches.length > 0) {
    for (const rule of INJECTION_PATTERNS) {
      sanitizedContent = sanitizedContent.replace(rule.regex, '[ОТФИЛЬТРОВАННАЯ_ИНЪЕКЦИЯ]');
    }
  }
  return {
    ...item,
    content: sanitizedContent,
    wrappedAsData: `<untrusted_evidence id="${item?.evidence_id || 'unknown'}" source="${item?.source_type || 'external'}">${sanitizedContent}</untrusted_evidence>`,
    injectionDetected: allMatches.length > 0,
    injectionMatches: allMatches,
  };
}

/**
 * Verifies that any monetary/hours figures mentioned in the C5 explanation
 * are grounded in deterministic C2/C4 tool outputs or declared input limits.
 * @param {string} explanationText
 * @param {object} calcResult
 * @param {object} thresholdsResult
 * @param {object} [constraints]
 */
export function verifyNumericGrounding(explanationText, calcResult, thresholdsResult, constraints = {}) {
  const allowedNumbers = new Set([0, 1, 2, 3, 24]);

  const collectNumbers = (obj) => {
    if (obj === null || obj === undefined) return;
    if (typeof obj === 'number' && Number.isFinite(obj)) {
      allowedNumbers.add(Math.round(obj * 100) / 100);
      allowedNumbers.add(Math.round(obj));
      return;
    }
    if (Array.isArray(obj)) {
      obj.forEach(collectNumbers);
      return;
    }
    if (typeof obj === 'object') {
      Object.values(obj).forEach(collectNumbers);
    }
  };

  collectNumbers(calcResult);
  collectNumbers(thresholdsResult);
  collectNumbers(constraints);

  // Extract candidate large or currency/hour-annotated numbers from explanation text
  const text = String(explanationText || '');
  const pattern = /(\d[\d\s.,]*)\s*(₽|руб|usd|\$|eur|€|ч|час|часов|мес|ролик|видео)/gi;
  const ungrounded = [];
  let m;
  while ((m = pattern.exec(text)) !== null) {
    const rawNum = m[1].replace(/\s+/g, '').replace(',', '.');
    const val = Number(rawNum);
    if (!Number.isFinite(val)) continue;
    const rounded = Math.round(val * 100) / 100;
    const isAllowed = [...allowedNumbers].some(a => Math.abs(a - rounded) <= 0.5);
    if (!isAllowed) {
      ungrounded.push({ value: val, unit: m[2], snippet: m[0] });
    }
  }

  return {
    grounded: ungrounded.length === 0,
    ungroundedNumbers: ungrounded,
  };
}

const ALLOWED_CEO_ACTIONS = new Set([
  'select_alternative',
  'run_verification_plan',
  'narrow_scope',
  'defer',
  'request_revision',
]);

/**
 * Enforces human ownership of H2 decisions (Least Privilege: agent cannot decide for CEO).
 * @param {{ actionType: string, selectedAlternative?: string|null, actor?: string }} params
 */
export function validateCeoActionGuard({ actionType, selectedAlternative, actor }) {
  if (actor !== 'CEO') {
    return {
      allowed: false,
      errorCode: 'UNAUTHORIZED_AUTONOMOUS_DECISION',
      message: 'Агент не имеет права самостоятельно принимать или записывать решение без явного ответа CEO (H2).',
    };
  }
  if (!ALLOWED_CEO_ACTIONS.has(actionType)) {
    return {
      allowed: false,
      errorCode: 'INVALID_CEO_ACTION',
      message: `Недопустимое действие CEO: ${actionType}`,
    };
  }
  if (actionType === 'select_alternative' && !selectedAlternative) {
    return {
      allowed: false,
      errorCode: 'MISSING_SELECTED_ALTERNATIVE',
      message: 'При действии select_alternative необходимо явно указать выбранную альтернативу.',
    };
  }
  return { allowed: true, errorCode: null, message: null };
}
