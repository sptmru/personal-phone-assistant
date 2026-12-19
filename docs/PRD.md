# Personal Phone Assistant v2 — Product Requirements

Статус: согласованная проектная спецификация, 19 декабря 2026.
Цель: greenfield персонального телефонного ассистента с нативной OpenAI Live SIP телефонией, управляемого через MCP и REST, способного выполнять задачи автономно и делегировать работу Codex. Это требования к реализации, а не утверждение о готовности к production.

Документы пакета: CONTEXT.md (домен), ARCHITECTURE.md (проектные решения и источники), AGENTS.md (правила разработки), IMPLEMENTATION_PLAN.md (этапы и приёмка), CODEX_PROMPT.md (стартовое задание). ID R01–R78 соответствуют согласованным решениям; технические уточнения в документах не расширяют разрешения пользователя. При конфликте требований или недоступности критичной возможности остановиться и запросить решение, не заменять стек молча.

## Цель, границы и совместимость (R01–R07)

- **R01.** Ведущий voice engine: модель `gpt-live-1.2` через Live API, нативный SIP. Не строить собственный STT/TTS, RTP/media pipeline, не использовать Retell, LiveKit, FreeSWITCH как обязательный компонент. Домен не зависит от OpenAI SDK. Модель задаётся конфигурацией; смена на другую без согласования запрещена.
- **R02.** Конфигурируемые SIP-транки; первый — Twilio Elastic SIP Trunking. Выбор транка для исходящего вызова; входящие маршрутизируются по DID и конфигурации входящего маршрута. Будущие провайдеры, включая армянского, — через совместимый SIP trunk endpoint. Прямой SIP ограничен требованиями Live API (TLS/SDES-SRTP, Digest, E.164, поддерживаемые endpoint/кодеки). Несовместимый транк потребует отдельного согласования внешнего SBC; не обещать поддержку любого оператора без проверки.
- **R03.** Три прикладных режима reasoning: `native` (простые разговоры и ограниченные локальные инструменты без внешнего агента), `codex` (default), `openrouter`. Режим на задачу с наследованием профиля. Native не является именем provider API: в spike определить допустимую конфигурацию Live и обработку делегирования, не оставлять запросы модели без ответа.
- **R04.** Reasoning session на Task, а не Call; сохранять контекст между вызовами.
- **R05.** Сохранить legacy MCP tool names, схемы, семантику, ошибки и способ подключения, включая существующих клиентов. Старый код, внутренние API, БД и конфигурации переносить не требуется. Контракт извлечь из legacy до реализации; согласованные расширения добавлять без нарушения старого.
- **R06.** Node.js/TypeScript; PostgreSQL; Docker Compose; MCP, HTTP REST, webhook endpoints. Владелец настраивает публичный туннель/HTTPS. Без Redis.
- **R07.** Обязательный technical feasibility spike ДО полноценной разработки. Проверка на реальном аккаунте и Twilio с явным разрешением на звонки. При блокере зафиксировать доказательства и остановиться для согласования; не внедрять альтернативный voice stack.

## Пользовательские задачи (R08–R16)

- **R08.** Task, Call, VoiceSession, ReasoningSession, Delegation, TaskResult; Task и Call — отдельные агрегаты. Подробности в CONTEXT.md.
- **R09.** Одна Task может иметь несколько Call, включая разные контакты. Reasoning планирует только в пределах разрешений и бюджета.
- **R10.** Task status: CREATED, QUEUED, RUNNING, WAITING_USER, WAITING_RETRY, COMPLETED, FAILED, CANCELLED; отмена из любого нетерминального состояния. История переходов. Правила в CONTEXT.md.
- **R11.** Успех Task определяется достижением цели, а не установлением звонка.
- **R12.** Создание возвращает task_id немедленно после долговечной записи; работа в фоне не зависит от MCP-сессии; отдельно доступны progress, history, transcript и результат.
- **R13.** Режимы autonomy: autonomous (default, действует в пределах capabilities), supervised (подтверждение каждого нового звонка, включая retry), single_call (не более одной попытки, дополнительные звонки запрещены); чувствительные действия ограничены во всех режимах.
- **R14.** Лимиты на задачу, глобальная конфигурация и допустимые переопределения:

