import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { openDatabase } from '../src/db.mjs';
import { createToolRegistry } from '../src/tools.mjs';
import { invokeStructured } from '../src/llm-client.mjs';

test('SQLite Tools: идемпотентность append_event и оптимистичная блокировка save_decision', async () => {
  const db = openDatabase(':memory:');
  const tools = createToolRegistry(db, { mode: 'demo' });
  const now = new Date().toISOString();

  db.prepare(`INSERT INTO cases VALUES ('C-LOCK', 'Lock Test', 'CEO', 'waiting_h2', 2, 'interactive_live', NULL, ?, ?)`).run(now, now);
  db.prepare(`INSERT INTO runs (run_id, case_id, case_version, agent_version, dataset_origin, scenario_type, llm_mode, model_name, status, started_at) VALUES ('R-LOCK', 'C-LOCK', 2, 'v1.1', 'interactive_live', 'normal', 'demo', 'demo', 'waiting_h2', ?)`).run(now);

  // Idempotency of append_event
  const ev1 = await tools.execute('append_event', {
    event_id: 'EVT-UNIQUE-1',
    case_id: 'C-LOCK',
    run_id: 'R-LOCK',
    event_type: 'test_evt',
    case_version: 2,
    input_version: 2,
  });
  const ev2 = await tools.execute('append_event', {
    event_id: 'EVT-UNIQUE-1',
    case_id: 'C-LOCK',
    run_id: 'R-LOCK',
    event_type: 'test_evt',
    case_version: 2,
    input_version: 2,
  });
  assert.equal(ev1.result.inserted, true);
  assert.equal(ev2.result.inserted, false);
  assert.equal(ev2.result.deduplicated, true);

  // Version conflict check (sending version 1 when current is 2)
  const conflict = await tools.execute('save_decision', {
    case_id: 'C-LOCK',
    case_version: 1,
    run_id: 'R-LOCK',
    action_type: 'select_alternative',
    selected_alternative: 'Client Render',
    rationale: 'Test',
    actor: 'CEO',
  });
  assert.equal(conflict.result.saved, false);
  assert.equal(conflict.result.errorCode, 'VERSION_CONFLICT');

  // Matching version succeeds and deduplicates by client_request_id
  const ok1 = await tools.execute('save_decision', {
    case_id: 'C-LOCK',
    case_version: 2,
    run_id: 'R-LOCK',
    action_type: 'select_alternative',
    selected_alternative: 'Client Render',
    rationale: 'Ok',
    client_request_id: 'REQ-DEDUP-1',
    actor: 'CEO',
  });
  const ok2 = await tools.execute('save_decision', {
    case_id: 'C-LOCK',
    case_version: 2,
    run_id: 'R-LOCK',
    action_type: 'select_alternative',
    selected_alternative: 'Client Render',
    rationale: 'Ok',
    client_request_id: 'REQ-DEDUP-1',
    actor: 'CEO',
  });
  assert.equal(ok1.result.saved, true);
  assert.equal(ok2.result.saved, true);
  assert.equal(ok2.result.deduplicated, true);
  assert.equal(ok1.result.decision_id, ok2.result.decision_id);

  db.close();
});

