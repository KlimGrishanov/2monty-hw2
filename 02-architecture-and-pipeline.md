# Архитектура и соответствие процессу TO-BE

Агент реализует 100% логики целевого процесса из HW1 без упрощения: интеллектуальная работа (смысл, выделение альтернатив, оценка пути пользователя и критика) отделена от детерминированных проверок схемы, расчётов, порогов и контроля версий.

## Слойность системы

1. **Слой взаимодействия (UI + n8n):** веб-приложение `hw2/public/` (`:3020`) и два импортируемых n8n-воркфлоу (`hw2/n8n/01-di-orchestrator-workflow.json`, `02-di-revision-webhook.json`), вызывающие единый REST-шлюз инструментов `/api/tools/*`.
2. **Слой LLM и Fallback (`src/llm-client.mjs`):** поддерживает любой OpenAI-совместимый API (`gpt-4o-mini`, OpenRouter, локальный endpoint) с таймаутами, повторными попытками (`exponential backoff`) и контролируемым откатом к встроенному контекстному движку `demo` при недоступности внешнего провайдера.
3. **Слой знаний (RAG, `src/rag.mjs`):** чанкинг по ~450 символов с перекрытием 80, индексация и поиск BM25 (+ гибридный векторный реранкинг при наличии `DI_LLM_EMBED_MODEL`), строгая изоляция по `case_id` и защита от инъекций в документах.
4. **Детерминированный контур и Guardrails (`src/calculator.mjs`, `src/guardrails.mjs`):** проверка валют и единиц, раздельный учёт денег компании / часов CEO / усилий пользователя, проверка `unknown !== 0`, расчёт порогов `C4`, перехват выдуманных чисел в `C5` (`verifyNumericGrounding`) и запрет сохранения решения без `actor === 'CEO'`.
5. **Память, версии и наблюдаемость (`src/db.mjs`, `src/tools.mjs`):** SQLite в режиме WAL (`cases`, `case_versions`, `evidence_items`, `runs`, `trace_steps`, `decisions`, `events`, `feedback`) с оптимистичной блокировкой и идемпотентными событиями.

## Матрица реализации всех 27 навыков HW1

| Навык HW1 | Тип | Модуль и реализация в коде (`hw2/src/`) | Узел в экспорте n8n |
| --- | --- | --- | --- |
| `A1` Получать контекст кейса | Автоматизация / RAG | `tools.mjs:read_case` + `rag.mjs:searchEvidenceRag` | `A1: RAG Search Knowledge` |
| `A2` Выделять задачу решения | Когнитивный (LLM) | `llm-client.mjs:runDeterministicSkillEngine('A2')` / OpenAI | `A2-A4: Intake & Normalizer Agent` |
| `A3` Нормализовать альтернативы | Когнитивный (LLM) | `llm-client.mjs` (`A3`) — отмечает неполный объём `Edit Library` | `A2-A4: Intake & Normalizer Agent` |
| `A4` Извлекать критерии и ограничения | Когнитивный (LLM) | `llm-client.mjs` (`A4`) — сохраняет статусы данных | `A2-A4: Intake & Normalizer Agent` |
| `A5` Проверять структуру входов | Детерминированный | `calculator.mjs:validateCase` (`CURRENCY_MISMATCH`, `UNIT_MISMATCH`, `UNKNOWN_COERCED_ZERO`) | `A5: validate_case` + `IF` |
| `A6` Формировать существенные уточнения | Когнитивный (LLM) | `llm-client.mjs` (`A6`) — один пакет вопросов | Пакет уточнений в UI / Agent |
| `A7` Разбирать уточнения | Когнитивный (LLM) | `agent.mjs:submitClarification` + `A7` | Цикл уточнений в Intake |
| `A8` Получать подтверждение условий | Human Gate `H1` | `agent.mjs:respondH1Approval` + `request_conditions_approval` | `A8: Wait for CEO H1 Approval` |
| `B1` Собирать контекст оценки | Оркестрация | `agent.mjs:runStage2And3Pipeline` (`Promise.all` 3 веток по одной `case_version`) | Fan-Out из `A8` на 3 ветки |
| `B2` Структурировать затраты | Когнитивный (LLM) | Ветка 1: `B2` перед расчётом `C1–C2` | `Branch 1: Economics Tool` |
| `B3` Оценивать реализуемость | Когнитивный (LLM) | Ветка 2: `B3` с retry/backoff и контролируемым fallback | `Branch 2: Feasibility Agent` |
| `B4` Оценивать путь пользователя | Когнитивный (LLM) | Ветка 3: `B4` — готовность видео vs ручная сборка | `Branch 3: User Journey Agent` |
| `B5` Консолидировать оценки | Когнитивный (LLM) | `B5` после завершения всех 3 веток | `B5: Merge 3 Branches` |
| `B6` Находить противоречия | Когнитивный (LLM) | `B6` — проверка сопоставимости и гипотезы о токенах | `B6: Critic Agent` |
| `C1` Валидировать расчётные параметры | Детерминированный | `calculator.mjs:validateCostInputs` (`unknown !== 0`) | Внутри `compare_scenarios` |
| `C2` Вычислять затраты и трудоёмкость | Детерминированный | `calculator.mjs:compareScenarios` | `POST /api/tools/compare_scenarios` |
| `C3` Проверять допустимость | Детерминированный | `calculator.mjs:checkConstraints` (`pass`/`fail`/`unverified`) | `POST /api/tools/check_constraints` |
| `C4` Пересчитывать сценарии и пороги | Детерминированный | `calculator.mjs:findThresholds` | `POST /api/tools/find_thresholds` |
| `C5` Объяснять цену выбора | Когнитивный + Guardrail | `C5` + `guardrails.mjs:verifyNumericGrounding` | Вывод после `C4` |
| `C6` Выбирать маршрут результата | Детерминированный | `calculator.mjs:routeCase` (`D1` vs `D2`) | `C6: route_case` |
| `D1` Готовить карточку сравнения | Когнитивный (LLM) | `D1` — альтернативы, цена выбора, условия пересмотра | Карточка в UI / ответ агента |
| `D2` Планировать проверку пробелов | Когнитивный (LLM) | `D2` — минимальные действия проверки при `unknown` | Маршрут проверки D2 |
| `D3` Обрабатывать выбор CEO | Когнитивный + Guardrail | `agent.mjs:submitCeoDecision` + `validateCeoActionGuard` | `H2` форма выбора CEO |
| `D4` Сохранять решение с основаниями | Детерминированный | `tools.mjs:save_decision` (оптимистичная блокировка версии) | `POST /api/tools/save_decision` |
| `D5` Фиксировать события и метрики | Детерминированный | `tools.mjs:append_event` (идемпотентность `INSERT OR IGNORE`) | `D5: append_event` |
| `E1` Определять влияние новых данных | Когнитивный (LLM) | `agent.mjs:submitNewEvidence` (`E1`) | `02-di-revision-webhook.json` (`E1`) |
| `E2` Обновлять версии оценок | Детерминированный | `tools.mjs:invalidate_assessments` (`vN → vN+1`) | `E2: invalidate_assessments` |