| Параметр | Default |
|---|---:|
| Всего попыток звонка | 5 |
| Одновременно на задачу | 1 |
| Длительность соединённого звонка | 15 мин |
| Активное время работы задачи | 60 мин |
| Календарное время от создания | 24 ч |
| Повторных попыток на тот же номер сверх первой | 2 |

Любая новая внешняя попытка учитывается, в том числе технически неудачная или с неопределённым исходом. Не путать повторы jobs с попытками звонка. Уточнение реализации: active time учитывать за интервалы фактической работы, включая активный звонок/делегирование; не учитывать ожидание пользователя/запланированного retry, когда нет активной работы. Уточнить правила при перекрытии и зафиксировать в тестах. Календарный deadline продолжает действовать во всех состояниях. Запрещено расширять системные hard limits.
- **R15.** Outcome независимо от status: SUCCESS, PARTIAL, UNSUCCESSFUL, UNKNOWN. Сохранять частичные findings и явные ограничения. COMPLETED не означает автоматически SUCCESS.
- **R16.** Аудит PostgreSQL: события состояния, транскрипции с speaker/timestamps, tools/delegations, результаты, метрики/ошибки, внешние идентификаторы. Аудиозаписи не сохранять.

## Телефония (R17–R28)

- **R17.** Исходящие: (а) objective + номер(а), (б) только objective, поиск публичных контактов через reasoning tools (не собственный поисковик). E.164; если страна неоднозначна, запросить уточнение, не угадывать. Номер проверяется до звонка.
- **R18.** Inbound режимы на DID/маршрут: assistant (секретарь), task (ответ/продолжение задачи), owner (голосовой интерфейс), reject. Незнакомые/неоднозначные маршруты не получают owner capabilities. Проверить, сохраняет ли конкретный carrier исходный DID, Caller ID и diversion при переадресации; не считать SIP From/To доказательством идентичности.
- **R19.** Owner: allowlist Caller ID плюс дополнительная аутентификация PIN через DTMF для доступа к приватным данным/чувствительным действиям. PIN не направлять модели, не логировать, не хранить в транскрипте или raw event. Ограничение попыток, expiration, logout при окончании звонка; ошибка аутентификации не даёт доступ. Проверить технологическую возможность исключить запись PIN в spike.
- **R20.** Секретарь представляет себя AI-ассистентом владельца; выясняет имя/причину обращения, отвечает только разрешённым контекстом, принимает сообщение, делегирует по необходимости, сохраняет резюме. Не раскрывает приватные данные без разрешения.
- **R21.** Callback: определить возможную Task по caller number, активным задачам, временному окну и намерению; не связывать автоматически при неоднозначности. Запросить уточнение либо создать безопасную входящую задачу с сообщением.
- **R22.** IVR: распознавание объявления, отправка DTMF, речевые IVR, выбор оператора, ожидание, обнаружение циклов; default максимум 10 переходов. Подтверждённые команды и результат; не повторять неизвестно выполненную DTMF-команду вслепую. В режиме owner PIN принимается отдельной безопасной веткой.
- **R23.** Call outcome: HUMAN, VOICEMAIL, IVR, BUSY, NO_ANSWER, REJECTED, UNREACHABLE, TECHNICAL_FAILURE, UNKNOWN. Это классификация, не SIP state. Учитывать provider call progress и смысл диалога; маркировать неопределённость и provenance. Документированный ringing может включать early media; ответ транспорта не гарантирует человека. Никакого собственного AMD до доказанной необходимости/согласования.
- **R24.** Voicemail policy: leave_message, skip, decide (default). Выбор модели проверяется policy; сообщения только в допустимом контексте, не раскрывать лишнего.
- **R25.** Retry defaults: busy — 5 мин; no answer — 30 мин; закрыто — следующие подтверждённые рабочие часы в TZ организации (или запрос уточнения); transient — bounded exponential backoff с jitter; невалидный номер/явный отказ — без retry. Все повторы ограничены max calls, per-number retries, deadline, бюджетом и approval. Не повторять неизвестный результат create call до reconciliation.
- **R26.** Таймауты: ожидание ответа 45 с, ожидание оператора 5 мин, отсутствие речевой активности вне hold 30 с, соединённый звонок 15 мин. Настраиваемые app limits; нельзя обещать точный классификатор hold/silence при недоступности наблюдений. Уточнить семантику таймеров на подтверждённых событиях. Более строгие provider limits имеют приоритет.
- **R27.** Перевод на заранее разрешённый мобильный/номер через документированный SIP REFER, если поддерживается carrier. Не утверждать transfer success только по HTTP 200; подтверждать фактический результат доступными событиями. Не реализовывать warm transfer или conference втайне.
- **R28.** Параллелизм: default 3 активных/создаваемых звонка глобально, 1 на Task; лимит охватывает все процессы и входящие вызовы (при перегрузке безопасно отклонить/обработать согласно профилю). Вести резервирование атомарно.

