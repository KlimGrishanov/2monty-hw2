import crypto from 'node:crypto';
import { jsonParseSafe } from './db.mjs';
import {
  validateCase,
  validateCostInputs,
  compareScenarios,
  checkConstraints,
  findThresholds,
  routeCase,
} from './calculator.mjs';
import { searchEvidenceRag } from './rag.mjs';
import { validateCeoActionGuard, redactSecrets } from './guardrails.mjs';

/**
 * Executes and traces the 9 formal tool contracts defined in HW1 + RAG and E2 helpers.
 * Every invocation runs deterministically on the runtime side (Least Privilege).
 */
export function createToolRegistry(db, llmConfig) {
  const handlers = {
    read_case: async ({ case_id, case_version }) => {
      const kase = db.prepare('SELECT * FROM cases WHERE case_id = ?').get(case_id);
      if (!kase) return { found: false, error: `Case ${case_id} not found` };
      const targetVersion = case_version || kase.current_version;
      const ver = db.prepare('SELECT * FROM case_versions WHERE case_id = ? AND version = ?').get(case_id, targetVersion);
      return {
        found: true,
        case: kase,
        version: targetVersion,
        payload: ver ? jsonParseSafe(ver.payload_json, {}) : {},
        conditions_approved: ver ? Boolean(ver.conditions_approved) : false,
        invalidated: ver ? Boolean(ver.invalidated) : false,
      };
    },

    read_evidence: async ({ case_id, evidence_ids }) => {
      let rows;
      if (Array.isArray(evidence_ids) && evidence_ids.length > 0) {
        const placeholders = evidence_ids.map(() => '?').join(',');
        rows = db.prepare(`SELECT * FROM evidence_items WHERE (case_id = ? OR case_id = 'GLOBAL') AND evidence_id IN (${placeholders})`).all(case_id, ...evidence_ids);
      } else {
        rows = db.prepare("SELECT * FROM evidence_items WHERE case_id = ? OR case_id = 'GLOBAL' ORDER BY created_at DESC").all(case_id);
      }
      return { count: rows.length, items: rows };
    },

    search_knowledge: async ({ case_id, query, top_k = 5 }) => {
      return searchEvidenceRag(db, {
        caseId: case_id,
        query: query || '',
        topK: Number(top_k || 5),
        llmConfig,
      });
    },

    validate_case: async ({ case_card }) => {
      return validateCase(case_card);
    },

    request_conditions_approval: async ({ case_id, version, conditions_summary }) => {
      return {
        gate: 'H1',
        status: 'waiting_for_ceo_approval',
        case_id,
        version,
        conditions_summary,
      };
    },

    compare_scenarios: async ({ case_card, override_monthly_units = null }) => {
      const validated = validateCostInputs(case_card);
      const calc = compareScenarios(validated, override_monthly_units);
      return { validated, calc };
    },

    check_constraints: async ({ calc_result, constraints, qualitative_by_alt }) => {
      return checkConstraints(calc_result, constraints, qualitative_by_alt);
    },

    find_thresholds: async ({ validated_inputs, calc_result, constraints, ranges }) => {
      return findThresholds(validated_inputs, calc_result, constraints, ranges);
    },

    route_case: async ({ constraints_result, validation_summary, contradiction_result }) => {
      return routeCase(constraints_result, validation_summary, contradiction_result);
    },

    save_decision: async ({
      case_id,
      case_version,
      input_version,
      run_id,
      action_type,
      selected_alternative,
      rationale,
      accepted_assumptions,
      verification_plan,
      reversal_conditions,
      client_request_id,
      actor = 'CEO',
    }) => {
      const guard = validateCeoActionGuard({ actionType: action_type, selectedAlternative: selected_alternative, actor });
      if (!guard.allowed) {
        return { saved: false, errorCode: guard.errorCode, message: guard.message };
      }

      // Check version lock against current case version
      const kase = db.prepare('SELECT current_version FROM cases WHERE case_id = ?').get(case_id);
      if (!kase) {
        return { saved: false, errorCode: 'CASE_NOT_FOUND', message: `Кейс ${case_id} не найден` };
      }
      if (Number(case_version) !== Number(kase.current_version)) {
        return {
          saved: false,
          errorCode: 'VERSION_CONFLICT',
          message: `Конфликт версий: передана v${case_version}, но актуальная версия кейса v${kase.current_version}. Требуется пересмотр карточки.`,
        };
      }

      // Idempotency by client_request_id
      if (client_request_id) {
        const existing = db.prepare('SELECT * FROM decisions WHERE client_request_id = ?').get(client_request_id);
        if (existing) {
          return { saved: true, deduplicated: true, decision_id: existing.decision_id };
        }
      }

      const decisionId = `DEC-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
      const now = new Date().toISOString();
      db.prepare(`
        INSERT INTO decisions (
          decision_id, case_id, case_version, input_version, run_id,
          action_type, selected_alternative, rationale,
          accepted_assumptions_json, verification_plan_json, reversal_conditions_json,
          client_request_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        decisionId,
        case_id,
        case_version,
        input_version || case_version,
        run_id,
        action_type,
        selected_alternative || null,
        rationale || '',
        JSON.stringify(accepted_assumptions || []),
        JSON.stringify(verification_plan || []),
        JSON.stringify(reversal_conditions || []),
        client_request_id || null,
        now,
      );
      db.prepare('UPDATE cases SET status = ?, updated_at = ? WHERE case_id = ?').run(
        action_type === 'select_alternative' ? 'decided' : 'verification_planned',
        now,
        case_id,
      );

      return { saved: true, deduplicated: false, decision_id: decisionId };
    },

    append_event: async ({
      event_id,
      case_id,
      run_id = null,
      event_type,
      resource = 'agent',
      case_version = 1,
      input_version = 1,
      payload = {},
      timestamp = null,
    }) => {
      const id = event_id || `EVT-${crypto.randomUUID().slice(0, 12)}`;
      const ts = timestamp || new Date().toISOString();
      const res = db.prepare(`
        INSERT OR IGNORE INTO events (
          event_id, case_id, run_id, event_type, resource, case_version, input_version, payload_json, timestamp
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        id,
        case_id,
        run_id,
        event_type,
        resource,
        case_version,
        input_version,
        JSON.stringify(redactSecrets(payload)),
        ts,
      );
      return {
        event_id: id,
        inserted: res.changes > 0,
        deduplicated: res.changes === 0,
      };
    },

    invalidate_assessments: async ({ case_id, from_version, reason, next_payload }) => {
      const now = new Date().toISOString();
      db.prepare('UPDATE case_versions SET invalidated = 1 WHERE case_id = ? AND version = ?').run(case_id, from_version);
      const nextVersion = from_version + 1;
      db.prepare(`
        INSERT INTO case_versions (case_id, version, stage, payload_json, conditions_approved, approved_at, invalidated, created_at)
        VALUES (?, ?, 'revision', ?, 0, NULL, 0, ?)
      `).run(case_id, nextVersion, JSON.stringify(next_payload), now);
      db.prepare('UPDATE cases SET current_version = ?, status = ?, updated_at = ? WHERE case_id = ?').run(
        nextVersion,
        'in_revision',
        now,
        case_id,
      );
      return { invalidated_version: from_version, new_version: nextVersion, reason };
    },
  };

  return {
    listNames: () => Object.keys(handlers),
    async execute(toolName, args = {}) {
      const fn = handlers[toolName];
      if (!fn) {
        throw new Error(`UNKNOWN_TOOL: Инструмент "${toolName}" не зарегистрирован (Least Privilege)`);
      }
      const started = Date.now();
      const result = await fn(args);
      return {
        toolName,
        latencyMs: Math.max(1, Date.now() - started),
        result,
      };
    },
  };
}