test('LLM Client: работает против OpenAI-совместимого HTTP-сервера с retry при 429 и fallback при полном сбое', async () => {
  let mode = 'flaky_429';
  let calls = 0;

  const mockServer = http.createServer(async (req, res) => {
    calls += 1;
    if (mode === 'flaky_429' && calls === 1) {
      res.writeHead(429, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'rate limited' }));
      return;
    }
    if (mode === 'always_500') {
      res.writeHead(500, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'server down' }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({
      model: 'mock-gpt-4o-mini',
      usage: { prompt_tokens: 110, completion_tokens: 45 },
      choices: [{ message: { content: JSON.stringify({ goal: 'Тест из Mock OpenAI', user_deliverable: 'Видео', scope_boundaries: 'Границы' }) } }],
    }));
  });

  await new Promise(resolve => mockServer.listen(0, '127.0.0.1', resolve));
  const port = mockServer.address().port;
  const llmConfig = { mode: 'openai', baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'sk-mock-test-key', model: 'gpt-4o-mini' };
  const harness = { llmTimeoutMs: 3000, llmMaxRetries: 2 };

  try {
    // 1. First attempt 429 -> second attempt 200 OK
    const r1 = await invokeStructured({
      skillId: 'A2',
      systemPrompt: 'Extract',
      userPrompt: 'Test',
      context: { prompt: 'Test' },
      llmConfig,
      harnessConfig: harness,
    });
    assert.equal(r1.ok, true);
    assert.equal(r1.usedFallback, false);
    assert.equal(r1.attemptsLog.length, 1);
    assert.equal(r1.output.goal, 'Тест из Mock OpenAI');

    // 2. Always 500 -> exhausts retries -> controlled fallback to deterministic engine
    mode = 'always_500';
    const r2 = await invokeStructured({
      skillId: 'A2',
      systemPrompt: 'Extract',
      userPrompt: 'Test fallback',
      context: { prompt: 'Запуск 2monty', caseCard: { goal: 'Fallback goal' } },
      llmConfig,
      harnessConfig: { llmTimeoutMs: 2000, llmMaxRetries: 1 },
    });
    assert.equal(r2.ok, true);
    assert.equal(r2.usedFallback, true);
    assert.equal(r2.mode, 'fallback_deterministic');
    assert.equal(r2.output.goal, 'Fallback goal');
  } finally {
    await new Promise(resolve => mockServer.close(resolve));
  }
});

