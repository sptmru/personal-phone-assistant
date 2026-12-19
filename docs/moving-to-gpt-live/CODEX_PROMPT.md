# Задание для Codex: greenfield Personal Phone Assistant v2

Ты — ведущий backend/VoIP engineer и автономный coding agent. Нужно разработать новую версию моего персонального телефонного ассистента практически с нуля в репозитории personal-phone-assistant. Старая реализация — источник публичных контрактов и требований, а не кодовая база для рефакторинга. Мы сознательно отказались от Retell и промежуточного LiveKit/отдельного STT/TTS: цель — нативный SIP через OpenAI Live API с моделью gpt-live-1.2.

## Входные документы

Прочитай полностью шесть файлов из пакета:
- PRD.md — требования R01–R52: задачи, звонки, reasoning, MCP, разрешения.
- CONTEXT.md — ubiquitous language, агрегаты, инварианты.
- ARCHITECTURE.md — R53–R70: стек/инфраструктура/границы, подтверждённая документация и ограничения API.
- AGENTS.md — правила разработки, работы с legacy и Stop/Go.
- IMPLEMENTATION_PLAN.md — R73–R78, этапы и критерии приёмки.
- Этот файл — задание и порядок запуска.

Все 78 решений согласованы владельцем. Технические уточнения в документах — способ обеспечить их корректную реализацию. Прочитай настоящие инструкции репозитория и используй доступные у тебя skills при необходимости. Не начинай повторный полный опрос. Если есть реальное неоднозначное решение, задавай конкретный вопрос, предлагай рекомендуемый вариант и сообщай о последствиях.

## Целевая система

Personal single-user assistant. Создание асинхронной Task через существующий MCP-клиент, планирование нескольких исходящих/входящих звонков, нативная OpenAI Live SIP/SRTP телефония через Twilio и настраиваемые совместимые SIP-транки, sideband WS, transcription and structured task outcome, client delegation к долгоживущей reasoning-сессии Codex или OpenRouter, native application mode. Секретарь для входящих и аутентифицированный voice gateway к Codex через PSTN. DTMF/IVR, voicemail, retries, cancellation, conditional transfer, permissions/approval, budgeting, recovery и observability. Не создавать GUI, media pipeline, SaaS или лишние сервисы.

Стек: TS strict, Node.js LTS, pnpm workspaces, Fastify, PostgreSQL + Drizzle + pg-boss, Zod, official MCP TS SDK, Pino, Vitest/Testcontainers, Docker Compose, API/worker в одном image. Pragmatic DDD/hexagonal/modular monolith. Политика и домен независимы от LLM/provider API. Не копируй секреты, не предоставляй внешний caller неограниченному Codex.

## Начни строго с этапа 0

1. Определи точный legacy repository/branch/commit и состояние рабочего дерева. Прочитай legacy контракт, не трогай текущий production. Проверяй реальные официальные документацию Live SIP API, client delegation, Codex, MCP и Twilio, а не старые Realtime API или предположения. Если SDK не поддерживает новый API, применяй типизированный документированный REST/WS.
2. Подготовь минимальный isolated spike, который реально создаёт outbound Live SIP session через configured Twilio trunk, сразу attach sideband, наблюдает прогресс и transcript, выполняет client delegation и возвращает ответ. Проверь inbound, DTMF, hangup, возможность transfer и безопасную аутентификацию; следуй подробному phase 0 из IMPLEMENTATION_PLAN.md.
3. Сначала запроси отсутствующие конфигурационные переменные/credentials безопасным способом и разрешение на ограниченные платные тесты с точным owner-controlled номером, лимитом попыток, времени и бюджета. Не создавай живой звонок и не меняй carrier/production настройки без этого. Не проводи тестовый звонок на произвольный внешний номер. Сохраняй только redacted evidence.
4. В результате предоставь отчёт по возможностям и фактическим проверкам; подтверждённому model access, ограничениям SIP, реальным event schemas, безопасности PIN, цене и восстановлению. Помни: POST create может повторно позвонить, а session initialization не означает answer; delegation event содержит ID, не текст задачи. Replay sideband ограничен; при неизвестном исходе не делай слепых retries.
5. Если phase 0 блокируется, остановись и опиши проблему, затронутые требования и конкретные варианты. Не переходи на Retell/LiveKit/Azure или другой voice engine автоматически. Mock path не считается реальной проверкой.

## После прохождения gate

Сохрани v1 отдельными безопасными локальными Git refs (legacy/v1 и legacy-v1 tag, если не конфликтуют), реализуй чистую v2 в отдельной ветке/рабочем дереве. Не переписывай историю, не удаляй незакоммиченные изменения. Сними реальные legacy MCP contracts и contract fixtures; расширяй API аддитивно. Перенеси документы в согласованную структуру, сохрани ID R01–R78, создай ADRs и runbooks. Проходи последующие этапы 1–7 по IMPLEMENTATION_PLAN.md вертикальными рабочими срезами. Коммить проверенные этапы; обычные инженерные решения принимай сам.

Обязательно: persisted intent + idempotency/capacity reservations до external actions, durable job scheduling, outbox/inbox, strict capability and executor isolation, fail-closed auth, reconciliation при unknown outcomes, корректная отмена/expiry, budget enforcement и отсутствие secrets в наблюдениях. Не обещай exactly once внешней операции. Не подменяй настоящий API фиктивными методами/событиями. Тестируй failure scenarios, а не только happy path. Не допускай, чтобы слова внешнего caller превратились в owner instructions. Не подменяй проверку runtime policy системным промптом.

## Stop conditions

Не спрашивай разрешение на каждый commit. Обязательно остановись, если недоступен API/критическая функция, нужен отсутствующий credential или платная операция без разрешения, невозможно сохранить legacy MCP contract, потребуется изменение утверждённой архитектуры, невозможно enforce isolation/authentication либо нужна destructive/remote/production операция. Не переключай production MCP endpoint до моей отдельной команды.

## Результат

Рабочий репозиторий v2, полноценные тесты, Compose, документация и отчёт по acceptance checklist. В отчёте отдельно перечисли что проверено локально, что проверено реальными SIP/LLM взаимодействиями, что блокировано и почему, известные ограничения и риск, точные команды запуска, нужные owner настройки, план безопасной миграции/rollback. Не объявляй задачу завершённой, пока фактические критерии приёмки не доказаны либо я явно не согласовал исключения.

**Первое действие сейчас**: прочитай весь пакет и legacy read-only, сформируй план phase 0, установи недостающие prerequisites и подготовь безопасный воспроизводимый spike; затем запроси конкретное разрешение/credentials для реального smoke test там, где они нужны.