## Reasoning и взаимодействие моделей (R29–R40)

- **R29.** GPT-Live управляет диалогом, языком, уточнениями; backend планирует, ищет, использует MCP и обрабатывает сложные решения. Application orchestrator проверяет команды/решения перед side effect и единственный владелец состояния.
- **R30.** Codex через официальный поддерживаемый программный интерфейс (SDK либо app-server после проверки), долгоживущие возобновляемые сессии; не запускать новый CLI на каждый запрос. OpenRouter adapter с configurable model/base URL, history, tool calls, ограничениями и учётом usage.
- **R31.** Перед исходящим звонком формировать план: цель, контакты, вопросы, разрешённое раскрытие, критерии success, ограничения, разрешённые действия. Валидировать план; не передавать секреты или ненужный приватный контекст voice-модели.
- **R32.** Асинхронное client delegation: не блокировать разговор, backend может искать ответ пока GPT-Live разговаривает. Context из transcript + application state, не из выдуманного поля request text. Возврат краткого проверенного ответа по ID делегирования; при необходимости тихий progress и spoken commentary.
- **R33.** Soft timeout 5 с; hard timeout в звонке 30 с, вне звонка 5 мин; 1 concurrent delegation per Task. При soft timeout информировать по необходимости; при hard timeout безопасно предложить callback/продолжить без ответа; не объявлять непроверенный результат. Late results сохранять только в корректную задачу и не озвучивать после окончания/отмены соответствующего разговора.
- **R34.** Reasoning context: objective, ограничения/разрешения, предыдущие звонки, результаты delegations, текущая transcript/history, task state. Инкрементальные обновления; persist backend session ref/checkpoint; при невозможности возобновить — безопасное восстановление контекста, не повтор side effects.
- **R35.** Инструменты Codex: существующие MCP/skills, Qdrant KB, web, calendar, mail, GitHub и другие — лишь явно разрешённые в профиле. Не давать внешнему caller полный доступ к инструментам владельца.
- **R36.** Аутентифицированный owner может поручать произвольную разрешённую reasoning-задачу, не обязательно связанную с PSTN. Долгие задачи могут продолжаться после звонка. Результат доступен MCP или в следующем аутентифицированном звонке.
- **R37.** Config profiles: personal_assistant, secretary, owner_interface, information_collector; профиль включает prompts, voice, language, reasoning backend, tool/capability allowlist, behavior policies. Config files валидируются; новые profiles без изменения кода.
- **R38.** Автоопределение/переключение языка; RU/EN/HY — приоритет live smoke tests. Language задачи, разговора и итогового отчёта независимы. Не заявлять качество до тестов.
- **R39.** Не строить отдельную глобальную KB; хранить только application history и контекст исполнения. Внешние знания доступны через разрешённые MCP, включая Qdrant.
- **R40.** Fallback backend только по явно разрешённой конфигурации; default retry того же backend в рамках deadline + controlled failure. Не переключать на backend с более широким доступом и не переисполнять side effects.

## Публичные интерфейсы и permissions (R41–R52)

- **R41.** Целевые MCP tools приведены ниже. Имена и формы существующих инструментов в legacy приоритетны, не переименовывать. Снять snapshot tools/list и fixtures результатов, секреты не копировать. Дополнительные tools не должны менять старую семантику.

| Предлагаемый tool | Use case |
|---|---|
| create_call_task | Создать задачу |
| get_call_task | Состояние, результат, progress |
| list_call_tasks | Фильтр/пагинация задач |
| cancel_call_task | Отменить |
| get_call_transcript | Transcript отдельного Call |
| get_call_details | Технические параметры Call |
| respond_to_task | Ответ на уточнение |
| approve_task_action / reject_task_action | Решение по конкретному PendingAction |
| list_pending_actions | Ожидающие решения |
| list_assistant_profiles | Доступные профили |
| list_sip_trunks | Доступные транки без credentials |