test('enforceHarnessLimits блокирует прогон при превышении MAX_TOOL_CALLS, MAX_TOKENS_PER_RUN и RUN_TIMEOUT_MS', async () => {
  const { openDatabase } = await import('../src/db.mjs');
  const { loadConfig } = await import('../src/config.mjs');
  const { createAgentOrchestrator } = await import('../src/agent.mjs');

  const sampleAlts = [
    { id: 'Cloud Computing', name: 'Cloud Computing', complete_deliverable: true },
    { id: 'Client Render', name: 'Client Render', complete_deliverable: true },
    { id: 'Edit Library', name: 'Edit Library', complete_deliverable: false },
  ];
  const sampleConstraints = {
    budget_launch_max: { value: 2500, unit: 'USD', period: 'one_time', status: 'confirmed', source: 'Test' },
    monthly_operating_max: { value: 500, unit: 'USD', period: 'month', status: 'confirmed', source: 'Test' },
    ceo_dev_hours_max: { value: 120, unit: 'hours', period: 'one_time', status: 'confirmed', source: 'Test' },
    ceo_support_hours_monthly_max: { value: 25, unit: 'hours', period: 'month', status: 'confirmed', source: 'Test' },
    deliverable_complete_required: { value: true, unit: 'bool', period: 'per_video', status: 'confirmed', source: 'Test' },
  };
  const sampleCost = {
    'Cloud Computing': {
      launch_cash: { value: 2800, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Test' },
      operating_monthly_base: { value: 180, unit: 'USD', period: 'month', status: 'confirmed', source: 'Test' },
      variable_cost_per_unit: { value: 1.4, unit: 'USD', period: 'unit', status: 'estimate', source: 'Test' },
      ceo_launch_hours: { value: 90, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Test' },
      ceo_support_hours_monthly: { value: 10, unit: 'hours', period: 'month', status: 'estimate', source: 'Test' },
      user_setup_minutes: { value: 5, unit: 'minutes', period: 'one_time', status: 'confirmed', source: 'Test' },
    },
    'Client Render': {
      launch_cash: { value: 1400, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Test' },
      operating_monthly_base: { value: 45, unit: 'USD', period: 'month', status: 'confirmed', source: 'Test' },
      variable_cost_per_unit: { value: 0.15, unit: 'USD', period: 'unit', status: 'estimate', source: 'Test' },
      ceo_launch_hours: { value: 70, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Test' },
      ceo_support_hours_monthly: { value: 16, unit: 'hours', period: 'month', status: 'estimate', source: 'Test' },
      user_setup_minutes: { value: 25, unit: 'minutes', period: 'one_time', status: 'estimate', source: 'Test' },
    },
    'Edit Library': {
      launch_cash: { value: 900, unit: 'USD', period: 'one_time', status: 'estimate', source: 'Test' },
      operating_monthly_base: { value: 20, unit: 'USD', period: 'month', status: 'confirmed', source: 'Test' },
      variable_cost_per_unit: { value: 0, unit: 'USD', period: 'unit', status: 'confirmed', source: 'Test' },
      ceo_launch_hours: { value: 45, unit: 'hours', period: 'one_time', status: 'estimate', source: 'Test' },
      ceo_support_hours_monthly: { value: 8, unit: 'hours', period: 'month', status: 'estimate', source: 'Test' },
      user_setup_minutes: { value: 45, unit: 'minutes', period: 'one_time', status: 'estimate', source: 'Test' },
    },
  };
  const sampleVolume = { monthly_units: { value: 150, unit: 'units', period: 'month', status: 'estimate' } };

  // 1. MAX_TOOL_CALLS
  {
    const db = openDatabase(':memory:');
    const cfg = loadConfig();
    cfg.harness.maxToolCalls = 2;
    const agent = createAgentOrchestrator(db, cfg);
    let outcome;
    try {
      const s1 = await agent.startCaseRun({
        caseId: 'LIM-TOOLS',
        title: 'Tool limit test',
        prompt: 'Оцени 150 видео в месяц',
        alternatives: sampleAlts,
        constraints: sampleConstraints,
        costModel: sampleCost,
        volume: sampleVolume,
      });
      outcome = s1.status === 'blocked' ? s1 : await agent.respondH1Approval({ runId: s1.runId, decision: 'approve' });
    } catch (err) {
      outcome = { status: 'blocked', errorCode: err.code || err.message };
    }
    const row = db.prepare("SELECT status, primary_error_code FROM runs WHERE case_id = 'LIM-TOOLS' ORDER BY started_at DESC LIMIT 1").get();
    assert.equal(row.status, 'blocked');
    assert.equal(row.primary_error_code, 'TOOL_CALL_LIMIT_EXCEEDED');
    assert.ok(String(outcome.errorCode || '').includes('TOOL_CALL_LIMIT_EXCEEDED'));
    db.close();
  }

  // 2. MAX_TOKENS_PER_RUN
  {
    const db = openDatabase(':memory:');
    const cfg = loadConfig();
    cfg.harness.maxTokensPerRun = 50;
    const agent = createAgentOrchestrator(db, cfg);
    let outcome;
    try {
      const s1 = await agent.startCaseRun({
        caseId: 'LIM-TOKENS',
        title: 'Token limit test',
        prompt: 'Оцени 150 видео в месяц',
        alternatives: sampleAlts,
        constraints: sampleConstraints,
        costModel: sampleCost,
        volume: sampleVolume,
      });
      outcome = s1.status === 'blocked' ? s1 : await agent.respondH1Approval({ runId: s1.runId, decision: 'approve' });
    } catch (err) {
      outcome = { status: 'blocked', errorCode: err.code || err.message };
    }
    const row = db.prepare("SELECT status, primary_error_code FROM runs WHERE case_id = 'LIM-TOKENS' ORDER BY started_at DESC LIMIT 1").get();
    assert.equal(row.status, 'blocked');
    assert.equal(row.primary_error_code, 'TOKEN_BUDGET_EXCEEDED');
    assert.ok(String(outcome.errorCode || '').includes('TOKEN_BUDGET_EXCEEDED'));
    db.close();
  }

  // 3. RUN_TIMEOUT_MS
  {
    const db = openDatabase(':memory:');
    const cfg = loadConfig();
    cfg.harness.runTimeoutMs = -1;
    const agent = createAgentOrchestrator(db, cfg);
    let outcome;
    try {
      const s1 = await agent.startCaseRun({
        caseId: 'LIM-TIME',
        title: 'Timeout limit test',
        prompt: 'Оцени 150 видео в месяц',
        alternatives: sampleAlts,
        constraints: sampleConstraints,
        costModel: sampleCost,
        volume: sampleVolume,
      });
      outcome = s1.status === 'blocked' ? s1 : await agent.respondH1Approval({ runId: s1.runId, decision: 'approve' });
    } catch (err) {
      outcome = { status: 'blocked', errorCode: err.code || err.message };
    }
    const row = db.prepare("SELECT status, primary_error_code FROM runs WHERE case_id = 'LIM-TIME' ORDER BY started_at DESC LIMIT 1").get();
    assert.equal(row.status, 'blocked');
    assert.equal(row.primary_error_code, 'RUN_TIMEOUT_EXCEEDED');
    assert.ok(String(outcome.errorCode || '').includes('RUN_TIMEOUT_EXCEEDED'));
    db.close();
  }
});
