/**
 * Deterministic calculation and validation skills:
 * A5 (validateCase), C1 (validateCostInputs), C2 (compareScenarios),
 * C3 (checkConstraints), C4 (findThresholds), C6 (routeCase).
 */

const MONEY_UNITS = new Set(['RUB', 'USD', 'EUR']);
const TIME_UNITS = new Set(['hours', 'minutes', 'h', 'm']);
const VALID_STATUSES = new Set(['confirmed', 'estimate', 'assumption', 'unknown']);

/**
 * Helper to verify a typed parameter field `{ value, unit, period, status, source }`.
 */
function inspectMetricEntry(entry, expectedCurrency, expectedCategory) {
  if (!entry || typeof entry !== 'object') {
    return { valid: false, status: 'unknown', errorCode: null, message: 'Значение не задано' };
  }
  const status = VALID_STATUSES.has(entry.status) ? entry.status : 'unknown';
  const unit = entry.unit || (expectedCategory === 'money' ? expectedCurrency : 'hours');

  if (expectedCategory === 'money') {
    if (TIME_UNITS.has(String(unit).toLowerCase())) {
      return {
        valid: false,
        status,
        errorCode: 'UNIT_MISMATCH',
        message: `Денежный параметр содержит единицу времени (${unit}) вместо валюты ${expectedCurrency}`,
      };
    }
    if (unit && MONEY_UNITS.has(String(unit).toUpperCase()) && String(unit).toUpperCase() !== expectedCurrency) {
      return {
        valid: false,
        status,
        errorCode: 'CURRENCY_MISMATCH',
        message: `Валюта ${unit} не совпадает с базовой валютой кейса ${expectedCurrency} (курс не задан)`,
      };
    }
  } else if (expectedCategory === 'time') {
    if (MONEY_UNITS.has(String(unit).toUpperCase())) {
      return {
        valid: false,
        status,
        errorCode: 'UNIT_MISMATCH',
        message: `Временной параметр содержит денежную единицу (${unit}) вместо часов/минут`,
      };
    }
  }

  if (status === 'unknown') {
    if (entry.value === 0) {
      return {
        valid: false,
        status: 'unknown',
        errorCode: 'UNKNOWN_COERCED_ZERO',
        message: 'Неизвестное значение нельзя подменять нулём (unknown !== 0)',
      };
    }
    return { valid: true, status: 'unknown', errorCode: null, message: null };
  }

  if (typeof entry.value !== 'number' || !Number.isFinite(entry.value) || entry.value < 0) {
    return {
      valid: false,
      status,
      errorCode: 'INVALID_NUMERIC_VALUE',
      message: `Некорректное числовое значение: ${entry.value}`,
    };
  }

  return { valid: true, status, errorCode: null, message: null };
}

/**
 * Skill A5: validates structural completeness, units, currencies, horizon, and critical gaps.
 * @param {object} caseCard
 */
