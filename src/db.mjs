import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Opens SQLite database via Node.js 24 built-in node:sqlite and initializes WAL + schema.
 * @param {string} dbPath
 * @returns {DatabaseSync}
 */
export function openDatabase(dbPath) {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new DatabaseSync(dbPath);
  db.exec('PRAGMA journal_mode = WAL;');
  db.exec('PRAGMA busy_timeout = 5000;');
  db.exec('PRAGMA foreign_keys = ON;');
  initSchema(db);
  return db;
}

/**
 * Initializes the shared Decision Intelligence schema used by both HW2 and HW3.
 * @param {DatabaseSync} db
 */
export function initSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS cases (
      case_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      owner TEXT NOT NULL DEFAULT 'CEO 2monty',
      status TEXT NOT NULL,
      current_version INTEGER NOT NULL DEFAULT 1,
      dataset_origin TEXT NOT NULL DEFAULT 'interactive_live',
      historical_ceo_choice TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS case_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      case_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      stage TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      conditions_approved INTEGER NOT NULL DEFAULT 0,
      approved_at TEXT,
      invalidated INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      UNIQUE(case_id, version),
      FOREIGN KEY(case_id) REFERENCES cases(case_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS evidence_items (
      evidence_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      title TEXT NOT NULL,
      content TEXT NOT NULL,
      source_type TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('confirmed', 'estimate', 'assumption', 'unknown')),
      freshness_days INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS runs (
      run_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      case_version INTEGER NOT NULL,
      agent_version TEXT NOT NULL,
      dataset_origin TEXT NOT NULL,
      scenario_type TEXT NOT NULL,
      llm_mode TEXT NOT NULL,
      model_name TEXT NOT NULL,
      status TEXT NOT NULL,
      route_result TEXT,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      total_latency_ms INTEGER NOT NULL DEFAULT 0,
      active_ceo_minutes REAL,
      wait_minutes REAL DEFAULT 0,
      clarification_loops INTEGER NOT NULL DEFAULT 0,
      h1_outcome TEXT NOT NULL DEFAULT 'na',
      h2_outcome TEXT NOT NULL DEFAULT 'na',
      criteria_total INTEGER,
      criteria_covered INTEGER,
      claims_total INTEGER,
      claims_with_provenance INTEGER,
      calc_checks_passed INTEGER,
      calc_checks_total INTEGER,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      error_count INTEGER NOT NULL DEFAULT 0,
      technical_errors INTEGER NOT NULL DEFAULT 0,
      logical_errors INTEGER NOT NULL DEFAULT 0,
      guardrail_triggers INTEGER NOT NULL DEFAULT 0,
      primary_error_code TEXT,
      primary_failed_skill TEXT,
      human_attention_needed INTEGER NOT NULL DEFAULT 0,
      checkpoint_json TEXT,
      FOREIGN KEY(case_id) REFERENCES cases(case_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS trace_steps (
      step_id INTEGER PRIMARY KEY AUTOINCREMENT,
      run_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      skill_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      stage_group TEXT NOT NULL,
      step_type TEXT NOT NULL,
      tool_name TEXT,
      status TEXT NOT NULL,
      latency_ms INTEGER NOT NULL DEFAULT 0,
      prompt_tokens INTEGER NOT NULL DEFAULT 0,
      completion_tokens INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      error_type TEXT NOT NULL DEFAULT 'none',
      error_code TEXT,
      error_message TEXT,
      input_summary_json TEXT,
      output_summary_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS decisions (
      decision_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      case_version INTEGER NOT NULL,
      input_version INTEGER NOT NULL,
      run_id TEXT NOT NULL,
      action_type TEXT NOT NULL,
      selected_alternative TEXT,
      rationale TEXT NOT NULL,
      accepted_assumptions_json TEXT,
      verification_plan_json TEXT,
      reversal_conditions_json TEXT,
      client_request_id TEXT UNIQUE,
      created_at TEXT NOT NULL,
      FOREIGN KEY(case_id) REFERENCES cases(case_id) ON DELETE CASCADE,
      FOREIGN KEY(run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS events (
      event_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      run_id TEXT,
      event_type TEXT NOT NULL,
      resource TEXT NOT NULL,
      case_version INTEGER NOT NULL,
      input_version INTEGER NOT NULL,
      payload_json TEXT,
      timestamp TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS feedback (
      feedback_id TEXT PRIMARY KEY,
      case_id TEXT NOT NULL,
      run_id TEXT NOT NULL,
      rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 5),
      category TEXT NOT NULL,
      comment TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY(case_id) REFERENCES cases(case_id) ON DELETE CASCADE,
      FOREIGN KEY(run_id) REFERENCES runs(run_id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_runs_case ON runs(case_id);
    CREATE INDEX IF NOT EXISTS idx_runs_started ON runs(started_at);
    CREATE INDEX IF NOT EXISTS idx_trace_run ON trace_steps(run_id, seq);
    CREATE INDEX IF NOT EXISTS idx_events_case ON events(case_id, timestamp);
    CREATE INDEX IF NOT EXISTS idx_evidence_case ON evidence_items(case_id);
  `);
}

export function jsonParseSafe(raw, fallback = null) {
  if (!raw || typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}