- **R42.** Для нового расширенного контракта обязательна только objective; прежняя схема сохраняется. Пример (не frozen legacy schema):

```json
{
  "objective": "Узнай, есть ли Dior Homme Original в наличии",
  "contacts": [{"name": "Perfume store", "phone": "+374XXXXXXXX"}],
  "profile": "information_collector",
  "reasoning_backend": "codex",
  "autonomy": "autonomous",
  "language": "hy",
  "result_language": "ru",
  "constraints": {"max_calls": 5, "max_call_duration_seconds": 900},
  "permissions": {"discover_contacts": true, "leave_voicemail": true, "make_reservations": false, "make_purchases": false},
  "context": {"preferred_volume_ml": 100}
}
```
Образец телефона — placeholder, не валидный dial target. Поддержать опциональный trunk selector, expected result JSON Schema, idempotency key по возможности совместимым способом и входные лимиты.
- **R43.** Configuration precedence: app defaults → global → profile → task → call. Hard limits/allowlists/permissions только сужаются; approval даёт разрешение лишь в рамках hard policy. Отсутствие доступа никогда не превращается автоматически в разрешение.
- **R44.** Capabilities: calls в рамках objective, публичный поиск, поиск контактов, voicemail — разрешены default (если профиль позволяет); private read — по профилю; отправка писем, бронирование, покупки, обязательства/расходы и disclosure приватного — требуют отдельного разрешения, если разрешены global policy; изменение кода/файлов — по профилю. Выполнять только намерение пользователя и заранее разрешённые параметры, не произвольный запрос собеседника.
- **R45.** PendingAction: ID, раскрытое пользователю описание, reason, canonical params, scope/task, expiry, status; approval для конкретных неизменённых параметров. Повторное/просроченное/неавторизованное решение не исполняет действие. Уточнение пользователя и approval не равнозначны. Для side effect повторно проверить актуальную policy и бюджет.
- **R46.** Notification channels v1: signed outbound HTTP webhooks, MCP polling, MCP notifications только если поддерживаются transport/client. Events: terminal/partial result, pending approval, clarification, error, inbound message. Не гарантировать background push в ChatGPT. Telegram/email notification adapters — позже.
- **R47.** Cancel: запрет новых звонков и retry, сигнал cancellation backend, завершить активный звонок: по возможности вежливое прощание не более 5 с, затем hangup; сохранение результатов. Если provider недоступен, показать неопределённость, продолжить reconciliation безопасным способом.
- **R48.** Результат: status/outcome/summary, structured findings, counts calls (total/answered/unanswered, unknown при необходимости), next_steps, limitations; опциональная пользовательская JSON Schema для findings. Проверять структуру; не выдумывать факты. Пример:

```json
{
  "status": "COMPLETED",
  "outcome": "SUCCESS",
  "summary": "Товар найден в одном из трёх магазинов.",
  "findings": [{"contact": "Example store", "availability": true, "price": 45000, "currency": "AMD", "volume_ml": 100}],
  "calls": {"total": 3, "answered": 2, "unanswered": 1},
  "next_steps": [],
  "limitations": []
}
```
- **R49.** REST API эквивалентен MCP по application use cases; versioned routes и OpenAPI. Единая authorization/validation/application logic.
- **R50.** No frontend v1. MCP, REST, OpenAPI, liveness/readiness, logs. Не расширять scope.
- **R51.** Remote MCP OAuth 2.1 (проверить действующую MCP authorization spec и совместимость legacy), REST bearer token, OpenAI webhook signature по официальной схеме с raw body и replay protection, outbound webhook HMAC, PSTN owner Caller ID + PIN, SIP trunk auth. Local dev bypass только явно и не доступен production; production fail closed.
- **R52.** Single-user, без SaaS onboarding, multi-tenant, billing platform и сложного RBAC. Разные MCP clients имеют разные capability scopes. Один владелец не означает, что все входящие звонящие доверенны.

## Out of scope v1

GUI, SaaS, отдельная глобальная память и аудиозаписи, self-hosted media stack, provider shopping/fallback без согласования, произвольные прямые SIP URI назначения, автоматическое изменение production, звонки без авторизации. Остальные решения R53–R78 описаны в ARCHITECTURE.md, AGENTS.md и IMPLEMENTATION_PLAN.md.