export function validateCase(caseCard) {
  const blockingErrors = [];
  const materialGaps = [];
  const nonMaterialUnknowns = [];

  if (!caseCard?.goal || String(caseCard.goal).trim().length < 5) {
    blockingErrors.push({ code: 'MISSING_GOAL', field: 'goal', message: 'Не сформулирована цель решения' });
  }
  if (!caseCard?.user_deliverable || String(caseCard.user_deliverable).trim().length < 3) {
    blockingErrors.push({ code: 'MISSING_DELIVERABLE', field: 'user_deliverable', message: 'Не определён ожидаемый результат для пользователя' });
  }
  const alts = Array.isArray(caseCard?.alternatives) ? caseCard.alternatives : [];
  if (alts.length < 2) {
    blockingErrors.push({ code: 'TOO_FEW_ALTERNATIVES', field: 'alternatives', message: 'Нужно минимум 2 альтернативы для сравнения' });
  }

  const currency = String(caseCard?.currency || 'USD').toUpperCase();
  if (!MONEY_UNITS.has(currency)) {
    blockingErrors.push({ code: 'UNSUPPORTED_CURRENCY', field: 'currency', message: `Неподдерживаемая валюта: ${currency}` });
  }

  const horizonMonths = caseCard?.horizon_months;
  if (typeof horizonMonths !== 'number' || !Number.isFinite(horizonMonths) || horizonMonths <= 0) {
    materialGaps.push({
      field: 'horizon_months',
      question: 'На какой горизонт планирования (в месяцах) сравниваем эксплуатацию вариантов?',
      impact: 'Без горизонта невозможно свести разовые и ежемесячные расходы',
    });
  }

  const constraints = caseCard?.constraints || {};
  const constraintPairs = [
    ['budget_launch_max', 'money'],
    ['monthly_operating_max', 'money'],
    ['ceo_dev_hours_max', 'time'],
    ['ceo_support_hours_monthly_max', 'time'],
  ];

  for (const [key, cat] of constraintPairs) {
    const c = constraints[key];
    if (!c) continue;
    const res = inspectMetricEntry(c, currency, cat);
    if (!res.valid && res.errorCode) {
      blockingErrors.push({ code: res.errorCode, field: `constraints.${key}`, message: res.message });
    } else if (res.status === 'unknown') {
      materialGaps.push({
        field: `constraints.${key}`,
        question: `Какой конкретный лимит задать для ограничения "${key}" (${cat === 'money' ? currency : 'часы'}) или оставить как неизвестное?`,
        impact: 'Критическое ограничение без числа получает статус «не проверено»',
      });
    }
  }

  // Inspect cost_model across alternatives
  const costModel = caseCard?.cost_model || {};
  for (const alt of alts) {
    const altId = typeof alt === 'string' ? alt : alt.id || alt.name;
    const cm = costModel[altId] || {};
    const fieldSpecs = [
      ['launch_cash', 'money', true],
      ['operating_monthly_base', 'money', true],
      ['variable_cost_per_unit', 'money', false],
      ['ceo_launch_hours', 'time', true],
      ['ceo_support_hours_monthly', 'time', false],
      ['user_setup_minutes', 'time', false],
    ];
    for (const [field, cat, isCritical] of fieldSpecs) {
      if (!cm[field]) continue;
      const res = inspectMetricEntry(cm[field], currency, cat);
      if (!res.valid && res.errorCode) {
        blockingErrors.push({
          code: res.errorCode,
          field: `cost_model.${altId}.${field}`,
          message: `[${altId}] ${res.message}`,
        });
      } else if (res.status === 'unknown') {
        const target = isCritical ? materialGaps : nonMaterialUnknowns;
        target.push({
          field: `cost_model.${altId}.${field}`,
          question: `Есть ли фактическая или диапазонная оценка по статье "${field}" для "${altId}"?`,
          impact: isCritical ? 'Влияет на проверку обязательных ограничений' : 'Уточняет цену выбора',
        });
      }
    }
  }

  const volume = caseCard?.volume || {};
  if (!volume.monthly_units || volume.monthly_units.status === 'unknown' || volume.monthly_units.value === null) {
    materialGaps.push({
      field: 'volume.monthly_units',
      question: 'Какой планируемый объём (роликов/запусков в месяц) берём за базовый сценарий?',
      impact: 'Определяет масштабирование переменных затрат и выбор порогов',
    });
  }

  return {
    valid: blockingErrors.length === 0,
    blockingErrors,
    materialGaps,
    nonMaterialUnknowns,
    currency,
    horizonMonths: typeof horizonMonths === 'number' ? horizonMonths : null,
  };
}

/**
 * Skill C1: validates calculation inputs before running deterministic formulas.
 * Guarantees unknown !== 0 and separates money, CEO hours, and user effort.
 */
