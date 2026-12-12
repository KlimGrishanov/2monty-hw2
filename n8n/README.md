# Экспортируемые воркфлоу для n8n

Эти два JSON-файла спроектированы в точном формате шаблонов семинаров курса (`tg plus ai structure.json`, `RAG.json`, `multiagents with airtables.json`) и могут быть напрямую импортированы в локальный или облачный n8n (`Workflow -> Import from File`).

## Файлы

1. [01-di-orchestrator-workflow.json](01-di-orchestrator-workflow.json) — основной оркестратор Decision Intelligence:
   - триггер чата (`When chat message received`),
   - вызов RAG-поиска (`POST /api/tools/search_knowledge`),
   - агент извлечения задачи, альтернатив и критериев (`A2–A4`) со структурированным выводом и памятью сессии,
   - проверка схемы и единиц (`POST /api/tools/validate_case`),
   - пауза подтверждения CEO (`Wait for CEO H1 Approval`),
   - разветвление на 3 параллельные ветки (`B2+C1–C2`, `B3`, `B4`), слияние (`Merge`), критик (`B6`), маршрутизация (`C6`) и журнал событий (`D5`).
2. [02-di-revision-webhook.json](02-di-revision-webhook.json) — воркфлоу пересмотра при поступлении новых данных (`E1–E2`):
   - `Webhook: New Evidence` → чтение версии кейса → агент анализа влияния (`E1`) → инвалидация устаревших оценок (`POST /api/tools/invalidate_assessments`) → развилка «сменилась ли цель» (`A3–A8` vs `B1`).

## Как подключить к работающему сервису ДЗ 2

1. Запустите локальный сервис и шлюз инструментов из папки `hw2/`:
   ```sh
   npm start
   ```
   Шлюз инструментов поднимется на `http://127.0.0.1:3020/api/tools/:toolName`.
2. Импортируйте оба `.json` файла в n8n и укажите ваш OpenAI-совместимый credential в узле `OpenAI Chat Model`.
3. Если n8n запущен внутри Docker на той же машине, замените `http://localhost:3020` в узлах `HTTP Request` на `http://host.docker.internal:3020`.
