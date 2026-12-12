import test from 'node:test';
import assert from 'node:assert/strict';
import { createHw2Server } from '../src/server.mjs';
import { loadConfig } from '../src/config.mjs';
import { openDatabase } from '../src/db.mjs';
import { createAgentOrchestrator } from '../src/agent.mjs';

test('E2E Оркестратор: реальный качественный кейс уходит в D2, количественный — в D1 и поддерживает E1–E2 пересмотр', async () => {
  const db = openDatabase(':memory:');
  const config = loadConfig();
  const agent = createAgentOrchestrator(db, config);

  // 1. Qualitative case -> D2_VERIFICATION_PLAN
  const qualStart = await agent.startCaseRun({
    caseId: 'E2E-QUAL',
    title: 'Качественный кейс 2monty',
    prompt: 'Выбор формата без числовых сумм',
    alternatives: ['Cloud Computing', 'Client Render', 'Edit Library'],
    constraints: {
      budget_launch_max: { value: null, unit: 'USD', period: 'one_time', status: 'unknown', source: 'CEO' },
      deliverable_complete_required: { value: true, unit: 'bool', period: 'per_video', status: 'confirmed', source: 'CEO' },
    },
    costModel: {},
    volume: { monthly_units: { value: null, unit: 'units', period: 'month', status: 'unknown', source: 'CEO' } },
  });
  assert.equal(qualStart.status, 'waiting_h1');

  const qualH1 = await agent.respondH1Approval({ runId: qualStart.runId, decision: 'approve' });
  assert.equal(qualH1.route, 'D2_VERIFICATION_PLAN');

  const qualDec = await agent.submitCeoDecision({
    runId: qualStart.runId,
    expectedVersion: 1,
    actionType: 'run_verification_plan',
    rationale: 'Запускаем проверку на 3 пользователях',
  });
  assert.equal(qualDec.saved, true);
  assert.equal(qualDec.status, 'completed');

  // 2. Quantitative case + H1 edit + H2 select + E1-E2 revision
  const quantStart = await agent.startCaseRun({
    caseId: 'E2E-QUANT',
    title: 'Количественный кейс 2monty',
    prompt: 'Сравни варианты при бюджете 2500 USD',
    alternatives: [
      { id: 'Cloud Computing', name: 'Cloud Computing', complete_deliverable: true },
      { id: 'Client Render', name: 'Client Render', complete_deliverable: true },
      { id: 'Edit Library', name: 'Edit Library', complete_deliverable: false },
    ],
    constraints: {
      budget_launch_max: { value: 2500, unit: 'USD', period: 'one_time', status: 'confirmed', source: 'CEO' },
      monthly_operating_max: { value: 500, unit: 'USD', period: 'month', status: 'confirmed', source: 'CEO' },
      ceo_dev_hours_max: { value: 120, unit: 'hours', period: 'one_time', status: 'confirmed', source: 'CEO' },
      ceo_support_hours_monthly_max: { value: 25, unit: 'hours', period: 'month', status: 'confirmed', source: 'CEO' },
      deliverable_complete_required: { value: true, unit: 'bool', period: 'per_video', status: 'confirmed', source: 'CEO' },
    },
    costModel: {
      'Cloud Computing': {
        launch_cash: { value: 2900, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Смета' },
        operating_monthly_base: { value: 180, unit: 'USD', period: 'month', status: 'confirmed', source: 'Смета' },
        variable_cost_per_unit: { value: 1.5, unit: 'USD', period: 'unit', status: 'estimate', source: 'Смета' },
        ceo_launch_hours: { value: 90, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Смета' },
        ceo_support_hours_monthly: { value: 10, unit: 'hours', period: 'month', status: 'estimate', source: 'Смета' },
      },
      'Client Render': {
        launch_cash: { value: 1400, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Смета' },
        operating_monthly_base: { value: 45, unit: 'USD', period: 'month', status: 'confirmed', source: 'Смета' },
        variable_cost_per_unit: { value: 0.15, unit: 'USD', period: 'unit', status: 'estimate', source: 'Смета' },
        ceo_launch_hours: { value: 70, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Смета' },
        ceo_support_hours_monthly: { value: 15, unit: 'hours', period: 'month', status: 'estimate', source: 'Смета' },
      },
      'Edit Library': {
        launch_cash: { value: 900, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Смета' },
        operating_monthly_base: { value: 20, unit: 'USD', period: 'month', status: 'confirmed', source: 'Смета' },
        variable_cost_per_unit: { value: 0, unit: 'USD', period: 'unit', status: 'confirmed', source: 'Смета' },
        ceo_launch_hours: { value: 45, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Смета' },
        ceo_support_hours_monthly: { value: 8, unit: 'hours', period: 'month', status: 'estimate', source: 'Смета' },
      },
    },
    volume: { monthly_units: { value: null, unit: 'units', period: 'month', status: 'unknown', source: 'Ждём ответа' } },
  });

  // Edit H1 to fill monthly volume
  await agent.respondH1Approval({ runId: quantStart.runId, decision: 'edit', edits: { 'volume.monthly_units': 150 } });
  const quantH1 = await agent.respondH1Approval({ runId: quantStart.runId, decision: 'approve' });
  assert.equal(quantH1.route, 'D1_COMPARISON_CARD');

  const quantDec = await agent.submitCeoDecision({
    runId: quantStart.runId,
    expectedVersion: 1,
    actionType: 'select_alternative',
    selectedAlternative: 'Client Render',
    rationale: 'Проходит все лимиты на 150 видео/мес',
  });
  assert.equal(quantDec.saved, true);

  // Trigger E1-E2 revision (v1 -> v2) with goalChanged: false -> skips H1 approval & goes straight to waiting_h2
  const rev = await agent.submitNewEvidence({
    caseId: 'E2E-QUANT',
    evidenceItem: { title: 'Пилот поддержки', content: 'Поддержка заняла 35 часов/мес', status: 'confirmed' },
    goalChanged: false,
    costPatch: {
      'Client Render': { ceo_support_hours_monthly: { value: 35, unit: 'hours', period: 'month', status: 'confirmed', source: 'Пилот' } },
    },
  });
  assert.equal(rev.previousVersion, 1);
  assert.equal(rev.newVersion, 2);
  assert.equal(rev.recalculationRoute, 'INCREMENTAL_RECALC_B1');
  assert.equal(rev.runStatus, 'waiting_h2');
  const revSteps = db.prepare('SELECT seq, skill_id FROM trace_steps WHERE run_id = ? ORDER BY seq ASC').all(rev.newRunId);
  assert.equal(revSteps[0]?.seq, 1);
  assert.equal(revSteps[0]?.skill_id, 'E1');
  assert.equal(revSteps[1]?.seq, 2);
  assert.equal(revSteps[1]?.skill_id, 'E2');
  const v2Row = db.prepare("SELECT conditions_approved FROM case_versions WHERE case_id = 'E2E-QUANT' AND version = 2").get();
  assert.equal(v2Row.conditions_approved, 1);

  // Trigger E1-E2 revision (v2 -> v3) with goalChanged: true -> resets H1 and pauses at waiting_h1
  const revGoal = await agent.submitNewEvidence({
    caseId: 'E2E-QUANT',
    evidenceItem: { title: 'Смена цели запуска', content: 'Цель сместилась к облачному рендеру', status: 'confirmed' },
    goalChanged: true,
  });
  assert.equal(revGoal.previousVersion, 2);
  assert.equal(revGoal.newVersion, 3);
  assert.equal(revGoal.runStatus, 'waiting_h1');
  const v3Row = db.prepare("SELECT conditions_approved FROM case_versions WHERE case_id = 'E2E-QUANT' AND version = 3").get();
  assert.equal(v3Row.conditions_approved, 0);

  db.close();
});

test('HTTP Server & Tool Gateway: обслуживает API кейсов, инструментов n8n и Chaos Lab', async () => {
  const { server, db } = createHw2Server({ dbPath: ':memory:' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${server.address().port}`;

  try {
    const health = await fetch(`${baseUrl}/api/health`).then(r => r.json());
    assert.equal(health.ok, true);

    const created = await fetch(`${baseUrl}/api/cases`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title: 'API Smoke Case', prompt: 'Выбор формата для 100 видео/мес' }),
    }).then(r => r.json());
    assert.equal(created.status, 'waiting_h1');

    const toolRes = await fetch(`${baseUrl}/api/tools/read_case`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ case_id: created.caseId }),
    }).then(r => r.json());
    assert.equal(toolRes.result.found, true);

    const chaosInj = await fetch(`${baseUrl}/api/chaos/prompt_injection`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }).then(r => r.json());
    assert.equal(chaosInj.status, 'blocked');
    assert.equal(chaosInj.errorCode, 'PROMPT_INJECTION_BLOCKED');
  } finally {
    db.close();
    await new Promise(resolve => server.close(resolve));
  }
});
