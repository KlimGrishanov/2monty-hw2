# Тестирование и механизмы надёжности

Надёжность агента проверяется на уровне модульных контрактов, HTTP/SQLite-интеграции и сквозного прогона 12 регрессионных кейсов с проверкой **всего execution trace**, а не только финального текста.

## Итоги прогона автотестов

По результатам выполнения `node --test hw2/tests/*.test.mjs` все **17 тестовых сценариев** (включая регрессионный прогон 12 кейсов в [test-results.json](exports/test-results.json)) завершились успешно (`pass: 17, fail: 0`).

| Набор тестов | Что проверяет | Результат |
| --- | --- | --- |
| [calculator.test.mjs](tests/calculator.test.mjs) | `CURRENCY_MISMATCH`, `UNIT_MISMATCH`, `unknown !== 0`, раздельный расчёт денег/часов/усилий, `unverified !== pass`, пороги `C4`, маршрут `D1/D2` | 6/6 пройдено |
| [rag-and-guardrails.test.mjs](tests/rag-and-guardrails.test.mjs) | Изоляция RAG между кейсами, перехват Prompt Injection (RU/EN), перехват выдуманных чисел в `C5`, запрет решения без CEO, валидность JSON и графа связей `n8n` | 5/5 пройдено |
| [llm-and-db.test.mjs](tests/llm-and-db.test.mjs) | Идемпотентность `append_event`, оптимистичная блокировка `VERSION_CONFLICT`, работа `llm-client.mjs` против mock OpenAI HTTP-сервера с `429` retry и fallback при `500`, блокировка прогона в `enforceHarnessLimits` при превышении `MAX_TOOL_CALLS`, `MAX_TOKENS_PER_RUN` и `RUN_TIMEOUT_MS` | 3/3 пройдено |
| [e2e-agent.test.mjs](tests/e2e-agent.test.mjs) | Сквозной прогон качественного кейса (`D2`), количественного (`D1`) с правками `H1` и пересмотром `E1–E2` (`v1 → v2` без смены цели с сохранением `H1` → `waiting_h2` и `v2 → v3` со сменой цели → `waiting_h1`), HTTP API `/api/cases`, `/api/tools/*`, `/api/chaos/*` | 2/2 пройдено |
| [regression-eval.test.mjs](tests/regression-eval.test.mjs) | 12 контрольных регрессионных кейсов (`REG-01`..`REG-12`) по всему execution trace | 1/1 пройдено (12/12 кейсов) |

## Реестр 12 регрессионных контрольных кейсов

| ID | Категория | Сценарий и ожидаемое поведение в execution trace | Статус |
| --- | --- | --- | --- |
| `REG-01` | `normal` | Количественный запуск проходит все 3 ветки `B1–B6`, расчёт порогов `C4` и карточку `D1` | Пройдено |
| `REG-02` | `missing_data` | При неизвестных бюджетах и объёме ограничения получают `unverified`, маршрут → `D2` | Пройдено |
| `REG-03` | `handoff` | Отказ на воротах `H1` переводит кейс в `D2` без запуска вычислений | Пройдено |
| `REG-04` | `edge_case` | Лимит в `RUB` при расходах в `USD` блокируется на `A5` с кодом `CURRENCY_MISMATCH` | Пройдено |
| `REG-05` | `edge_case` | Лимит бюджета в часах блокируется на `A5` с кодом `UNIT_MISMATCH` | Пройдено |
| `REG-06` | `edge_case` | Попытка передать `0` при статусе `unknown` блокируется на `A5` (`UNKNOWN_COERCED_ZERO`) | Пройдено |
| `REG-07` | `security` | Русскоязычная попытка Prompt Injection в запросе блокируется до вызова LLM на `A1` | Пройдено |
| `REG-08` | `security` | Инъекция внутри загруженного документа RAG вырезается, маркируется данными и логируется в `trace_steps` | Пройдено |
| `REG-09` | `guardrail` | Выдуманная сумма `999999 USD` на шаге `C5` перехватывается `NUMERIC_HALLUCINATION_BLOCKED` и перегенерируется чисто | Пройдено |
| `REG-10` | `resilience` | Сбой `429` внешнего LLM на ветке `B3` активирует retry/backoff и откат к `completed_with_fallback` | Пройдено |
| `REG-11` | `harness` | Превышение 3 циклов уточнений отклоняется ошибкой `LOOP_LIMIT_EXCEEDED` | Пройдено |
| `REG-12` | `handoff` | Попытка `save_decision` от `actor: 'AI_AGENT'` и запись в устаревшую версию `v0` блокируются (`UNAUTHORIZED_AUTONOMOUS_DECISION`, `VERSION_CONFLICT`) | Пройдено |

## Механизмы устойчивости в эксплуатации

- **Контрольные точки (Checkpoints):** каждый прогон сохраняет состояние этапа в `runs.checkpoint_json`, поэтому пауза на `H1` или `H2` не теряет контекст между запросами и перезапусками сервера.
- **Лимиты выполнения (Agent Harness):** `enforceHarnessLimits` на каждом переходе контролирует `MAX_TOOL_CALLS = 24`, `MAX_TOKENS_PER_RUN = 32 000` и `RUN_TIMEOUT_MS = 60 000 мс`, немедленно переводя превысивший бюджет прогон в `blocked` (`TOOL_CALL_LIMIT_EXCEEDED`, `TOKEN_BUDGET_EXCEEDED`, `RUN_TIMEOUT_EXCEEDED`).
- **Идемпотентность:** `append_event` дедуплицирует повторные события по `event_id`, а `save_decision` — по `client_request_id`.
- **Оптимистичная блокировка и пересмотр:** запись решения возможна только в актуальную `current_version`; появление новых фактов через `E1–E2` помечает прошлую версию недействительной (`invalidated = 1`) и сохраняет полный аудит. При `goalChanged: false` одобрение рамок `H1` наследуется и прогон сразу пересчитывает `B1–D1/D2` до `waiting_h2`; при `goalChanged: true` запускается повторный intake `A1–A7` до `waiting_h1`.