export function validateCostInputs(caseCard) {
  const currency = String(caseCard?.currency || 'USD').toUpperCase();
  const horizonMonths = Number(caseCard?.horizon_months || 0);
  const monthlyUnitsEntry = caseCard?.volume?.monthly_units;
  const alts = (caseCard?.alternatives || []).map(a => (typeof a === 'string' ? a : a.id || a.name));
  const costModel = caseCard?.cost_model || {};

  const errors = [];
  const missingInputs = [];
  const normalized = {};

  if (!Number.isFinite(horizonMonths) || horizonMonths <= 0) {
    missingInputs.push({ field: 'horizon_months', reason: 'Не задан положительный горизонт в месяцах' });
  }

  let monthlyUnits = null;
  if (!monthlyUnitsEntry || monthlyUnitsEntry.status === 'unknown' || monthlyUnitsEntry.value === null) {
    missingInputs.push({ field: 'volume.monthly_units', reason: 'Объём использования в месяц неизвестен' });
  } else {
    monthlyUnits = Number(monthlyUnitsEntry.value);
  }

  for (const altId of alts) {
    const cm = costModel[altId] || {};
    normalized[altId] = {
      launch_cash: null,
      operating_monthly_base: null,
      variable_cost_per_unit: null,
      ceo_launch_hours: null,
      ceo_support_hours_monthly: null,
      user_setup_minutes: null,
      user_per_unit_minutes: null,
      user_token_cost_monthly: null,
      statuses: {},
      sources: {},
    };

    const specs = [
      ['launch_cash', 'money'],
      ['operating_monthly_base', 'money'],
      ['variable_cost_per_unit', 'money'],
      ['ceo_launch_hours', 'time'],
      ['ceo_support_hours_monthly', 'time'],
      ['user_setup_minutes', 'time'],
      ['user_per_unit_minutes', 'time'],
      ['user_token_cost_monthly', 'money'],
    ];

    for (const [key, cat] of specs) {
      const entry = cm[key];
      if (!entry) {
        normalized[altId].statuses[key] = 'unknown';
        missingInputs.push({ field: `${altId}.${key}`, reason: 'Параметр не задан (не заменяется на 0)' });
        continue;
      }
      const check = inspectMetricEntry(entry, currency, cat);
      if (!check.valid && check.errorCode) {
        errors.push({ code: check.errorCode, field: `${altId}.${key}`, message: check.message });
      }
      normalized[altId].statuses[key] = check.status;
      normalized[altId].sources[key] = entry.source || 'unspecified';
      if (check.status === 'unknown') {
        missingInputs.push({ field: `${altId}.${key}`, reason: 'Статус unknown (не заменяется на 0)' });
      } else if (check.valid) {
        normalized[altId][key] = Number(entry.value);
      }
    }
  }

  return {
    valid: errors.length === 0,
    currency,
    horizonMonths: horizonMonths > 0 ? horizonMonths : null,
    monthlyUnits,
    errors,
    missingInputs,
    normalized,
  };
}

/**
 * Skill C2: calculates company cash, CEO hours, and user effort strictly separately.
 * Returns null / 'insufficient_data' whenever required inputs are unknown.
 */
