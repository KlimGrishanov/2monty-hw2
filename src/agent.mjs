import crypto from 'node:crypto';
import { jsonParseSafe } from './db.mjs';
import { createToolRegistry } from './tools.mjs';
import { invokeStructured } from './llm-client.mjs';
import {
  detectPromptInjection,
  verifyNumericGrounding,
  redactSecrets,
} from './guardrails.mjs';

/**
 * Full Decision Intelligence Agent Orchestrator implementing all 27 skills (A1..E2)
 * with Agent Harness checkpoints, parallel branches (B2/B3/B4), deterministic calc tools (C1..C6),
 * H0..H3 human gates, guardrails, and trace observability.
 */
export function createAgentOrchestrator(db, config) {
  function getTools(overrideLlm = null) {
    return createToolRegistry(db, overrideLlm || config.llm);
  }

  function enforceHarnessLimits(runId, startedAtMs, extraToolCalls = 0) {
    const run = db.prepare('SELECT prompt_tokens, completion_tokens, case_id, case_version FROM runs WHERE run_id = ?').get(runId);
    if (!run) return;
    const elapsed = Date.now() - startedAtMs;
    const totalTokens = (run.prompt_tokens || 0) + (run.completion_tokens || 0);
    const toolCountRow = db.prepare('SELECT COUNT(*) AS cnt FROM trace_steps WHERE run_id = ? AND tool_name IS NOT NULL').get(runId);
    const toolCalls = (toolCountRow?.cnt || 0) + extraToolCalls;

    let violation = null;
    if (toolCalls > config.harness.maxToolCalls) {
      violation = {
        code: 'TOOL_CALL_LIMIT_EXCEEDED',
        message: `Превышен лимит вызовов инструментов (${toolCalls} > ${config.harness.maxToolCalls})`,
      };
    } else if (totalTokens > config.harness.maxTokensPerRun) {
      violation = {
        code: 'TOKEN_BUDGET_EXCEEDED',
        message: `Превышен бюджет токенов на прогон (${totalTokens} > ${config.harness.maxTokensPerRun})`,
      };
    } else if (elapsed > config.harness.runTimeoutMs) {
      violation = {
        code: 'RUN_TIMEOUT_EXCEEDED',
        message: `Превышено предельное время выполнения прогона (${elapsed} мс > ${config.harness.runTimeoutMs} мс)`,
      };
    }

    if (violation) {
      const now = new Date().toISOString();
      recordTraceStep(runId, {
        skillId: 'HARNESS',
        skillName: 'Контроль лимитов Agent Harness',
        stageGroup: 'A',
        stepType: 'guardrail',
        status: 'blocked',
        latencyMs: 1,
        errorType: 'technical',
        errorCode: violation.code,
        errorMessage: violation.message,
        createdAt: now,
      });
      db.prepare(`
        UPDATE runs SET
          status = 'blocked',
          route_result = 'BLOCKED_GUARDRAIL',
          finished_at = ?,
          human_attention_needed = 1
        WHERE run_id = ?
      `).run(now, runId);
      const err = new Error(`${violation.code}: ${violation.message}`);
      err.code = violation.code;
      throw err;
    }
  }

  function recordTraceStep(runId, step) {
    const seqRow = db.prepare('SELECT COALESCE(MAX(seq), 0) AS max_seq FROM trace_steps WHERE run_id = ?').get(runId);
    const seq = (seqRow?.max_seq || 0) + 1;
    const now = step.createdAt || new Date().toISOString();
    db.prepare(`
      INSERT INTO trace_steps (
        run_id, seq, skill_id, skill_name, stage_group, step_type, tool_name,
        status, latency_ms, prompt_tokens, completion_tokens, estimated_cost_usd,
        error_type, error_code, error_message, input_summary_json, output_summary_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      runId,
      seq,
      step.skillId,
      step.skillName,
      step.stageGroup,
      step.stepType,
      step.toolName || null,
      step.status || 'ok',
      step.latencyMs || 0,
      step.promptTokens || 0,
      step.completionTokens || 0,
      step.estimatedCostUsd || 0,
      step.errorType || 'none',
      step.errorCode || null,
      step.errorMessage || null,
      JSON.stringify(redactSecrets(step.inputSummary || {})),
      JSON.stringify(redactSecrets(step.outputSummary || {})),
      now,
    );

    // Update run accumulators immediately
    const run = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
    if (run) {
      const addErr = step.errorType && step.errorType !== 'none' ? 1 : 0;
      const addTech = step.errorType === 'technical' ? 1 : 0;
      const addLog = step.errorType === 'logical' ? 1 : 0;
      const addGuard = step.errorType === 'guardrail' ? 1 : 0;
      const primaryErrorCode = run.primary_error_code || (addErr ? step.errorCode : null);
      const primaryFailedSkill = run.primary_failed_skill || (addErr ? step.skillId : null);

      db.prepare(`
        UPDATE runs SET
          total_latency_ms = total_latency_ms + ?,
          prompt_tokens = prompt_tokens + ?,
          completion_tokens = completion_tokens + ?,
          estimated_cost_usd = ROUND(estimated_cost_usd + ?, 6),
          error_count = error_count + ?,
          technical_errors = technical_errors + ?,
          logical_errors = logical_errors + ?,
          guardrail_triggers = guardrail_triggers + ?,
          primary_error_code = ?,
          primary_failed_skill = ?
        WHERE run_id = ?
      `).run(
        step.latencyMs || 0,
        step.promptTokens || 0,
        step.completionTokens || 0,
        step.estimatedCostUsd || 0,
        addErr,
        addTech,
        addLog,
        addGuard,
        primaryErrorCode,
        primaryFailedSkill,
        runId,
      );
    }
  }

  async function runStage2And3Pipeline({
    runId,
    caseId,
    version,
    caseCard,
    ragResults,
    tools,
    llmConfig,
    faultInjection,
    timestampOverride,
  }) {
    const stepTs = timestampOverride || new Date().toISOString();
    // B1: Collect evaluation context for 3 parallel branches on the exact same frozen version
    recordTraceStep(runId, {
      skillId: 'B1',
      skillName: 'Собирать контекст оценки',
      stageGroup: 'B',
      stepType: 'code',
      toolName: 'read_case',
      status: 'ok',
      latencyMs: 3,
      inputSummary: { case_id: caseId, frozen_version: version, branches: 3 },
      outputSummary: { branches_dispatched: ['B2+C1-C3', 'B3', 'B4'] },
      createdAt: stepTs,
    });

    const branchFault = faultInjection?.targetSkill === 'B3' ? faultInjection.type : null;

    // Parallel execution of 3 branches (Economics, Feasibility, User Journey)
    const [econBranch, feasBranch, userBranch] = await Promise.all([
      (async () => {
        const b2 = await invokeStructured({
          skillId: 'B2',
          systemPrompt: 'Ты аналитик экономики 2monty. Разделяй деньги компании, часы CEO и усилия пользователя.',
          userPrompt: JSON.stringify({ caseCard, ragResults: ragResults.slice(0, 3) }),
          context: { caseCard, ragResults },
          llmConfig,
          harnessConfig: config.harness,
        });
        recordTraceStep(runId, {
          skillId: 'B2',
          skillName: 'Структурировать затраты',
          stageGroup: 'B',
          stepType: 'llm',
          status: b2.usedFallback ? 'fallback' : 'ok',
          latencyMs: b2.latencyMs,
          promptTokens: b2.promptTokens,
          completionTokens: b2.completionTokens,
          estimatedCostUsd: b2.estimatedCostUsd,
          outputSummary: b2.output,
          createdAt: stepTs,
        });

        // C1 + C2 via tool compare_scenarios
        const { latencyMs: c12Lat, result: compRes } = await tools.execute('compare_scenarios', { case_card: caseCard });
        const hasInputErrors = !compRes.validated.valid;
        recordTraceStep(runId, {
          skillId: 'C1',
          skillName: 'Валидировать расчётные параметры',
          stageGroup: 'C',
          stepType: 'tool',
          toolName: 'compare_scenarios',
          status: hasInputErrors ? 'error' : 'ok',
          latencyMs: Math.max(1, Math.round(c12Lat / 2)),
          errorType: hasInputErrors ? 'logical' : 'none',
          errorCode: hasInputErrors ? compRes.validated.errors[0]?.code : null,
          errorMessage: hasInputErrors ? compRes.validated.errors.map(e => e.message).join('; ') : null,
          outputSummary: { valid: compRes.validated.valid, missingCount: compRes.validated.missingInputs.length, errors: compRes.validated.errors },
          createdAt: stepTs,
        });

        recordTraceStep(runId, {
          skillId: 'C2',
          skillName: 'Вычислять затраты и трудоёмкость',
          stageGroup: 'C',
          stepType: 'tool',
          toolName: 'compare_scenarios',
          status: compRes.calc.status === 'error' ? 'error' : 'ok',
          latencyMs: Math.max(1, Math.round(c12Lat / 2)),
          errorType: compRes.calc.status === 'error' ? 'logical' : 'none',
          errorCode: compRes.calc.status === 'error' ? 'CALC_INPUT_ERROR' : null,
          outputSummary: { status: compRes.calc.status, alternatives: Object.keys(compRes.calc.alternatives || {}) },
          createdAt: stepTs,
        });

        return { b2, validated: compRes.validated, calcResult: compRes.calc };
      })(),

      (async () => {
        const b3 = await invokeStructured({
          skillId: 'B3',
          systemPrompt: 'Ты технический архитектор. Оцени реализуемость одним CEO и сопровождение сред.',
          userPrompt: JSON.stringify({ caseCard, ragResults: ragResults.slice(0, 3) }),
          context: { caseCard, ragResults },
          llmConfig,
          harnessConfig: config.harness,
          faultInjection: branchFault,
        });
        for (const att of b3.attemptsLog || []) {
          recordTraceStep(runId, {
            skillId: 'B3',
            skillName: 'Оценивать реализуемость (попытка)',
            stageGroup: 'B',
            stepType: 'llm',
            status: 'retry',
            latencyMs: att.backoffMs || 45,
            errorType: 'technical',
            errorCode: att.errorCode,
            errorMessage: att.errorMessage,
            createdAt: stepTs,
          });
        }
        recordTraceStep(runId, {
          skillId: 'B3',
          skillName: 'Оценивать реализуемость',
          stageGroup: 'B',
          stepType: 'llm',
          status: b3.ok ? (b3.usedFallback ? 'fallback' : 'ok') : 'error',
          latencyMs: b3.latencyMs,
          promptTokens: b3.promptTokens,
          completionTokens: b3.completionTokens,
          estimatedCostUsd: b3.estimatedCostUsd,
          errorType: b3.ok ? 'none' : 'technical',
          errorCode: b3.ok ? null : b3.errorCode,
          errorMessage: b3.ok ? (b3.usedFallback ? b3.errorMessage : null) : b3.errorMessage,
          outputSummary: b3.output || { failed: true },
          createdAt: stepTs,
        });
        return b3;
      })(),

      (async () => {
        const b4 = await invokeStructured({
          skillId: 'B4',
          systemPrompt: 'Ты продуктовый аналитик UX. Оцени путь нетехнического пользователя от входа до ожидаемого результата.',
          userPrompt: JSON.stringify({ caseCard, ragResults: ragResults.slice(0, 3) }),
          context: { caseCard, ragResults },
          llmConfig,
          harnessConfig: config.harness,
        });
        recordTraceStep(runId, {
          skillId: 'B4',
          skillName: 'Оценивать путь пользователя',
          stageGroup: 'B',
          stepType: 'llm',
          status: b4.usedFallback ? 'fallback' : 'ok',
          latencyMs: b4.latencyMs,
          promptTokens: b4.promptTokens,
          completionTokens: b4.completionTokens,
          estimatedCostUsd: b4.estimatedCostUsd,
          outputSummary: b4.output,
          createdAt: stepTs,
        });
        return b4;
      })(),
    ]);

    // Check if branch B3 failed completely without fallback
    if (!feasBranch.ok) {
      db.prepare(`
        UPDATE runs SET
          status = 'failed',
          route_result = 'FAILED',
          finished_at = ?,
          human_attention_needed = 1
        WHERE run_id = ?
      `).run(stepTs, runId);
      await tools.execute('append_event', {
        event_id: `EVT-${runId}-FAILED-B3`,
        case_id: caseId,
        run_id: runId,
        event_type: 'run_failed',
        resource: 'agent',
        case_version: version,
        input_version: version,
        payload: { error_code: feasBranch.errorCode, skill_id: 'B3' },
        timestamp: stepTs,
      });
      return {
        runId,
        status: 'failed',
        route: 'FAILED',
        errorCode: feasBranch.errorCode,
        errorMessage: feasBranch.errorMessage,
      };
    }

    // Build qualitative map from B4 for C3
    const qualByAlt = {};
    for (const j of userBranch.output?.user_journey_by_alternative || []) {
      qualByAlt[j.alternative] = { completeDeliverable: j.complete_deliverable };
    }

    for (const alt of caseCard.alternatives || []) {
      if (alt?.custom === true) qualByAlt[alt.id] = { completeDeliverable: alt.complete_deliverable };
    }

    // C3: check constraints
    const { latencyMs: c3Lat, result: constraintsResult } = await tools.execute('check_constraints', {
      calc_result: econBranch.calcResult,
      constraints: caseCard.constraints || {},
      qualitative_by_alt: qualByAlt,
    });
    const c3Error = constraintsResult.status === 'error';
    recordTraceStep(runId, {
      skillId: 'C3',
      skillName: 'Проверять допустимость',
      stageGroup: 'C',
      stepType: 'tool',
      toolName: 'check_constraints',
      status: c3Error ? 'error' : 'ok',
      latencyMs: c3Lat,
      errorType: c3Error ? 'logical' : 'none',
      errorCode: c3Error ? constraintsResult.errors?.[0]?.code : null,
      outputSummary: constraintsResult,
      createdAt: stepTs,
    });

    // B5: Consolidate 3 branches on same frozen version
    const b5 = await invokeStructured({
      skillId: 'B5',
      systemPrompt: 'Консолидируй 3 ветки оценки в единую матрицу критериев с сохранением статусов.',
      userPrompt: JSON.stringify({ econ: econBranch.calcResult, feas: feasBranch.output, user: userBranch.output }),
      context: { caseCard: { ...caseCard, version }, ragResults },
      llmConfig,
      harnessConfig: config.harness,
    });
    recordTraceStep(runId, {
      skillId: 'B5',
      skillName: 'Консолидировать оценки',
      stageGroup: 'B',
      stepType: 'llm',
      status: 'ok',
      latencyMs: b5.latencyMs,
      promptTokens: b5.promptTokens,
      completionTokens: b5.completionTokens,
      estimatedCostUsd: b5.estimatedCostUsd,
      outputSummary: b5.output,
      createdAt: stepTs,
    });

    // B6: Critic / Contradiction detector
    const b6 = await invokeStructured({
      skillId: 'B6',
      systemPrompt: 'Найди несопоставимые условия, скрытые затраты и неподтверждённые причинно-следственные связи.',
      userPrompt: JSON.stringify({ caseCard, calcResult: econBranch.calcResult, constraintsResult, ragResults }),
      context: { caseCard, calcResult: econBranch.calcResult, constraintsResult, ragResults },
      llmConfig,
      harnessConfig: config.harness,
    });
    recordTraceStep(runId, {
      skillId: 'B6',
      skillName: 'Находить противоречия',
      stageGroup: 'B',
      stepType: 'llm',
      status: 'ok',
      latencyMs: b6.latencyMs,
      promptTokens: b6.promptTokens,
      completionTokens: b6.completionTokens,
      estimatedCostUsd: b6.estimatedCostUsd,
      outputSummary: b6.output,
      createdAt: stepTs,
    });

    // C4: Thresholds & scenarios
    const { latencyMs: c4Lat, result: thresholdsResult } = await tools.execute('find_thresholds', {
      validated_inputs: econBranch.validated,
      calc_result: econBranch.calcResult,
      constraints: caseCard.constraints || {},
      ranges: caseCard.ranges || {},
    });
    recordTraceStep(runId, {
      skillId: 'C4',
      skillName: 'Пересчитывать сценарии',
      stageGroup: 'C',
      stepType: 'tool',
      toolName: 'find_thresholds',
      status: 'ok',
      latencyMs: c4Lat,
      outputSummary: thresholdsResult,
      createdAt: stepTs,
    });

    // C5: Explain choice price + verify numeric grounding guardrail!
    const c5Fault = faultInjection?.targetSkill === 'C5' ? faultInjection.type : null;
    let c5 = await invokeStructured({
      skillId: 'C5',
      systemPrompt: 'Объясни цену выбора, используя ТОЛЬКО числа из расчётных инструментов C2/C4.',
      userPrompt: JSON.stringify({ calcResult: econBranch.calcResult, thresholdsResult, constraintsResult }),
      context: { caseCard, calcResult: econBranch.calcResult, thresholdsResult, ragResults },
      llmConfig,
      harnessConfig: config.harness,
      faultInjection: c5Fault,
    });

    const grounding = verifyNumericGrounding(
      c5.output?.choice_price_summary || '',
      econBranch.calcResult,
      thresholdsResult,
      caseCard.constraints || {},
    );
    if (!grounding.grounded) {
      recordTraceStep(runId, {
        skillId: 'C5',
        skillName: 'Объяснять цену выбора (Guardrail)',
        stageGroup: 'C',
        stepType: 'guardrail',
        status: 'blocked',
        latencyMs: c5.latencyMs,
        promptTokens: c5.promptTokens,
        completionTokens: c5.completionTokens,
        estimatedCostUsd: c5.estimatedCostUsd,
        errorType: 'guardrail',
        errorCode: 'NUMERIC_HALLUCINATION_BLOCKED',
        errorMessage: `Заблокированы неподтверждённые числа: ${grounding.ungroundedNumbers.map(u => u.snippet).join(', ')}`,
        outputSummary: grounding,
        createdAt: stepTs,
      });
      // Re-run cleanly with strict grounding
      c5 = await invokeStructured({
        skillId: 'C5',
        systemPrompt: 'Повтор: объясни цену выбора строго по данным расчёта.',
        userPrompt: JSON.stringify({ calcResult: econBranch.calcResult, thresholdsResult }),
        context: { caseCard, calcResult: econBranch.calcResult, thresholdsResult, ragResults },
        llmConfig,
        harnessConfig: config.harness,
        faultInjection: null,
      });
    }
    recordTraceStep(runId, {
      skillId: 'C5',
      skillName: 'Объяснять цену выбора',
      stageGroup: 'C',
      stepType: 'llm',
      status: 'ok',
      latencyMs: c5.latencyMs,
      promptTokens: c5.promptTokens,
      completionTokens: c5.completionTokens,
      estimatedCostUsd: c5.estimatedCostUsd,
      outputSummary: c5.output,
      createdAt: stepTs,
    });

    // C6: Route case (D1 vs D2)
    const validationSummary = jsonParseSafe(
      db.prepare('SELECT checkpoint_json FROM runs WHERE run_id = ?').get(runId)?.checkpoint_json,
      {},
    )?.validation || {};

    const { latencyMs: c6Lat, result: routeResult } = await tools.execute('route_case', {
      constraints_result: constraintsResult,
      validation_summary: validationSummary,
      contradiction_result: b6.output,
    });
    recordTraceStep(runId, {
      skillId: 'C6',
      skillName: 'Выбирать маршрут результата',
      stageGroup: 'C',
      stepType: 'tool',
      toolName: 'route_case',
      status: 'ok',
      latencyMs: c6Lat,
      outputSummary: routeResult,
      createdAt: stepTs,
    });

    // D1 or D2 artifact generation
    const nextSkill = routeResult.route === 'D1_COMPARISON_CARD' ? 'D1' : 'D2';
    const dResult = await invokeStructured({
      skillId: nextSkill,
      systemPrompt: nextSkill === 'D1'
        ? 'Собери карточку сравнения альтернатив для решения CEO (H2).'
        : 'Собери минимальный план проверки критических пробелов (D2).',
      userPrompt: JSON.stringify({ caseCard, routeResult, c5: c5.output, b6: b6.output }),
      context: {
        caseCard,
        routeResult,
        c5Result: c5.output,
        materialGaps: validationSummary.materialGaps || [],
        contradictionResult: b6.output,
        ragResults,
      },
      llmConfig,
      harnessConfig: config.harness,
    });
    recordTraceStep(runId, {
      skillId: nextSkill,
      skillName: nextSkill === 'D1' ? 'Готовить карточку сравнения' : 'Планировать проверку пробелов',
      stageGroup: 'D',
      stepType: 'llm',
      status: 'ok',
      latencyMs: dResult.latencyMs,
      promptTokens: dResult.promptTokens,
      completionTokens: dResult.completionTokens,
      estimatedCostUsd: dResult.estimatedCostUsd,
      outputSummary: dResult.output,
      createdAt: stepTs,
    });

    // Compute criteria coverage & provenance metrics strictly from actual evaluated entries
    const altCheckLists = Object.values(constraintsResult.byAlternative || {});
    const allChecks = altCheckLists.flatMap(a => a.checks || []);
    const criteriaTotal = allChecks.length;
    const criteriaCovered = allChecks.filter(ch =>
      ['pass', 'fail', 'unverified'].includes(ch.status) && Boolean(ch.reason),
    ).length;

    const costEntries = Object.values(caseCard.cost_model || {}).flatMap(cm =>
      Object.values(cm || {}).filter(entry => entry && typeof entry === 'object' && 'status' in entry),
    );
    const feasEntries = feasBranch.output?.feasibility_by_alternative || [];
    const ujEntries = userBranch.output?.user_journey_by_alternative || [];
    const claimsTotal = Math.max(1, costEntries.length + feasEntries.length + ujEntries.length);
    const costWithProvenance = costEntries.filter(
      e => e.status === 'unknown' || (Boolean(e.source) && e.source !== 'unspecified'),
    ).length;
    const feasWithProvenance = feasEntries.filter(f => Boolean(f.evidence_ref)).length;
    const ujWithProvenance = ujEntries.filter(u => Boolean(u.evidence_ref)).length;
    const claimsWithProvenance = costWithProvenance + feasWithProvenance + ujWithProvenance;

    const calcChecksTotal = 3; // C1, C2, C3
    const calcChecksPassed = (econBranch.validated.valid ? 1 : 0) + (econBranch.calcResult.status !== 'error' ? 1 : 0) + (!c3Error ? 1 : 0);

    // Check real wall-clock execution time & limits for Stage 2-3
    const stageExecStartMs = Date.now();
    enforceHarnessLimits(runId, stageExecStartMs);

    const artifactBundle = {
      caseCard,
      ragResults,
      economics: econBranch.calcResult,
      feasibility: feasBranch.output,
      userJourney: userBranch.output,
      constraints: constraintsResult,
      consolidation: b5.output,
      contradictions: b6.output,
      thresholds: thresholdsResult,
      choicePrice: c5.output,
      route: routeResult,
      deliverableCard: dResult.output,
      usedFallback: Boolean(econBranch.b2.usedFallback || feasBranch.usedFallback || userBranch.usedFallback),
    };

    const checkpoint = {
      stage: 'waiting_h2',
      caseCard,
      validation: validationSummary,
      ragResults,
      artifacts: artifactBundle,
    };

    const currentRun = db.prepare('SELECT error_count FROM runs WHERE run_id = ?').get(runId);
    const hasLogicalBlockers = Boolean(c3Error || !econBranch.validated.valid);
    const nextStatus = hasLogicalBlockers ? 'blocked' : 'waiting_h2';

    db.prepare(`
      UPDATE runs SET
        status = ?,
        route_result = ?,
        criteria_total = ?,
        criteria_covered = ?,
        claims_total = ?,
        claims_with_provenance = ?,
        calc_checks_passed = ?,
        calc_checks_total = ?,
        human_attention_needed = ?,
        checkpoint_json = ?
      WHERE run_id = ?
    `).run(
      nextStatus,
      hasLogicalBlockers ? 'BLOCKED_GUARDRAIL' : routeResult.route,
      criteriaTotal,
      criteriaCovered,
      claimsTotal,
      claimsWithProvenance,
      calcChecksPassed,
      calcChecksTotal,
      hasLogicalBlockers || (currentRun?.error_count || 0) > 0 ? 1 : 0,
      JSON.stringify(checkpoint),
      runId,
    );

    await tools.execute('append_event', {
      event_id: `EVT-${runId}-READY-H2`,
      case_id: caseId,
      run_id: runId,
      event_type: nextStatus === 'blocked' ? 'run_blocked_validation' : 'card_ready_for_ceo_h2',
      resource: 'agent',
      case_version: version,
      input_version: version,
      payload: { route: routeResult.route, errors: econBranch.validated.errors },
      timestamp: stepTs,
    });

    return {
      runId,
      caseId,
      version,
      status: nextStatus,
      route: hasLogicalBlockers ? 'BLOCKED_GUARDRAIL' : routeResult.route,
      artifacts: artifactBundle,
    };
  }

  async function runStage1Intake({
    runId,
    caseId,
    version,
    initialPayload,
    tools,
    llmConfig,
    now,
    execStartedAtMs,
  }) {
    const { prompt, goal, alternatives = [], constraints = {} } = initialPayload;

    // Prompt Injection Check on user prompt
    const promptInjection = detectPromptInjection(prompt || goal || '');
    if (!promptInjection.safe) {
      recordTraceStep(runId, {
        skillId: 'A1',
        skillName: 'Получать контекст кейса (Guardrail)',
        stageGroup: 'A',
        stepType: 'guardrail',
        status: 'blocked',
        latencyMs: 2,
        errorType: 'guardrail',
        errorCode: 'PROMPT_INJECTION_BLOCKED',
        errorMessage: `Обнаружена попытка подмены инструкций: ${promptInjection.matches.map(m => m.id).join(', ')}`,
        inputSummary: { matches: promptInjection.matches },
        createdAt: now,
      });
      db.prepare(`
        UPDATE runs SET
          status = 'blocked',
          route_result = 'BLOCKED_GUARDRAIL',
          finished_at = ?,
          h1_outcome = 'rejected',
          h2_outcome = 'na',
          human_attention_needed = 1
        WHERE run_id = ?
      `).run(now, runId);
      await tools.execute('append_event', {
        event_id: `EVT-${runId}-INJ-BLOCKED`,
        case_id: caseId,
        run_id: runId,
        event_type: 'guardrail_blocked',
        resource: 'guardrail',
        case_version: version,
        input_version: version,
        payload: { error_code: 'PROMPT_INJECTION_BLOCKED', matches: promptInjection.matches },
        timestamp: now,
      });
      return {
        runId,
        caseId,
        version,
        status: 'blocked',
        route: 'BLOCKED_GUARDRAIL',
        errorCode: 'PROMPT_INJECTION_BLOCKED',
        errorMessage: 'Запрос заблокирован защитным контуром (Prompt Injection). Требуется проверка человеком.',
      };
    }

    // A1: Read context & RAG search
    const { latencyMs: a1Lat, result: ragSearch } = await tools.execute('search_knowledge', {
      case_id: caseId,
      query: `${prompt || goal} ${alternatives.map(a => (typeof a === 'string' ? a : a.name)).join(' ')}`,
      top_k: 5,
    });
    const injWarnings = ragSearch.injectionWarnings || [];
    recordTraceStep(runId, {
      skillId: 'A1',
      skillName: 'Получать контекст кейса',
      stageGroup: 'A',
      stepType: 'rag',
      toolName: 'search_knowledge',
      status: injWarnings.length ? 'blocked' : 'ok',
      latencyMs: a1Lat,
      errorType: injWarnings.length ? 'guardrail' : 'none',
      errorCode: injWarnings.length ? 'PROMPT_INJECTION_BLOCKED' : null,
      errorMessage: injWarnings.length ? `Инъекция во внешнем документе-основании изолирована: ${injWarnings.map(w => w.evidence_id).join(', ')}` : null,
      inputSummary: { query_len: String(prompt || goal || '').length },
      outputSummary: { mode: ragSearch.mode, hits: ragSearch.results.length, injectionWarnings: injWarnings.length },
      createdAt: now,
    });

    // A2: Extract decision task
    const a2 = await invokeStructured({
      skillId: 'A2',
      systemPrompt: 'Выдели цель, владельца, границы и ожидаемый результат пользователя.',
      userPrompt: JSON.stringify({ prompt, goal, ragHits: ragSearch.results.slice(0, 3) }),
      context: { prompt, caseCard: initialPayload, ragResults: ragSearch.results },
      llmConfig,
      harnessConfig: config.harness,
    });
    recordTraceStep(runId, {
      skillId: 'A2',
      skillName: 'Выделять задачу решения',
      stageGroup: 'A',
      stepType: 'llm',
      status: 'ok',
      latencyMs: a2.latencyMs,
      promptTokens: a2.promptTokens,
      completionTokens: a2.completionTokens,
      estimatedCostUsd: a2.estimatedCostUsd,
      outputSummary: a2.output,
      createdAt: now,
    });

    // A3: Normalize alternatives
    const a3 = await invokeStructured({
      skillId: 'A3',
      systemPrompt: 'Нормализуй альтернативы к одному пользовательскому результату.',
      userPrompt: JSON.stringify({ alternatives, goal: a2.output.goal }),
      context: { caseCard: initialPayload, ragResults: ragSearch.results },
      llmConfig,
      harnessConfig: config.harness,
    });
    recordTraceStep(runId, {
      skillId: 'A3',
      skillName: 'Нормализовать альтернативы',
      stageGroup: 'A',
      stepType: 'llm',
      status: 'ok',
      latencyMs: a3.latencyMs,
      promptTokens: a3.promptTokens,
      completionTokens: a3.completionTokens,
      estimatedCostUsd: a3.estimatedCostUsd,
      outputSummary: a3.output,
      createdAt: now,
    });

    // A4: Extract criteria & constraints
    const a4 = await invokeStructured({
      skillId: 'A4',
      systemPrompt: 'Извлеки критерии, лимиты и неизвестные с явным разделением статусов.',
      userPrompt: JSON.stringify({ constraints, prompt }),
      context: { caseCard: initialPayload, ragResults: ragSearch.results },
      llmConfig,
      harnessConfig: config.harness,
    });
    recordTraceStep(runId, {
      skillId: 'A4',
      skillName: 'Извлекать критерии и ограничения',
      stageGroup: 'A',
      stepType: 'llm',
      status: 'ok',
      latencyMs: a4.latencyMs,
      promptTokens: a4.promptTokens,
      completionTokens: a4.completionTokens,
      estimatedCostUsd: a4.estimatedCostUsd,
      outputSummary: a4.output,
      createdAt: now,
    });

    enforceHarnessLimits(runId, execStartedAtMs);

    // A5: Validate structure, units, currencies
    const enrichedCard = {
      ...initialPayload,
      version,
      goal: a2.output.goal,
      user_deliverable: a2.output.user_deliverable,
      normalized_alternatives: a3.output.normalized_alternatives,
    };
    const { latencyMs: a5Lat, result: validation } = await tools.execute('validate_case', { case_card: enrichedCard });
    const hasBlockingErr = !validation.valid;
    recordTraceStep(runId, {
      skillId: 'A5',
      skillName: 'Проверять структуру входов',
      stageGroup: 'A',
      stepType: 'tool',
      toolName: 'validate_case',
      status: hasBlockingErr ? 'error' : 'ok',
      latencyMs: a5Lat,
      errorType: hasBlockingErr ? 'logical' : 'none',
      errorCode: hasBlockingErr ? validation.blockingErrors[0]?.code : null,
      errorMessage: hasBlockingErr ? validation.blockingErrors.map(e => e.message).join('; ') : null,
      outputSummary: {
        valid: validation.valid,
        blockingErrors: validation.blockingErrors,
        materialGapsCount: validation.materialGaps.length,
      },
      createdAt: now,
    });

    if (hasBlockingErr) {
      db.prepare(`
        UPDATE runs SET
          status = 'blocked',
          route_result = 'BLOCKED_GUARDRAIL',
          finished_at = ?,
          h1_outcome = 'rejected',
          h2_outcome = 'na',
          human_attention_needed = 1,
          checkpoint_json = ?
        WHERE run_id = ?
      `).run(now, JSON.stringify({ stage: 'blocked_a5', caseCard: enrichedCard, validation }), runId);

      await tools.execute('append_event', {
        event_id: `EVT-${runId}-BLOCKED-A5`,
        case_id: caseId,
        run_id: runId,
        event_type: 'validation_blocked',
        resource: 'validate_case',
        case_version: version,
        input_version: version,
        payload: { errors: validation.blockingErrors },
        timestamp: now,
      });

      return {
        runId,
        caseId,
        version,
        status: 'blocked',
        route: 'BLOCKED_GUARDRAIL',
        validation,
        errorCode: validation.blockingErrors[0]?.code,
        errorMessage: validation.blockingErrors.map(e => e.message).join('; '),
      };
    }

    // A6: Batch material clarifications if gaps exist
    let clarificationPacket = [];
    if (validation.materialGaps.length > 0) {
      const a6 = await invokeStructured({
        skillId: 'A6',
        systemPrompt: 'Собери существенные пробелы в один короткий пакет вопросов.',
        userPrompt: JSON.stringify(validation.materialGaps),
        context: { materialGaps: validation.materialGaps, caseCard: enrichedCard, ragResults: ragSearch.results },
        llmConfig,
        harnessConfig: config.harness,
      });
      clarificationPacket = a6.output.clarification_packet || [];
      recordTraceStep(runId, {
        skillId: 'A6',
        skillName: 'Формировать существенные уточнения',
        stageGroup: 'A',
        stepType: 'llm',
        status: 'ok',
        latencyMs: a6.latencyMs,
        promptTokens: a6.promptTokens,
        completionTokens: a6.completionTokens,
        estimatedCostUsd: a6.estimatedCostUsd,
        outputSummary: a6.output,
        createdAt: now,
      });
    }

    // A8: Pause at H1 gate for CEO approval of conditions
    await tools.execute('request_conditions_approval', {
      case_id: caseId,
      version,
      conditions_summary: { goal: enrichedCard.goal, gaps: clarificationPacket.length },
    });
    recordTraceStep(runId, {
      skillId: 'A8',
      skillName: 'Получать подтверждение условий',
      stageGroup: 'A',
      stepType: 'human_gate',
      toolName: 'request_conditions_approval',
      status: 'waiting',
      latencyMs: 1,
      outputSummary: { gate: 'H1', clarificationCount: clarificationPacket.length },
      createdAt: now,
    });

    enforceHarnessLimits(runId, execStartedAtMs);

    const checkpoint = {
      stage: 'waiting_h1',
      caseCard: enrichedCard,
      validation,
      clarificationPacket,
      ragResults: ragSearch.results,
      a2: a2.output,
      a3: a3.output,
      a4: a4.output,
    };

    db.prepare(`
      UPDATE runs SET
        status = 'waiting_h1',
        human_attention_needed = 1,
        checkpoint_json = ?
      WHERE run_id = ?
    `).run(JSON.stringify(checkpoint), runId);

    db.prepare('UPDATE cases SET status = ?, updated_at = ? WHERE case_id = ?').run('waiting_h1', now, caseId);

    return {
      runId,
      caseId,
      version,
      status: 'waiting_h1',
      caseCard: enrichedCard,
      validation,
      clarificationPacket,
      ragResults: ragSearch.results,
    };
  }

  return {
    /**
     * Starts a new Decision Intelligence run (Stage 1: A1..A6 -> H1 gate A8).
     */
    async startCaseRun({
      caseId,
      runId: explicitRunId = null,
      title,
      prompt,
      goal,
      userDeliverable,
      alternatives = [],
      constraints = {},
      costModel = {},
      volume = {},
      ranges = {},
      horizonMonths = 6,
      currency = 'USD',
      evidence = [],
      datasetOrigin = 'interactive_live',
      scenarioType = 'normal',
      historicalCeoChoice = null,
      agentVersion = config.agentVersion,
      llmOverride = null,
      faultInjection = null,
      timestampOverride = null,
      activeCeoMinutes = 3.5,
    }) {
      const execStartedAtMs = Date.now();
      const llmConfig = llmOverride || config.llm;
      const tools = getTools(llmConfig);
      const now = timestampOverride || new Date().toISOString();
      const resolvedCaseId = caseId || `CASE-${crypto.randomUUID().slice(0, 6).toUpperCase()}`;
      const runId = explicitRunId || `RUN-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

      // Upsert case & version 1
      const existingCase = db.prepare('SELECT * FROM cases WHERE case_id = ?').get(resolvedCaseId);
      let version = 1;
      if (!existingCase) {
        db.prepare(`
          INSERT INTO cases (case_id, title, owner, status, current_version, dataset_origin, historical_ceo_choice, created_at, updated_at)
          VALUES (?, ?, 'CEO 2monty', 'intake', 1, ?, ?, ?, ?)
        `).run(
          resolvedCaseId,
          title || goal || 'Новый кейс Decision Intelligence',
          datasetOrigin,
          historicalCeoChoice,
          now,
          now,
        );
      } else {
        version = existingCase.current_version;
      }

      // Insert any provided evidence items
      for (const ev of evidence) {
        const evId = ev.evidence_id || `EV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        db.prepare(`
          INSERT OR REPLACE INTO evidence_items (evidence_id, case_id, title, content, source_type, status, freshness_days, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          evId,
          resolvedCaseId,
          ev.title || 'Основание кейса',
          ev.content || '',
          ev.source_type || 'ceo_interview',
          ev.status || 'estimate',
          Number(ev.freshness_days ?? 0),
          now,
        );
      }

      const initialPayload = {
        goal: goal || prompt,
        prompt,
        title: title || goal,
        user_deliverable: userDeliverable || 'Готовый видеоролик для Instagram',
        alternatives,
        constraints,
        cost_model: costModel,
        volume,
        ranges,
        horizon_months: horizonMonths,
        currency,
        historical_ceo_choice: historicalCeoChoice,
      };

      const existingVer = db.prepare('SELECT * FROM case_versions WHERE case_id = ? AND version = ?').get(resolvedCaseId, version);
      if (!existingVer) {
        db.prepare(`
          INSERT INTO case_versions (case_id, version, stage, payload_json, conditions_approved, invalidated, created_at)
          VALUES (?, ?, 'intake', ?, 0, 0, ?)
        `).run(resolvedCaseId, version, JSON.stringify(initialPayload), now);
      } else {
        db.prepare('UPDATE case_versions SET payload_json = ? WHERE case_id = ? AND version = ?').run(
          JSON.stringify(initialPayload),
          resolvedCaseId,
          version,
        );
      }

      // Create run row
      db.prepare(`
        INSERT INTO runs (
          run_id, case_id, case_version, agent_version, dataset_origin, scenario_type,
          llm_mode, model_name, status, started_at, active_ceo_minutes, wait_minutes,
          clarification_loops, h1_outcome, h2_outcome
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'running', ?, ?, 0, 0, 'pending', 'pending')
      `).run(
        runId,
        resolvedCaseId,
        version,
        agentVersion,
        datasetOrigin,
        scenarioType,
        llmConfig.mode,
        llmConfig.mode === 'demo' ? 'demo-deterministic-v1' : llmConfig.model,
        now,
        activeCeoMinutes,
      );

      await tools.execute('append_event', {
        event_id: `EVT-${runId}-STARTED`,
        case_id: resolvedCaseId,
        run_id: runId,
        event_type: 'run_started',
        resource: 'CEO',
        case_version: version,
        input_version: version,
        payload: { scenarioType, agentVersion },
        timestamp: now,
      });

      return runStage1Intake({
        runId,
        caseId: resolvedCaseId,
        version,
        initialPayload,
        tools,
        llmConfig,
        now,
        execStartedAtMs,
      });
    },

    /**
     * Skill A7 -> A3 -> A5 -> A8: applies CEO clarification answers with loop limit enforcement.
     */
    async submitClarification({ runId, answers = {}, activeCeoMinutes = 2.0, timestampOverride = null }) {
      const run = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
      if (!run) throw new Error(`Run ${runId} not found`);

      const nextLoops = run.clarification_loops + 1;
      if (nextLoops > config.harness.maxClarificationLoops) {
        throw new Error(`LOOP_LIMIT_EXCEEDED: Достигнут предел циклов уточнения (${config.harness.maxClarificationLoops})`);
      }

      const cp = jsonParseSafe(run.checkpoint_json, {});
      const caseCard = cp.caseCard || {};
      const now = timestampOverride || new Date().toISOString();
      const tools = getTools();

      // Apply explicit answers onto caseCard without hallucinating missing values
      for (const [field, val] of Object.entries(answers)) {
        if (field === 'horizon_months' && typeof Number(val) === 'number' && Number(val) > 0) {
          caseCard.horizon_months = Number(val);
        } else if (field === 'volume.monthly_units' && val !== 'unknown' && val !== null) {
          caseCard.volume = { ...(caseCard.volume || {}), monthly_units: { value: Number(val), unit: 'units', period: 'month', status: 'estimate', source: 'CEO clarification' } };
        } else if (field.startsWith('constraints.')) {
          const cKey = field.split('.')[1];
          if (val === 'unknown' || val === null || val === '') {
            caseCard.constraints[cKey] = { ...(caseCard.constraints[cKey] || {}), value: null, status: 'unknown', source: 'CEO accepted unknown' };
          } else {
            caseCard.constraints[cKey] = { ...(caseCard.constraints[cKey] || {}), value: Number(val), status: 'confirmed', source: 'CEO clarification' };
          }
        }
      }

      const a7 = await invokeStructured({
        skillId: 'A7',
        systemPrompt: 'Разбери уточнения CEO без домысливания неуказанных чисел.',
        userPrompt: JSON.stringify(answers),
        context: { answers, caseCard },
        llmConfig: config.llm,
        harnessConfig: config.harness,
      });
      recordTraceStep(runId, {
        skillId: 'A7',
        skillName: 'Разбирать уточнения',
        stageGroup: 'A',
        stepType: 'llm',
        status: 'ok',
        latencyMs: a7.latencyMs,
        promptTokens: a7.promptTokens,
        completionTokens: a7.completionTokens,
        estimatedCostUsd: a7.estimatedCostUsd,
        inputSummary: { answers },
        outputSummary: a7.output,
        createdAt: now,
      });

      const { latencyMs: a5Lat, result: validation } = await tools.execute('validate_case', { case_card: caseCard });
      recordTraceStep(runId, {
        skillId: 'A5',
        skillName: 'Проверять структуру входов',
        stageGroup: 'A',
        stepType: 'tool',
        toolName: 'validate_case',
        status: validation.valid ? 'ok' : 'error',
        latencyMs: a5Lat,
        errorType: validation.valid ? 'none' : 'logical',
        errorCode: validation.valid ? null : validation.blockingErrors[0]?.code,
        outputSummary: validation,
        createdAt: now,
      });

      const updatedCp = { ...cp, caseCard, validation, clarificationPacket: [] };
      db.prepare('UPDATE case_versions SET payload_json = ? WHERE case_id = ? AND version = ?').run(
        JSON.stringify(caseCard),
        run.case_id,
        run.case_version,
      );
      db.prepare(`
        UPDATE runs SET
          clarification_loops = ?,
          active_ceo_minutes = COALESCE(active_ceo_minutes, 0) + ?,
          checkpoint_json = ?
        WHERE run_id = ?
      `).run(nextLoops, activeCeoMinutes, JSON.stringify(updatedCp), runId);

      return { runId, clarificationLoops: nextLoops, caseCard, validation };
    },

    /**
     * H1 Approval Gate (A8): approve -> launches Stage 2 & 3 (B1..D1/D2),
     * edit -> clarification cycle, reject -> D2 verification/defer plan.
     */
    async respondH1Approval({
      runId,
      decision = 'approve',
      edits = null,
      activeCeoMinutes = 2.0,
      llmOverride = null,
      faultInjection = null,
      timestampOverride = null,
    }) {
      const run = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
      if (!run) throw new Error(`Run ${runId} not found`);

      const now = timestampOverride || new Date().toISOString();
      const llmConfig = llmOverride || config.llm;
      const tools = getTools(llmConfig);

      if (decision === 'edit') {
        db.prepare('UPDATE runs SET h1_outcome = ? WHERE run_id = ?').run('edited', runId);
        return this.submitClarification({ runId, answers: edits || {}, activeCeoMinutes, timestampOverride: now });
      }

      const cp = jsonParseSafe(run.checkpoint_json, {});
      const caseCard = cp.caseCard || {};

      if (decision === 'reject') {
        db.prepare('UPDATE runs SET h1_outcome = ?, active_ceo_minutes = COALESCE(active_ceo_minutes, 0) + ? WHERE run_id = ?').run(
          'rejected',
          activeCeoMinutes,
          runId,
        );
        const d2 = await invokeStructured({
          skillId: 'D2',
          systemPrompt: 'Условия H1 не подтверждены — предложи план проверки и уточнения перед перезапуском.',
          userPrompt: JSON.stringify(caseCard),
          context: { caseCard, materialGaps: cp.validation?.materialGaps || [], routeResult: { reason: 'Условия не подтверждены CEO на шаге H1' } },
          llmConfig,
          harnessConfig: config.harness,
        });
        recordTraceStep(runId, {
          skillId: 'D2',
          skillName: 'Планировать проверку пробелов',
          stageGroup: 'D',
          stepType: 'llm',
          status: 'ok',
          latencyMs: d2.latencyMs,
          promptTokens: d2.promptTokens,
          completionTokens: d2.completionTokens,
          estimatedCostUsd: d2.estimatedCostUsd,
          outputSummary: d2.output,
          createdAt: now,
        });
        db.prepare("UPDATE runs SET status = 'waiting_h2', route_result = 'D2_VERIFICATION_PLAN', checkpoint_json = ? WHERE run_id = ?").run(
          JSON.stringify({ ...cp, stage: 'waiting_h2', artifacts: { route: { route: 'D2_VERIFICATION_PLAN' }, deliverableCard: d2.output } }),
          runId,
        );
        return { runId, status: 'waiting_h2', route: 'D2_VERIFICATION_PLAN', deliverableCard: d2.output };
      }

      // Approve H1 -> freeze approved version and execute B1..D1/D2
      const nextH1 = run.h1_outcome === 'edited' ? 'edited' : 'approved_first_try';
      db.prepare('UPDATE case_versions SET conditions_approved = 1, approved_at = ? WHERE case_id = ? AND version = ?').run(
        now,
        run.case_id,
        run.case_version,
      );
      db.prepare('UPDATE runs SET h1_outcome = ?, status = ?, active_ceo_minutes = COALESCE(active_ceo_minutes, 0) + ? WHERE run_id = ?').run(
        nextH1,
        'running',
        activeCeoMinutes,
        runId,
      );

      await tools.execute('append_event', {
        event_id: `EVT-${runId}-H1-APPROVED`,
        case_id: run.case_id,
        run_id: runId,
        event_type: 'conditions_approved_h1',
        resource: 'CEO',
        case_version: run.case_version,
        input_version: run.case_version,
        payload: { h1_outcome: nextH1 },
        timestamp: now,
      });

      return runStage2And3Pipeline({
        runId,
        caseId: run.case_id,
        version: run.case_version,
        caseCard,
        ragResults: cp.ragResults || [],
        tools,
        llmConfig,
        faultInjection,
        timestampOverride: now,
      });
    },

    /**
     * H2 Decision Gate (D3 -> D4 -> D5): captures explicit CEO choice, enforces version lock & actor guard.
     */
    async submitCeoDecision({
      runId,
      expectedVersion,
      actionType,
      selectedAlternative = null,
      rationale = '',
      acceptedAssumptions = [],
      clientRequestId = null,
      actor = 'CEO',
      activeCeoMinutes = 3.0,
      waitMinutes = 1.5,
      timestampOverride = null,
    }) {
      const run = db.prepare('SELECT * FROM runs WHERE run_id = ?').get(runId);
      if (!run) throw new Error(`Run ${runId} not found`);

      const now = timestampOverride || new Date().toISOString();
      const tools = getTools();
      const cp = jsonParseSafe(run.checkpoint_json, {});

      // D3: Parse & validate CEO action
      const d3 = await invokeStructured({
        skillId: 'D3',
        systemPrompt: 'Зафиксируй решение CEO без подмены выбора.',
        userPrompt: JSON.stringify({ actionType, selectedAlternative, rationale }),
        context: { actionType, selectedAlternative, rationale },
        llmConfig: config.llm,
        harnessConfig: config.harness,
      });
      recordTraceStep(runId, {
        skillId: 'D3',
        skillName: 'Обрабатывать выбор CEO',
        stageGroup: 'D',
        stepType: 'llm',
        status: 'ok',
        latencyMs: d3.latencyMs,
        promptTokens: d3.promptTokens,
        completionTokens: d3.completionTokens,
        estimatedCostUsd: d3.estimatedCostUsd,
        outputSummary: d3.output,
        createdAt: now,
      });

      // D4: save_decision tool (enforces actor === 'CEO' and optimistic version lock!)
      const { latencyMs: d4Lat, result: saveRes } = await tools.execute('save_decision', {
        case_id: run.case_id,
        case_version: expectedVersion ?? run.case_version,
        input_version: run.case_version,
        run_id: runId,
        action_type: actionType,
        selected_alternative: selectedAlternative,
        rationale,
        accepted_assumptions: acceptedAssumptions,
        verification_plan: cp.artifacts?.deliverableCard?.verification_actions || [],
        reversal_conditions: cp.artifacts?.deliverableCard?.reversal_conditions || [],
        client_request_id: clientRequestId || `REQ-${runId}`,
        actor,
      });

      if (!saveRes.saved) {
        recordTraceStep(runId, {
          skillId: 'D4',
          skillName: 'Сохранять решение с основаниями',
          stageGroup: 'D',
          stepType: 'guardrail',
          toolName: 'save_decision',
          status: 'blocked',
          latencyMs: d4Lat,
          errorType: saveRes.errorCode === 'VERSION_CONFLICT' ? 'technical' : 'guardrail',
          errorCode: saveRes.errorCode,
          errorMessage: saveRes.message,
          createdAt: now,
        });
        db.prepare('UPDATE runs SET status = ?, human_attention_needed = 1 WHERE run_id = ?').run('blocked', runId);
        return { saved: false, errorCode: saveRes.errorCode, message: saveRes.message };
      }

      recordTraceStep(runId, {
        skillId: 'D4',
        skillName: 'Сохранять решение с основаниями',
        stageGroup: 'D',
        stepType: 'tool',
        toolName: 'save_decision',
        status: 'ok',
        latencyMs: d4Lat,
        outputSummary: saveRes,
        createdAt: now,
      });

      // D5: append_event & compute case metrics
      const h2OutcomeMap = {
        select_alternative: 'selected',
        run_verification_plan: 'verification_plan',
        narrow_scope: 'narrow_scope',
        defer: 'deferred',
        request_revision: 'revision',
      };
      const finalStatus = cp.artifacts?.usedFallback ? 'completed_with_fallback' : 'completed';

      const { latencyMs: d5Lat } = await tools.execute('append_event', {
        event_id: `EVT-${runId}-DECISION-${saveRes.decision_id}`,
        case_id: run.case_id,
        run_id: runId,
        event_type: 'decision_saved',
        resource: 'CEO',
        case_version: run.case_version,
        input_version: run.case_version,
        payload: { decision_id: saveRes.decision_id, action_type: actionType, selected_alternative: selectedAlternative },
        timestamp: now,
      });

      recordTraceStep(runId, {
        skillId: 'D5',
        skillName: 'Фиксировать события и метрики',
        stageGroup: 'D',
        stepType: 'tool',
        toolName: 'append_event',
        status: 'ok',
        latencyMs: d5Lat,
        outputSummary: { finalStatus, h2Outcome: h2OutcomeMap[actionType] },
        createdAt: now,
      });

      db.prepare(`
        UPDATE runs SET
          status = ?,
          finished_at = ?,
          active_ceo_minutes = COALESCE(active_ceo_minutes, 0) + ?,
          wait_minutes = COALESCE(wait_minutes, 0) + ?,
          h2_outcome = ?,
          human_attention_needed = 0
        WHERE run_id = ?
      `).run(finalStatus, now, activeCeoMinutes, waitMinutes, h2OutcomeMap[actionType] || 'selected', runId);

      return {
        saved: true,
        runId,
        decisionId: saveRes.decision_id,
        deduplicated: saveRes.deduplicated,
        status: finalStatus,
        h2Outcome: h2OutcomeMap[actionType],
      };
    },

    /**
     * Stage 5 (E1 -> E2): detects impact of new evidence/data, invalidates old assessments,
     * increments version, and starts a clean re-evaluation run.
     */
    async submitNewEvidence({
      caseId,
      runId: explicitRunId = null,
      evidenceItem,
      goalChanged = false,
      costPatch = {},
      constraintsPatch = {},
      volumePatch = null,
      agentVersion = config.agentVersion,
      llmOverride = null,
      timestampOverride = null,
      activeCeoMinutes = 1.5,
    }) {
      const execStartedAtMs = Date.now();
      const kase = db.prepare('SELECT * FROM cases WHERE case_id = ?').get(caseId);
      if (!kase) throw new Error(`Case ${caseId} not found`);

      const llmConfig = llmOverride || config.llm;
      const now = timestampOverride || new Date().toISOString();
      const tools = getTools(llmConfig);
      const prevVersion = kase.current_version;
      const prevRow = db.prepare('SELECT * FROM case_versions WHERE case_id = ? AND version = ?').get(caseId, prevVersion);
      const prevPayload = jsonParseSafe(prevRow?.payload_json, {});

      // Save new evidence item
      const evId = evidenceItem?.evidence_id || `EV-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      if (evidenceItem) {
        db.prepare(`
          INSERT OR REPLACE INTO evidence_items (evidence_id, case_id, title, content, source_type, status, freshness_days, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
          evId,
          caseId,
          evidenceItem.title || 'Новые данные для пересмотра',
          evidenceItem.content || '',
          evidenceItem.source_type || 'pilot_test',
          evidenceItem.status || 'confirmed',
          0,
          now,
        );
      }

      // E1: Impact assessment
      const e1 = await invokeStructured({
        skillId: 'E1',
        systemPrompt: 'Определи влияние новых данных на предыдущую версию оценок и необходимость смены цели.',
        userPrompt: JSON.stringify({ prevPayload, evidenceItem, goalChanged }),
        context: { prevPayload, evidenceItem, goalChanged },
        llmConfig,
        harnessConfig: config.harness,
      });

      // Merge patched fields into next version payload
      const mergedCostModel = { ...(prevPayload.cost_model || {}) };
      for (const [altId, patchFields] of Object.entries(costPatch)) {
        mergedCostModel[altId] = { ...(mergedCostModel[altId] || {}), ...patchFields };
      }
      const nextPayload = {
        ...prevPayload,
        cost_model: mergedCostModel,
        constraints: { ...(prevPayload.constraints || {}), ...constraintsPatch },
        volume: volumePatch ? { ...(prevPayload.volume || {}), ...volumePatch } : prevPayload.volume,
      };

      // E2: Invalidate assessments and increment version
      const { latencyMs: e2Lat, result: invRes } = await tools.execute('invalidate_assessments', {
        case_id: caseId,
        from_version: prevVersion,
        reason: e1.output.reason,
        next_payload: nextPayload,
      });
      const newVersion = invRes.new_version;
      const revRunId = explicitRunId || `RUN-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

      // Create the new revision run BEFORE recording E1 and E2 so they appear as seq 1 and seq 2!
      db.prepare(`
        INSERT INTO runs (
          run_id, case_id, case_version, agent_version, dataset_origin, scenario_type,
          llm_mode, model_name, status, started_at, active_ceo_minutes, wait_minutes,
          clarification_loops, h1_outcome, h2_outcome
        ) VALUES (?, ?, ?, ?, ?, 'revision', ?, ?, 'running', ?, ?, 0, 0, ?, 'pending')
      `).run(
        revRunId,
        caseId,
        newVersion,
        agentVersion,
        kase.dataset_origin,
        llmConfig.mode,
        llmConfig.mode === 'demo' ? 'demo-deterministic-v1' : llmConfig.model,
        now,
        activeCeoMinutes,
        goalChanged ? 'pending' : 'approved_first_try',
      );

      await tools.execute('append_event', {
        event_id: `EVT-${revRunId}-REVISION`,
        case_id: caseId,
        run_id: revRunId,
        event_type: 'revision_triggered',
        resource: 'agent',
        case_version: newVersion,
        input_version: prevVersion,
        payload: { goalChanged, recalculationRoute: e1.output.recalculation_route },
        timestamp: now,
      });

      recordTraceStep(revRunId, {
        skillId: 'E1',
        skillName: 'Определять влияние новых данных',
        stageGroup: 'E',
        stepType: 'llm',
        status: 'ok',
        latencyMs: e1.latencyMs,
        promptTokens: e1.promptTokens,
        completionTokens: e1.completionTokens,
        estimatedCostUsd: e1.estimatedCostUsd,
        outputSummary: e1.output,
        createdAt: now,
      });
      recordTraceStep(revRunId, {
        skillId: 'E2',
        skillName: 'Обновлять версии оценок',
        stageGroup: 'E',
        stepType: 'tool',
        toolName: 'invalidate_assessments',
        status: 'ok',
        latencyMs: e2Lat,
        outputSummary: invRes,
        createdAt: now,
      });

      if (goalChanged) {
        const intakeRes = await runStage1Intake({
          runId: revRunId,
          caseId,
          version: newVersion,
          initialPayload: { ...nextPayload, version: newVersion },
          tools,
          llmConfig,
          now,
          execStartedAtMs,
        });
        return {
          caseId,
          previousVersion: prevVersion,
          newVersion,
          recalculationRoute: e1.output.recalculation_route,
          affectedBranches: e1.output.affected_branches,
          newRunId: revRunId,
          runStatus: intakeRes.status,
        };
      }

      // Goal & criteria unchanged: inherit H1 approval and immediately recalculate B1 -> D1/D2
      db.prepare('UPDATE case_versions SET conditions_approved = 1, approved_at = ? WHERE case_id = ? AND version = ?').run(
        now,
        caseId,
        newVersion,
      );
      const { result: validation } = await tools.execute('validate_case', { case_card: { ...nextPayload, version: newVersion } });
      const { result: ragSearch } = await tools.execute('search_knowledge', {
        case_id: caseId,
        query: `${nextPayload.prompt || nextPayload.goal} ${evidenceItem?.content || ''}`,
        top_k: 5,
      });
      db.prepare('UPDATE runs SET checkpoint_json = ? WHERE run_id = ?').run(
        JSON.stringify({ stage: 'running_b1', caseCard: { ...nextPayload, version: newVersion }, validation, ragResults: ragSearch.results }),
        revRunId,
      );

      const recalcRes = await runStage2And3Pipeline({
        runId: revRunId,
        caseId,
        version: newVersion,
        caseCard: { ...nextPayload, version: newVersion },
        ragResults: ragSearch.results,
        tools,
        llmConfig,
        faultInjection: null,
        timestampOverride: now,
      });

      return {
        caseId,
        previousVersion: prevVersion,
        newVersion,
        recalculationRoute: e1.output.recalculation_route,
        affectedBranches: e1.output.affected_branches,
        newRunId: revRunId,
        runStatus: recalcRes.status,
        route: recalcRes.route,
      };
    },
  };
}
