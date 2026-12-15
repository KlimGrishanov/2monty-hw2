import { redactSecrets } from './guardrails.mjs';

// Reference pricing per 1M tokens (USD) for observability cost accounting
const MODEL_PRICING = {
  'gpt-4o-mini': { input: 0.15, output: 0.60 },
  'gpt-4o': { input: 2.50, output: 10.00 },
  'gpt-4.1-mini': { input: 0.40, output: 1.60 },
  'demo-deterministic-v1': { input: 0.15, output: 0.60 },
};

export function estimateCostUsd(modelName, promptTokens, completionTokens) {
  const rate = MODEL_PRICING[modelName] || MODEL_PRICING['gpt-4o-mini'];
  const cost = (promptTokens / 1_000_000) * rate.input + (completionTokens / 1_000_000) * rate.output;
  return Number(cost.toFixed(6));
}

function estimateTokens(text) {
  return Math.max(12, Math.ceil(String(text || '').length / 3.8));
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

/**
 * Generates deterministic, context-aware structured JSON for cognitive skills
 * in demo mode or as controlled fallback when an external LLM fails.
 */
function runDeterministicSkillEngine(skillId, context, faultInjection = null) {
  const caseCard = context?.caseCard || {};
  const alts = Array.isArray(caseCard.alternatives) ? caseCard.alternatives : [];
  const altNames = alts.map(a => (typeof a === 'string' ? a : a.name || a.id));
  const custom = alts.some(alt => alt?.custom === true);
  const evidence = Array.isArray(context?.ragResults) ? context.ragResults : [];
  const primaryEvidenceId = evidence[0]?.evidence_id || 'EV-INTERVIEW-01';

  switch (skillId) {
    case 'A2': {
      const rawPrompt = String(context?.prompt || caseCard.goal || '');
      const hasBudgetHint = /бюджет|огранич|дешев|недорог/i.test(rawPrompt);
      return {
        goal: caseCard.goal || rawPrompt.slice(0, 200) || 'Выбрать формат первого запуска продукта 2monty',
        owner: caseCard.owner || 'CEO 2monty',
        user_deliverable: caseCard.user_deliverable || 'Готовое смонтированное видео для Instagram из входных Video + Audio',
        scope_boundaries: caseCard.scope_boundaries || (custom
          ? 'Сравнение предоставленных вариантов по условиям кейса'
          : 'Только выбор и обоснование формата запуска; разработка и сам монтаж не входят в процесс'),
        detected_budget_signal: hasBudgetHint,
        evidence_refs: [primaryEvidenceId],
      };
    }

    case 'A3': {
      const normalizedAlts = alts.map((a) => {
        const id = typeof a === 'string' ? a : (a.id || a.name);
        const desc = typeof a === 'string' ? a : (a.description || a.name);
        const isLibrary = /library|библиотек/i.test(`${id} ${desc}`);
        return {
          id,
          name: typeof a === 'string' ? a : (a.name || id),
          delivery_mode: typeof a === 'object' && a.delivery_mode ? a.delivery_mode : desc,
          complete_deliverable: custom ? a.complete_deliverable ?? null : typeof a === 'object' && typeof a.complete_deliverable === 'boolean'
            ? a.complete_deliverable
            : !isLibrary,
          user_work_note: custom ? a.delivery_mode || 'Способ выполнения нужно уточнить' : isLibrary
            ? 'Пользователь самостоятельно связывает компоненты и собирает ролик'
            : 'Система доводит пайплайн до готового видео для публикации',
        };
      });
      return {
        normalized_alternatives: normalizedAlts,
        comparability_warning: normalizedAlts.some(a => !a.complete_deliverable)
          ? (custom ? 'Уточните, какие варианты дают требуемый результат.' : 'Внимание: альтернатива формата библиотеки компонентов выдаёт не готовый ролик, а конструктор — нельзя сравнивать затраты без учёта работы пользователя.')
          : null,
      };
    }

    case 'A4': {
      const extracted = [];
      const c = caseCard.constraints || {};
      for (const [key, val] of Object.entries(c)) {
        extracted.push({
          key,
          status: val?.status || 'unknown',
          value: val?.value ?? null,
          unit: val?.unit || null,
          source: val?.source || 'CEO interview / case input',
        });
      }
      return {
        extracted_constraints: extracted,
        priorities: caseCard.priorities || (custom
          ? ['Сопоставить расходы, трудозатраты и полноту результата']
          : ['Уложиться в бюджет запуска и время одного CEO', 'Минимизировать риск неудачи первого запуска', 'Обеспечить понятный путь пользователя до готового видео']),
        evidence_refs: evidence.slice(0, 3).map(e => e.evidence_id),
      };
    }

    case 'A6': {
      const gaps = Array.isArray(context?.materialGaps) ? context.materialGaps : [];
      const prioritized = gaps.slice(0, 4).map((g, idx) => ({
        id: `Q${idx + 1}`,
        field: g.field,
        question: g.question,
        impact: g.impact,
        allow_unknown_continue: true,
      }));
      return {
        clarification_packet: prioritized,
        summary: prioritized.length
          ? `Собрано ${prioritized.length} существенных пробелов в один пакет, чтобы не спрашивать по одному сообщению.`
          : 'Существенных пробелов, блокирующих постановку, не обнаружено.',
      };
    }

    case 'A7': {
      const answers = context?.answers || {};
      const acceptedUnknowns = [];
      const appliedUpdates = [];
      for (const [field, val] of Object.entries(answers)) {
        if (val === 'unknown' || val === null || val === '') {
          acceptedUnknowns.push(field);
        } else {
          appliedUpdates.push({ field, value: val });
        }
      }
      return {
        applied_updates: appliedUpdates,
        accepted_unknowns: acceptedUnknowns,
        note: 'Новые значения записаны только из явного ответа CEO; пропуски оставлены в статусе unknown.',
      };
    }

    case 'B2': {
      const cm = caseCard.cost_model || {};
      const breakdown = altNames.map((name) => {
        const entry = cm[name] || {};
        const unknownFields = Object.entries(entry)
          .filter(([, v]) => !v || v.status === 'unknown')
          .map(([k]) => k);
        return {
          alternative: name,
          has_numeric_model: Object.keys(entry).length > 0 && unknownFields.length < Object.keys(entry).length,
          unknown_fields: unknownFields,
          separation_rule: 'Деньги компании, часы CEO и усилия пользователя структурированы раздельно.',
        };
      });
      return {
        economics_structure: breakdown,
        evidence_refs: evidence.slice(0, 2).map(e => e.evidence_id),
      };
    }

    case 'B3': {
      if (custom) return {
        feasibility_by_alternative: alts.map(alt => ({
          alternative: alt.name,
          key_technical_load: alt.delivery_mode || 'Способ реализации требует уточнения.',
          verification_needed: 'Подтвердить трудозатраты на запуск и поддержку.',
        })),
      };
      const evaluations = altNames.map((name) => {
        const lower = name.toLowerCase();
        if (lower.includes('cloud')) {
          return {
            alternative: name,
            solo_ceo_feasibility: 'medium_risk',
            key_technical_load: 'Оркестрация очередей рендера, GPU/CPU-инфраструктура, масштабирование при всплесках нагрузки',
            verification_needed: 'Нагрузочный расчёт стоимости рендера и времени деплоя одним CEO',
            evidence_ref: primaryEvidenceId,
          };
        }
        if (lower.includes('client')) {
          return {
            alternative: name,
            solo_ceo_feasibility: 'conditional_feasible',
            key_technical_load: 'MCP-сервер, проверка и доустановка локальных фреймворков рендера на разные ОС, диагностика окружения пользователя',
            verification_needed: 'Проверка матрицы поддерживаемых ОС/GPU и процента успешной автоустановки',
            evidence_ref: primaryEvidenceId,
          };
        }
        return {
          alternative: name,
          solo_ceo_feasibility: 'high_feasibility_low_scope',
          key_technical_load: 'Поддержка совместимости компонентов и документации, но ниже нагрузка на оркестрацию',
          verification_needed: 'Проверка воспроизводимости сборки роликов пользователями без виджетов',
          evidence_ref: primaryEvidenceId,
        };
      });
      return {
        feasibility_by_alternative: evaluations,
        solo_owner_constraint: 'В команде один CEO; поддержка локальных сред и серверов конкурируют за его время.',
      };
    }

    case 'B4': {
      if (custom) return {
        user_journey_by_alternative: alts.map(alt => ({
          alternative: alt.name,
          complete_deliverable: alt.complete_deliverable,
          audience_fit_hypothesis: alt.complete_deliverable == null
            ? 'Полноту результата нужно проверить.'
            : alt.complete_deliverable ? 'По вводным даёт готовый результат.' : 'По вводным нужны дополнительные действия.',
        })),
      };
      const journeys = altNames.map((name) => {
        const lower = name.toLowerCase();
        if (lower.includes('cloud')) {
          return {
            alternative: name,
            complete_deliverable: true,
            setup_friction: 'Низкое: вход через сервис без локальной установки фреймворков',
            recurring_friction: 'Загрузка исходников и ожидание очереди рендера',
            audience_fit_hypothesis: 'Подходит нетехническим инфлюенсерам и основателям при стабильной скорости очереди',
            evidence_ref: primaryEvidenceId,
          };
        }
        if (lower.includes('client')) {
          return {
            alternative: name,
            complete_deliverable: true,
            setup_friction: 'Среднее/высокое: подключение MCP и первичная установка рендер-фреймворков на ПК пользователя',
            recurring_friction: 'Зависит от мощности компьютера пользователя; результат показан в виджетах',
            audience_fit_hypothesis: 'Гипотеза CEO об удобстве требует пилотного теста на нетехнических пользователях Instagram',
            evidence_ref: primaryEvidenceId,
          };
        }
        return {
          alternative: name,
          complete_deliverable: false,
          setup_friction: 'Высокое для конечного результата: требуется настройка собственного процесса сборки',
          recurring_friction: 'Пользователь сам связывает Sync → Cutter → Style → Captions → Motion → SFX → Audio',
          audience_fit_hypothesis: 'Риск отвала нетехнических пользователей из-за неполной готовности результата',
          evidence_ref: primaryEvidenceId,
        };
      });
      return {
        user_journey_by_alternative: journeys,
      };
    }

    case 'B5': {
      return {
        consolidated_version: caseCard.version || 1,
        branches_merged: ['economics', 'feasibility', 'user_journey'],
        matrix_summary: `Сведены три независимые ветки по версии условий v${caseCard.version || 1} для вариантов: ${altNames.join(', ')}.`,
        evidence_refs: evidence.map(e => e.evidence_id),
      };
    }

    case 'B6': {
      const calc = context?.calcResult || {};
      const checks = context?.constraintsResult?.byAlternative || {};
      const contradictions = [];
      let requiresExternalVerification = false;

      if (calc.status !== 'calculated') {
        contradictions.push({
          id: 'CONTR_MISSING_ECONOMICS',
          severity: 'high',
          message: 'Экономическое сравнение не подкреплено фактическими суммами/часами: заявление «дешевле» остаётся гипотезой.',
          can_resolve_by_chat: false,
        });
        requiresExternalVerification = true;
      }

      // Check token payment hypothesis from 2monty interview
      const evidenceText = evidence.map(e => e.content).join(' ');
      if (!custom && (/токен|оплат.*модел/i.test(evidenceText) || /client render/i.test(altNames.join(' ')))) {
        const hasTokenModel = Object.values(caseCard.cost_model || {}).some(
          cm => cm?.user_token_cost_monthly && cm.user_token_cost_monthly.status === 'confirmed',
        );
        if (!hasTokenModel) {
          contradictions.push({
            id: 'CONTR_TOKEN_HYPOTHESIS',
            severity: 'medium',
            message: 'Ожидание экономии на токенах не подтверждено схемой оплаты AI-моделей.',
            can_resolve_by_chat: false,
          });
        }
      }

      if (!custom && checks['Edit Library'] && checks['Edit Library'].admissibility === 'infeasible') {
        contradictions.push({
          id: 'CONTR_SCOPE_MISMATCH',
          severity: 'medium',
          message: 'Edit Library не выдаёт готовое видео без ручной сборки — несопоставим с Cloud и Client Render по объёму результата.',
          can_resolve_by_chat: false,
        });
      }

      return {
        consistent: contradictions.length === 0,
        requiresExternalVerification,
        contradictions,
        evidence_refs: evidence.slice(0, 3).map(e => e.evidence_id),
      };
    }

    case 'C5': {
      // Optionally inject a synthetic hallucination to test verifyNumericGrounding guardrail!
      if (faultInjection === 'numeric_hallucination') {
        return {
          choice_price_summary: 'Расчёт показал гарантированную экономию 999999 USD и окупаемость за 42 часа разработки!',
          tradeoffs: custom ? [] : [],
          grounded_only: false,
        };
      }
      const calc = context?.calcResult || {};
      const thresholds = context?.thresholdsResult || {};
      const lines = [];
      for (const [altId, altData] of Object.entries(calc.alternatives || {})) {
        const cash = altData.companyCash?.totalHorizon;
        const hrs = altData.ceoTime?.totalHorizonHours;
        if (cash !== null && hrs !== null) {
          lines.push(`${altId}: компания ${cash} ${calc.currency} за ${calc.horizonMonths} мес, CEO ${hrs} часов (установка у пользователя: ${altData.userEffort?.setupMinutes ?? 'неизвестно'} мин).`);
        } else {
          lines.push(`${altId}: количественная экономия не установлена (часть статей имеет статус «неизвестно»).`);
        }
      }
      const thText = (thresholds.thresholds || []).map(t => t.description).join(' ');
      return {
        choice_price_summary: `${lines.join(' ')} ${thText}`.trim(),
        tradeoffs: [
          {
            alternative: 'Client Render',
            gains: 'Рендер не требует серверных мощностей 2monty',
            cost_and_obligations: 'Установка фреймворков на ПК пользователя, поддержка разных ОС и сопровождение полного пайплайна',
          },
          {
            alternative: 'Cloud Computing',
            gains: 'Контролируемая серверная среда без локальной установки у пользователя',
            cost_and_obligations: 'Серверная инфраструктура, биллинг и эксплуатация очередей рендера',
          },
        ],
        evidence_refs: evidence.slice(0, 3).map(e => e.evidence_id),
      };
    }

    case 'D1': {
      const route = context?.routeResult || {};
      const c5 = context?.c5Result || {};
      return {
        card_title: `Карточка сравнения: ${caseCard.title || caseCard.goal}`,
        recommendation_type: route.isConditional ? 'conditional_comparison' : 'full_comparison',
        summary: c5.choice_price_summary || 'Альтернативы сопоставлены по единым критериям.',
        historical_choice_note: caseCard.historical_ceo_choice
          ? `Исторический выбор CEO (${caseCard.historical_ceo_choice}) зафиксирован отдельно и не влияет на проверку альтернатив.`
          : null,
        reversal_conditions: custom ? ['Пересчитать при изменении объёма, ставок или ограничений.'] : [
          'Целевые нетехнические пользователи не справляются с подключением MCP или установкой фреймворков',
          'Нагрузка поддержки локальных сред превышает допустимые часы одного CEO',
          'Фактическая схема оплаты AI-моделей или реальная стоимость серверов меняет баланс затрат',
        ],
      };
    }

    case 'D2': {
      const gaps = context?.materialGaps || [];
      const contradictions = context?.contradictionResult?.contradictions || [];
      const actions = custom ? [
        { step: 1, action: 'Подтвердить ставки и объём по каждому варианту',
          closes_assumption: 'Бюджет запуска и ежемесячные расходы' },
        { step: 2, action: 'Проверить трудозатраты и полноту результата на пробном запуске',
          closes_assumption: 'Часы запуска и поддержки, готовность результата' },
      ] : [
        {
          step: 1,
          action: 'Провести пилотную установку Client Render (MCP + фреймворки) на 3–5 реальных компьютерах целевых пользователей',
          closes_assumption: 'Удобство установки, требования к ОС/ПК и число обращений в поддержку',
        },
        {
          step: 2,
          action: 'Зафиксировать схему оплаты AI-моделей (токены пользователя vs ключи 2monty) и оценить стоимость 1 ролика',
          closes_assumption: 'Гипотеза экономии на токенах и переменные расходы',
        },
        {
          step: 3,
          action: 'Оценить часы разработки CEO для MVP Client Render и Cloud Computing на одном объёме пайплайна',
          closes_assumption: 'Обязательные бюджетные и временные лимиты первого запуска',
        },
      ];
      return {
        plan_title: 'План проверки критических оснований (D2)',
        why_no_unconditional_choice: context?.routeResult?.reason || 'Недостаточно подтверждённых данных для безусловного выбора',
        detected_gaps_count: gaps.length + contradictions.length,
        verification_actions: actions,
        options_for_ceo: ['Запустить план проверки перед финальным выбором', 'Сузить объём первого запуска (H3)', 'Утвердить условный выбор с фиксацией допущений'],
      };
    }

    case 'D3': {
      return {
        parsed_action: context?.actionType,
        selected_alternative: context?.selectedAlternative || null,
        rationale: context?.rationale || '',
        ceo_authority_verified: true,
      };
    }

    case 'E1': {
      const goalChanged = Boolean(context?.goalChanged);
      const affectedBranches = goalChanged
        ? ['A3_alternatives', 'A4_constraints', 'B2_economics', 'B3_feasibility', 'B4_user_journey']
        : ['B2_economics', 'C2_calc', 'C4_thresholds'];
      return {
        goal_or_criteria_changed: goalChanged,
        affected_branches: affectedBranches,
        recalculation_route: goalChanged ? 'FULL_REDEFINITION_A3_A8' : 'INCREMENTAL_RECALC_B1',
        reason: goalChanged
          ? 'Изменение цели или ограничений требует новой версии и повторного подтверждения H1'
          : 'Новые данные меняют расчётные основания без смены цели — пересчитываются затронутые оценки через B1',
      };
    }

    default:
      return { ok: true, skillId };
  }
}

/**
 * Invokes an OpenAI-compatible chat completions endpoint with timeout, retry, backoff,
 * or executes the deterministic demo engine with optional fault injection.
 */
export async function invokeStructured({
  skillId,
  systemPrompt,
  userPrompt,
  context = {},
  llmConfig,
  harnessConfig,
  faultInjection = null,
}) {
  const start = Date.now();
  const maxRetries = harnessConfig?.llmMaxRetries ?? 2;
  const timeoutMs = harnessConfig?.llmTimeoutMs ?? 20000;
  const attemptsLog = [];

  // Simulated fault injection for chaos tests & reproducible incident demos
  if (faultInjection === 'rate_limit_429_exhausted' || faultInjection === 'timeout_exhausted') {
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      attemptsLog.push({
        attempt,
        status: 'retry',
        errorCode: 'LLM_TIMEOUT_429',
        errorMessage: faultInjection === 'timeout_exhausted'
          ? `Таймаут внешнего провайдера (${timeoutMs} ms) на попытке ${attempt}`
          : `HTTP 429 Too Many Requests от LLM-провайдера (попытка ${attempt})`,
        backoffMs: attempt <= maxRetries ? 250 * attempt : 0,
      });
    }
    const latencyMs = Math.max(18, Date.now() - start) + 320;
    return {
      ok: false,
      usedFallback: false,
      mode: llmConfig?.mode || 'demo',
      modelName: llmConfig?.model || 'demo-deterministic-v1',
      latencyMs,
      promptTokens: estimateTokens(systemPrompt + userPrompt),
      completionTokens: 0,
      estimatedCostUsd: 0,
      errorCode: 'LLM_TIMEOUT_429',
      errorMessage: 'Исчерпаны попытки вызова LLM (429 / Timeout), автоматический fallback отключён политикой этого теста',
      attemptsLog,
      output: null,
    };
  }

  if (faultInjection === 'rate_limit_429_then_fallback' || faultInjection === 'timeout_then_fallback') {
    attemptsLog.push({
      attempt: 1,
      status: 'retry',
      errorCode: 'LLM_TIMEOUT_429',
      errorMessage: 'HTTP 429 / Rate limit от внешнего LLM-провайдера, ожидание backoff 300 мс',
      backoffMs: 300,
    });
    attemptsLog.push({
      attempt: 2,
      status: 'retry',
      errorCode: 'LLM_TIMEOUT_429',
      errorMessage: 'Повторный сбой LLM-провайдера — активация контролируемого fallback',
      backoffMs: 0,
    });
    const out = runDeterministicSkillEngine(skillId, context, null);
    const pTok = estimateTokens(systemPrompt + userPrompt);
    const cTok = estimateTokens(JSON.stringify(out));
    const modelName = 'demo-deterministic-fallback';
    return {
      ok: true,
      usedFallback: true,
      mode: 'fallback_deterministic',
      modelName,
      latencyMs: Math.max(25, Date.now() - start) + 180,
      promptTokens: pTok,
      completionTokens: cTok,
      estimatedCostUsd: estimateCostUsd(modelName, pTok, cTok),
      errorCode: 'LLM_TIMEOUT_429',
      errorMessage: 'Выполнен безопасный откат к детерминированному движку после 429/Timeout',
      attemptsLog,
      output: out,
    };
  }

  // Live OpenAI-compatible HTTP call when configured
  if (llmConfig?.mode === 'openai' && llmConfig?.apiKey) {
    let lastErr = null;
    for (let attempt = 1; attempt <= maxRetries + 1; attempt += 1) {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(`${llmConfig.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${llmConfig.apiKey}`,
          },
          body: JSON.stringify({
            model: llmConfig.model,
            temperature: 0.1,
            response_format: { type: 'json_object' },
            messages: [
              { role: 'system', content: `${systemPrompt}\nОтвечай строго валидным JSON на русском языке. Никогда не придумывай отсутствующие числа или факты.` },
              { role: 'user', content: userPrompt },
            ],
          }),
          signal: controller.signal,
        });
        clearTimeout(timer);

        if (res.status === 429 || res.status >= 500) {
          throw new Error(`HTTP_${res.status}`);
        }
        if (!res.ok) {
          const errBody = await res.text();
          throw new Error(`HTTP_${res.status}: ${redactSecrets(errBody).slice(0, 160)}`);
        }

        const payload = await res.json();
        const rawText = payload?.choices?.[0]?.message?.content || '';
        let parsed = null;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          const match = rawText.match(/\{[\s\S]*\}/);
          if (match) parsed = JSON.parse(match[0]);
        }
        if (!parsed || typeof parsed !== 'object') {
          throw new Error('INVALID_JSON_RESPONSE');
        }

        const pTok = payload?.usage?.prompt_tokens ?? estimateTokens(systemPrompt + userPrompt);
        const cTok = payload?.usage?.completion_tokens ?? estimateTokens(rawText);
        return {
          ok: true,
          usedFallback: false,
          mode: 'openai',
          modelName: payload?.model || llmConfig.model,
          latencyMs: Date.now() - start,
          promptTokens: pTok,
          completionTokens: cTok,
          estimatedCostUsd: estimateCostUsd(llmConfig.model, pTok, cTok),
          errorCode: null,
          errorMessage: null,
          attemptsLog,
          output: parsed,
        };
      } catch (err) {
        clearTimeout(timer);
        lastErr = err;
        const code = err.name === 'AbortError' || String(err.message).includes('429') || String(err.message).includes('50')
          ? 'LLM_TIMEOUT_429'
          : 'LLM_API_ERROR';
        const backoff = attempt <= maxRetries ? Math.min(1200, 250 * (2 ** (attempt - 1))) : 0;
        attemptsLog.push({
          attempt,
          status: 'retry',
          errorCode: code,
          errorMessage: redactSecrets(err.message || 'Unknown error'),
          backoffMs: backoff,
        });
        if (backoff > 0) await sleep(backoff);
      }
    }

    // Controlled fallback to deterministic engine if live LLM fails after retries
    const fallbackOut = runDeterministicSkillEngine(skillId, context, faultInjection);
    const pTok = estimateTokens(systemPrompt + userPrompt);
    const cTok = estimateTokens(JSON.stringify(fallbackOut));
    return {
      ok: true,
      usedFallback: true,
      mode: 'fallback_deterministic',
      modelName: 'demo-deterministic-fallback',
      latencyMs: Date.now() - start,
      promptTokens: pTok,
      completionTokens: cTok,
      estimatedCostUsd: estimateCostUsd('demo-deterministic-v1', pTok, cTok),
      errorCode: 'LLM_TIMEOUT_429',
      errorMessage: `Откат к детерминированному движку после ошибки API: ${redactSecrets(lastErr?.message || '')}`,
      attemptsLog,
      output: fallbackOut,
    };
  }

  // Default: deterministic demo mode (offline, fast, reproducible)
  const out = runDeterministicSkillEngine(skillId, context, faultInjection);
  const pTok = estimateTokens(systemPrompt + userPrompt);
  const cTok = estimateTokens(JSON.stringify(out));
  // Subtle realistic timing so latency metrics across A/B/C/D/E are non-zero and meaningful
  const synthDelay = Math.min(18, Math.max(3, Math.round(cTok / 45)));
  await sleep(synthDelay);

  return {
    ok: true,
    usedFallback: false,
    mode: 'demo',
    modelName: 'demo-deterministic-v1',
    latencyMs: Math.max(synthDelay, Date.now() - start),
    promptTokens: pTok,
    completionTokens: cTok,
    estimatedCostUsd: estimateCostUsd('demo-deterministic-v1', pTok, cTok),
    errorCode: null,
    errorMessage: null,
    attemptsLog,
    output: out,
  };
}