export function compareScenarios(validatedInputs, overrideMonthlyUnits = null) {
  if (!validatedInputs.valid) {
    return {
      status: 'error',
      errors: validatedInputs.errors,
      currency: validatedInputs.currency,
      horizonMonths: validatedInputs.horizonMonths,
      monthlyUnits: validatedInputs.monthlyUnits,
      alternatives: {},
    };
  }

  const horizon = validatedInputs.horizonMonths;
  const units = overrideMonthlyUnits !== null ? overrideMonthlyUnits : validatedInputs.monthlyUnits;
  const results = {};

  for (const [altId, data] of Object.entries(validatedInputs.normalized)) {
    const launchCash = data.launch_cash;
    const baseOp = data.operating_monthly_base;
    const varCost = data.variable_cost_per_unit;

    let monthlyOperatingCash = null;
    if (baseOp !== null && varCost !== null && units !== null) {
      monthlyOperatingCash = Number((baseOp + varCost * units).toFixed(2));
    } else if (baseOp !== null && varCost === 0) {
      monthlyOperatingCash = Number(baseOp.toFixed(2));
    }

    const operatingCashHorizon =
      monthlyOperatingCash !== null && horizon !== null
        ? Number((monthlyOperatingCash * horizon).toFixed(2))
        : null;

    const totalCompanyCash =
      launchCash !== null && operatingCashHorizon !== null
        ? Number((launchCash + operatingCashHorizon).toFixed(2))
        : null;

    const ceoLaunchHours = data.ceo_launch_hours;
    const ceoSupportMonthly = data.ceo_support_hours_monthly;
    const ceoSupportHorizon =
      ceoSupportMonthly !== null && horizon !== null
        ? Number((ceoSupportMonthly * horizon).toFixed(2))
        : null;
    const totalCeoHours =
      ceoLaunchHours !== null && ceoSupportHorizon !== null
        ? Number((ceoLaunchHours + ceoSupportHorizon).toFixed(2))
        : null;

    const userSetupMinutes = data.user_setup_minutes;
    const userPerUnitMinutes = data.user_per_unit_minutes;
    const userMonthlyMinutes =
      userPerUnitMinutes !== null && units !== null
        ? Number((userPerUnitMinutes * units).toFixed(2))
        : null;

    const hasAllCash = totalCompanyCash !== null;
    const hasAllCeo = totalCeoHours !== null;

    results[altId] = {
      status: hasAllCash && hasAllCeo ? 'calculated' : 'insufficient_data',
      currency: validatedInputs.currency,
      horizonMonths: horizon,
      monthlyUnits: units,
      companyCash: {
        launch: launchCash,
        monthlyOperating: monthlyOperatingCash,
        operatingHorizon: operatingCashHorizon,
        totalHorizon: totalCompanyCash,
      },
      ceoTime: {
        launchHours: ceoLaunchHours,
        monthlySupportHours: ceoSupportMonthly,
        supportHorizonHours: ceoSupportHorizon,
        totalHorizonHours: totalCeoHours,
      },
      userEffort: {
        setupMinutes: userSetupMinutes,
        perUnitMinutes: userPerUnitMinutes,
        monthlyRecurringMinutes: userMonthlyMinutes,
        monthlyTokenCostEstimate: data.user_token_cost_monthly,
      },
      statuses: data.statuses,
      sources: data.sources,
    };
  }

  return {
    status: Object.values(results).every(r => r.status === 'calculated') ? 'calculated' : 'partial_or_insufficient',
    errors: [],
    currency: validatedInputs.currency,
    horizonMonths: horizon,
    monthlyUnits: units,
    alternatives: results,
  };
}

/**
 * Skill C3: evaluates mandatory constraints separately without composite scoring.
 * An unknown value strictly produces 'unverified', never 'pass'.
 */
