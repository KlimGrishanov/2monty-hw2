# HW2 — ИИ-агент Decision Intelligence для 2monty

Реализация целевого процесса из `hw1/` в виде автономного рабочего веб-сервиса, RAG-контура, 9 детерминированных инструментов, Agent Harness и импортируемых воркфлоу для n8n.

Полный отчёт с архитектурой, сценариями и результатами проверок доступен в [PDF](exports/HW2-2monty.pdf).

## Быстрый старт

Требуется только **Node.js 24+** (используется встроенный модуль `node:sqlite`, внешние runtime-зависимости отсутствуют).

```sh
git clone https://github.com/KlimGrishanov/2monty-hw2.git
cd 2monty-hw2
# 1. Инициализировать БД реальным кейсом 2monty и 31 прогоном (v1.0 + v1.1)
npm run seed

# 2. Запустить веб-интерфейс агента и REST-шлюз инструментов
npm start
# Откроется на http://127.0.0.1:3020
```

## Режимы работы с LLM

| Режим | Как включить | Поведение |
| --- | --- | --- |
| `demo` (по умолчанию) | `DI_LLM_MODE=demo` или пустой API-ключ | Встроенный контекстный детерминированный движок; работает без сети и расходов |
| `openai` | `DI_LLM_MODE=openai` + `DI_LLM_API_KEY` (в `.env` или через UI «Настройки LLM») | Любой OpenAI-совместимый API (`OpenAI`, `OpenRouter`, `Ollama /v1`) с таймаутом, retry/backoff при `429/5xx` и автоматическим откатом (fallback) в `demo` при сбое |

## Автотесты и сборка отчёта

```sh
# 17 тестовых сценариев в 5 наборах (включая 12 регрессионных кейсов с проверкой execution trace)
npm test

# Сборка MD/HTML/PDF отчёта и снятие живых скриншотов UI
node tools/build_report.mjs --deps /tmp/bp-report-deps
swift -module-cache-path /tmp/swift-cache tools/append_diagrams.swift exports
```

## Структура комплекта

| Путь | Назначение |
| --- | --- |
| [src/agent.mjs](src/agent.mjs) | Оркестратор всех 27 навыков (`A1–E2`), 3 параллельные ветки, H1/H2 и Harness |
| [src/calculator.mjs](src/calculator.mjs) | Детерминированные контракты `A5`, `C1–C4`, `C6` (`unknown !== 0`) |
| [src/rag.mjs](src/rag.mjs) | Изолированный по `case_id` BM25 + гибридный поиск по основаниям |
| [src/guardrails.mjs](src/guardrails.mjs) | Детектор prompt injection, проверка чисел `C5`, запрет решения без CEO, маскирование секретов |
| [src/tools.mjs](src/tools.mjs) | Реализация 9 контрактов инструментов из HW1 + `search_knowledge` и `invalidate_assessments` |
| [src/llm-client.mjs](src/llm-client.mjs) | OpenAI-совместимый клиент с retry/backoff + demo/fallback движок |
| [src/server.mjs](src/server.mjs) | HTTP-сервер веб-интерфейса и REST-шлюз `/api/tools/*` |
| [public/](public/index.html) | Веб-интерфейс CEO (степпер TO-BE, матрица, trace, RAG, Chaos Lab, фидбек) |
| [n8n/](n8n/README.md) | Экспортируемые JSON-воркфлоу для n8n (`01-di-orchestrator`, `02-di-revision`) |
| [tests/](tests/regression-eval.test.mjs) | Модульные, интеграционные и 12 регрессионных автотестов |
| [01-agent-passport.md](01-agent-passport.md) | Формальный паспорт агента (роль, полномочия, инструменты, H0–H3) |
| [02-architecture-and-pipeline.md](02-architecture-and-pipeline.md) | Архитектура пайплайна и таблица 27 навыков |
| [03-ux-and-scenarios.md](03-ux-and-scenarios.md) | Цикл взаимодействия с пользователем, H1/H2 и обработка ошибок |
| [04-testing-and-reliability.md](04-testing-and-reliability.md) | Результаты автотестов, регрессии и механизмы надёжности |
| [05-criteria-and-sources.md](05-criteria-and-sources.md) | Покрытие критериев 2 ДЗ и связь с HW1 |
| [exports/HW2-2monty.pdf](exports/HW2-2monty.pdf) | Полный PDF-отчёт с живыми скриншотами UI и векторной схемой |
