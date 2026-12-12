import test from 'node:test';
import assert from 'node:assert/strict';
import {
  validateCase,
  validateCostInputs,
  compareScenarios,
  checkConstraints,
  findThresholds,
  routeCase,
} from '../src/calculator.mjs';

function makeValidCard() {
  return {
    goal: 'Выбор формата запуска 2monty',
    user_deliverable: 'Готовое видео для Instagram',
    horizon_months: 6,
    currency: 'USD',
    alternatives: [
      { id: 'Cloud Computing', name: 'Cloud Computing', complete_deliverable: true },
      { id: 'Client Render', name: 'Client Render', complete_deliverable: true },
      { id: 'Edit Library', name: 'Edit Library', complete_deliverable: false },
    ],
    volume: {
      monthly_units: { value: 200, unit: 'units', period: 'month', status: 'estimate', source: 'Тест' },
    },
    constraints: {
      budget_launch_max: { value: 2500, unit: 'USD', period: 'one_time', status: 'confirmed', source: 'Бюджет' },
      monthly_operating_max: { value: 500, unit: 'USD', period: 'month', status: 'confirmed', source: 'Лимит' },
      ceo_dev_hours_max: { value: 120, unit: 'hours', period: 'one_time', status: 'confirmed', source: 'Лимит CEO' },
      ceo_support_hours_monthly_max: { value: 25, unit: 'hours', period: 'month', status: 'confirmed', source: 'Лимит поддержки' },
      deliverable_complete_required: { value: true, unit: 'bool', period: 'per_video', status: 'confirmed', source: 'Продукт' },
    },
    cost_model: {
      'Cloud Computing': {
        launch_cash: { value: 2800, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Смета' },
        operating_monthly_base: { value: 180, unit: 'USD', period: 'month', status: 'confirmed', source: 'Сервер' },
        variable_cost_per_unit: { value: 1.5, unit: 'USD', period: 'unit', status: 'estimate', source: 'GPU' },
        ceo_launch_hours: { value: 95, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Оценка' },
        ceo_support_hours_monthly: { value: 10, unit: 'hours', period: 'month', status: 'estimate', source: 'Оценка' },
        user_setup_minutes: { value: 5, unit: 'minutes', period: 'one_time', status: 'confirmed', source: 'UX' },
        user_per_unit_minutes: { value: 4, unit: 'minutes', period: 'unit', status: 'estimate', source: 'Очередь' },
        user_token_cost_monthly: { value: 0, unit: 'USD', period: 'month', status: 'confirmed', source: 'Тариф' },
      },
      'Client Render': {
        launch_cash: { value: 1400, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Смета' },
        operating_monthly_base: { value: 45, unit: 'USD', period: 'month', status: 'confirmed', source: 'MCP' },
        variable_cost_per_unit: { value: 0.15, unit: 'USD', period: 'unit', status: 'estimate', source: 'Метаданные' },
        ceo_launch_hours: { value: 70, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Оценка' },
        ceo_support_hours_monthly: { value: 16, unit: 'hours', period: 'month', status: 'estimate', source: 'Оценка' },
        user_setup_minutes: { value: 25, unit: 'minutes', period: 'one_time', status: 'estimate', source: 'Установка' },
        user_per_unit_minutes: { value: 7, unit: 'minutes', period: 'unit', status: 'estimate', source: 'Локально' },
        user_token_cost_monthly: { value: 18, unit: 'USD', period: 'month', status: 'assumption', source: 'Токены' },
      },
      'Edit Library': {
        launch_cash: { value: 900, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Смета' },
        operating_monthly_base: { value: 20, unit: 'USD', period: 'month', status: 'confirmed', source: 'Хостинг' },
        variable_cost_per_unit: { value: 0, unit: 'USD', period: 'unit', status: 'confirmed', source: 'Нет' },
        ceo_launch_hours: { value: 45, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Оценка' },
        ceo_support_hours_monthly: { value: 8, unit: 'hours', period: 'month', status: 'estimate', source: 'Оценка' },
        user_setup_minutes: { value: 45, unit: 'minutes', period: 'one_time', status: 'estimate', source: 'Сборка' },
        user_per_unit_minutes: { value: 35, unit: 'minutes', period: 'unit', status: 'estimate', source: 'Сборка' },
        user_token_cost_monthly: { value: 12, unit: 'USD', period: 'month', status: 'assumption', source: 'Токены' },
      },
    },
  };
}

test('A5: обнаруживает CURRENCY_MISMATCH при разных валютах без курса', () => {
  const card = makeValidCard();
  card.constraints.budget_launch_max.unit = 'RUB';
  const res = validateCase(card);
  assert.equal(res.valid, false);
  assert.ok(res.blockingErrors.some(e => e.code === 'CURRENCY_MISMATCH'));
});

test('A5: обнаруживает UNIT_MISMATCH при смешении часов и денег', () => {
  const card = makeValidCard();
  card.constraints.budget_launch_max.unit = 'hours';
  const res = validateCase(card);
  assert.equal(res.valid, false);
  assert.ok(res.blockingErrors.some(e => e.code === 'UNIT_MISMATCH'));
});

test('A5 & C1: запрещает подмену неизвестного значения нулём (unknown !== 0)', () => {
  const card = makeValidCard();
  card.cost_model['Client Render'].launch_cash = { value: 0, unit: 'USD', period: 'one_time', status: 'unknown', source: 'Плохой ввод' };
  const val = validateCase(card);
  assert.equal(val.valid, false);
  assert.ok(val.blockingErrors.some(e => e.code === 'UNKNOWN_COERCED_ZERO'));

  // Proper unknown (value: null) is valid structurally, but cannot produce total cash!
  card.cost_model['Client Render'].launch_cash = { value: null, unit: 'USD', period: 'one_time', status: 'unknown', source: 'Нет данных' };
  const c1 = validateCostInputs(card);
  assert.equal(c1.valid, true);
  const c2 = compareScenarios(c1);
  assert.equal(c2.alternatives['Client Render'].companyCash.totalHorizon, null);
  assert.equal(c2.alternatives['Client Render'].status, 'insufficient_data');
});

test('C2: считает деньги компании, часы CEO и усилия пользователя строго раздельно', () => {
  const card = makeValidCard();
  const c1 = validateCostInputs(card);
  const c2 = compareScenarios(c1);

  assert.equal(c2.status, 'calculated');
  // Client Render: launch 1400 + (45 + 0.15 * 200) * 6 = 1400 + 75*6 = 1850 USD
  assert.equal(c2.alternatives['Client Render'].companyCash.monthlyOperating, 75);
  assert.equal(c2.alternatives['Client Render'].companyCash.totalHorizon, 1850);
  // CEO hours: 70 + 16*6 = 166 hours (not added to USD!)
  assert.equal(c2.alternatives['Client Render'].ceoTime.totalHorizonHours, 166);
  // User effort: 25 min setup + 7*200 = 1400 min/month
  assert.equal(c2.alternatives['Client Render'].userEffort.setupMinutes, 25);
  assert.equal(c2.alternatives['Client Render'].userEffort.monthlyRecurringMinutes, 1400);
});

test('C3: unknown ограничение получает статус unverified и никогда pass', () => {
  const card = makeValidCard();
  card.constraints.budget_launch_max = { value: null, unit: 'USD', period: 'one_time', status: 'unknown', source: 'Нет лимита' };
  const c1 = validateCostInputs(card);
  const c2 = compareScenarios(c1);
  const c3 = checkConstraints(c2, card.constraints, {
    'Cloud Computing': { completeDeliverable: true },
    'Client Render': { completeDeliverable: true },
    'Edit Library': { completeDeliverable: false },
  });

  const clientBudgetCheck = c3.byAlternative['Client Render'].checks.find(ch => ch.id === 'budget_launch_max');
  assert.equal(clientBudgetCheck.status, 'unverified');
  assert.equal(c3.byAlternative['Client Render'].admissibility, 'conditional');
  // Cloud exceeds 2500 (2800 > 2500) -> wait, budget limit was unknown so Cloud only passes operating/hours
  // Edit Library fails deliverable_complete_required -> infeasible
  assert.equal(c3.byAlternative['Edit Library'].admissibility, 'infeasible');
});

test('C4 & C6: корректно вычисляет пороги смены допустимости и выбирает маршрут D1/D2', () => {
  const card = makeValidCard();
  const c1 = validateCostInputs(card);
  const c2 = compareScenarios(c1);
  const c3 = checkConstraints(c2, card.constraints, {
    'Cloud Computing': { completeDeliverable: true },
    'Client Render': { completeDeliverable: true },
    'Edit Library': { completeDeliverable: false },
  });
  const c4 = findThresholds(c1, c2, card.constraints, { monthly_units: { min: 10, max: 1000 } });
  assert.equal(c4.status, 'ok');
  assert.ok(c4.thresholds.some(t => t.alternative === 'Cloud Computing' && t.thresholdValue === 213));
  assert.equal(c4.scenarios.length, 3);

  const routeD1 = routeCase(c3, { materialGaps: [] }, { requiresExternalVerification: false });
  assert.equal(routeD1.route, 'D1_COMPARISON_CARD');

  const routeD2 = routeCase(c3, { materialGaps: [1, 2, 3] }, { requiresExternalVerification: true });
  assert.equal(routeD2.route, 'D2_VERIFICATION_PLAN');
});