export function checkConstraints(calcResult, constraints = {}, qualitativeByAlt = {}) {
  if (calcResult.status === 'error') {
    return { status: 'error', errors: calcResult.errors, byAlternative: {} };
  }

  const byAlternative = {};
  for (const [altId, altCalc] of Object.entries(calcResult.alternatives)) {
    const checks = [];

    const evalLimit = (id, label, actual, limitEntry, unit) => {
      if (!limitEntry || limitEntry.status === 'unknown' || limitEntry.value === null || limitEntry.value === undefined) {
        checks.push({
          id,
          label,
          actual,
          limit: null,
          unit,
          status: 'unverified',
          reason: 'Лимит не задан числом (не проверено)',
        });
        return;
      }
      if (actual === null || actual === undefined) {
        checks.push({
          id,
          label,
          actual: null,
          limit: limitEntry.value,
          unit,
          status: 'unverified',
          reason: 'Фактическое значение статьи неизвестно (не проверено)',
        });
        return;
      }
      const passed = actual <= limitEntry.value;
      checks.push({
        id,
        label,
        actual,
        limit: limitEntry.value,
        unit,
        status: passed ? 'pass' : 'fail',
        reason: passed
          ? `${actual} ${unit} ≤ лимита ${limitEntry.value} ${unit}`
          : `${actual} ${unit} превышает лимит ${limitEntry.value} ${unit}`,
      });
    };

    evalLimit(
      'budget_launch_max',
      'Бюджет запуска (разовые расходы)',
      altCalc.companyCash.launch,
      constraints.budget_launch_max,
      calcResult.currency,
    );
    evalLimit(
      'monthly_operating_max',
      'Месячная эксплуатация компании',
      altCalc.companyCash.monthlyOperating,
      constraints.monthly_operating_max,
      calcResult.currency,
    );
    evalLimit(
      'ceo_dev_hours_max',
      'Трудозатраты CEO на запуск',
      altCalc.ceoTime.launchHours,
      constraints.ceo_dev_hours_max,
      'hours',
    );
    evalLimit(
      'ceo_support_hours_monthly_max',
      'Ежемесячная поддержка CEO',
      altCalc.ceoTime.monthlySupportHours,
      constraints.ceo_support_hours_monthly_max,
      'hours',
    );

    // Non-numeric qualitative constraint: complete deliverable vs component library
    const qual = qualitativeByAlt[altId] || {};
    if (constraints.deliverable_complete_required?.value === true) {
      if (qual.completeDeliverable === true) {
        checks.push({
          id: 'deliverable_complete_required',
          label: 'Готовое видео без ручной сборки пайплайна пользователем',
          actual: 'да',
          limit: 'обязательно',
          unit: 'bool',
          status: 'pass',
          reason: 'Формат выдаёт завершённый результат',
        });
      } else if (qual.completeDeliverable === false) {
        checks.push({
          id: 'deliverable_complete_required',
          label: 'Готовое видео без ручной сборки пайплайна пользователем',
          actual: 'нет',
          limit: 'обязательно',
          unit: 'bool',
          status: 'fail',
          reason: 'Библиотека компонентов оставляет сборку видео пользователю (несопоставимый объём)',
        });
      } else {
        checks.push({
          id: 'deliverable_complete_required',
          label: 'Готовое видео без ручной сборки пайплайна пользователем',
          actual: 'неизвестно',
          limit: 'обязательно',
          unit: 'bool',
          status: 'unverified',
          reason: 'Требуется подтверждение полноты пользовательского результата',
        });
      }
    }

    const failCount = checks.filter(c => c.status === 'fail').length;
    const unverifiedCount = checks.filter(c => c.status === 'unverified').length;
    const admissibility = failCount > 0 ? 'infeasible' : (unverifiedCount > 0 ? 'conditional' : 'feasible');

    byAlternative[altId] = {
      admissibility,
      passCount: checks.filter(c => c.status === 'pass').length,
      failCount,
      unverifiedCount,
      checks,
    };
  }

  return { status: 'ok', errors: [], byAlternative };
}

/**
 * Skill C4: finds sensitivity thresholds where admissibility flips or two alternatives break even.
 */
export function findThresholds(validatedInputs, calcResult, constraints = {}, ranges = {}) {
  if (!validatedInputs.valid || calcResult.status === 'error') {
    return { status: 'calculation_impossible', reason: 'Входные параметры содержат ошибки', thresholds: [], scenarios: [] };
  }

  const horizon = validatedInputs.horizonMonths;
  const volRange = ranges.monthly_units || { min: 10, max: 1000, step: 10 };
  const alts = Object.entries(validatedInputs.normalized);

  // Check if at least 2 alternatives have deterministic cost params to compute thresholds
  const calculableAlts = alts.filter(([, d]) =>
    d.launch_cash !== null && d.operating_monthly_base !== null && d.variable_cost_per_unit !== null);

  if (calculableAlts.length === 0 || !horizon) {
    return {
      status: 'calculation_impossible',
      reason: 'Недостаточно числовых входов для расчёта порогов смены решения (параметры имеют статус unknown)',
      missingParameters: validatedInputs.missingInputs.slice(0, 8),
      thresholds: [],
      scenarios: [],
    };
  }

  const thresholds = [];
  const monthlyLimit = constraints?.monthly_operating_max?.status !== 'unknown'
    ? constraints?.monthly_operating_max?.value
    : null;

  for (const [altId, d] of calculableAlts) {
    if (monthlyLimit !== null && d.variable_cost_per_unit > 0) {
      const maxUnits = Math.floor((monthlyLimit - d.operating_monthly_base) / d.variable_cost_per_unit);
      thresholds.push({
        type: 'constraint_limit',
        alternative: altId,
        parameter: 'monthly_units',
        thresholdValue: Math.max(0, maxUnits),
        unit: 'роликов/мес',
        description: `При объёме > ${Math.max(0, maxUnits)} роликов/мес вариант «${altId}» нарушает лимит эксплуатации ${monthlyLimit} ${validatedInputs.currency}/мес`,
      });
    }
  }

  // Pairwise break-even over horizon
  for (let i = 0; i < calculableAlts.length; i += 1) {
    for (let j = i + 1; j < calculableAlts.length; j += 1) {
      const [idA, a] = calculableAlts[i];
      const [idB, b] = calculableAlts[j];
      const fixedDiff = (a.launch_cash + a.operating_monthly_base * horizon) - (b.launch_cash + b.operating_monthly_base * horizon);
      const slopeDiff = (b.variable_cost_per_unit - a.variable_cost_per_unit) * horizon;
      if (Math.abs(slopeDiff) > 1e-6) {
        const breakEvenUnits = fixedDiff / slopeDiff;
        if (breakEvenUnits > 0 && breakEvenUnits <= volRange.max * 3) {
          thresholds.push({
            type: 'break_even',
            alternatives: [idA, idB],
            parameter: 'monthly_units',
            thresholdValue: Math.round(breakEvenUnits),
            unit: 'роликов/мес',
            description: `Точка равенства расходов компании за ${horizon} мес между «${idA}» и «${idB}»: ~${Math.round(breakEvenUnits)} роликов/мес`,
          });
        }
      }
    }
  }

  // Generate 3 discrete volume scenarios (Low, Base, High)
  const baseVol = validatedInputs.monthlyUnits || Math.round((volRange.min + volRange.max) / 4);
  const scenarioPoints = [
    { name: 'Консервативный объём', monthlyUnits: Math.max(1, Math.round(baseVol * 0.4)) },
    { name: 'Базовый объём', monthlyUnits: baseVol },
    { name: 'Высокий рост (3x)', monthlyUnits: Math.round(baseVol * 3) },
  ];
  const scenarios = scenarioPoints.map((pt) => {
    const sim = compareScenarios(validatedInputs, pt.monthlyUnits);
    return {
      name: pt.name,
      monthlyUnits: pt.monthlyUnits,
      totals: Object.fromEntries(
        Object.entries(sim.alternatives).map(([k, v]) => [k, v.companyCash.totalHorizon]),
      ),
    };
  });

  return {
    status: thresholds.length > 0 || scenarios.length > 0 ? 'ok' : 'calculation_impossible',
    reason: null,
    thresholds,
    scenarios,
  };
}

/**
 * Skill C6: deterministic route selector (D1 Comparison Card vs D2 Verification Plan).
 */
export function routeCase(constraintsResult, validationSummary, contradictionResult) {
  const byAlt = constraintsResult?.byAlternative || {};
  const entries = Object.values(byAlt);
  const feasibleCount = entries.filter(e => e.admissibility === 'feasible').length;
  const conditionalCount = entries.filter(e => e.admissibility === 'conditional').length;
  const totalUnverified = entries.reduce((acc, e) => acc + e.unverifiedCount, 0);
  const totalChecks = entries.reduce((acc, e) => acc + e.checks.length, 0);

  const hasCriticalUnresolvedBlockers =
    (validationSummary?.materialGaps?.length || 0) >= 3 &&
    feasibleCount === 0 &&
    totalUnverified >= Math.max(1, Math.ceil(totalChecks * 0.6));

  const hasUnresolvedContradiction = Boolean(contradictionResult?.requiresExternalVerification);

  if ((feasibleCount === 0 && conditionalCount === 0) || hasCriticalUnresolvedBlockers || hasUnresolvedContradiction) {
    return {
      route: 'D2_VERIFICATION_PLAN',
      isConditional: true,
      reason: feasibleCount === 0 && conditionalCount === 0
        ? 'Ни одна альтернатива не прошла обязательные ограничения'
        : 'Критические экономические или технические основания имеют статус «неизвестно / не проверено» — безусловный выбор невозможен',
      feasibleCount,
      conditionalCount,
    };
  }

  return {
    route: 'D1_COMPARISON_CARD',
    isConditional: feasibleCount === 0 || totalUnverified > 0,
    reason: feasibleCount > 0
      ? `Есть ${feasibleCount} полностью допустимых альтернатив; сравнение готово для решения CEO`
      : 'Допустимость носит условный характер: карточка передаётся CEO с явным списком непроверенных ограничений',
    feasibleCount,
    conditionalCount,
  };
}
