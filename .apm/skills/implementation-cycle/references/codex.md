# Codex в Paseo

Через `$paseo` вызови `list_profiles` и `list_models` для `codex`. Сверь профиль Sol с каталогом. Без указания пользователя предпочти `gpt-6.2-sol` с `high`, затем другой доступный Sol с `high`. Сообщи об отклонении от профиля. Если Sol High недоступен или явное указание пользователя невыполнимо, верни вопрос.

Запускай исполнителя только скриптом `scripts/start-executor.ts` из каталога активной версии `review-cycle`, не через `paseo run`. Скрипт сам выбирает workspace дерева в проекте репозитория и ставит `AGENT_HARNESS_CHILD=1`. Передай бриф по stdin. Строка `EXECUTOR_BRIEF_END` внутри брифа завершит heredoc, поэтому исключи её.

```bash
<review-cycle-dir>/scripts/start-executor.ts --worktree "$worktree" --provider "codex/$sol_model" \
  --thinking high --mode auto-review --brief - <<'EXECUTOR_BRIEF_END'
<бриф>
EXECUTOR_BRIEF_END
```

Код 0 — в stdout JSON с `agentId` и `workspaceId`. Код 5 — проект репозитория в Paseo не найден или их несколько: передай stderr пользователю и повтори с `--project <id>` только по его выбору. Другой ненулевой код — исполнитель не запущен, сообщи stderr.

Сохрани ID агента. Используй `paseo inspect "$agent_id" --json` после старта, перед каждым продолжением и при проверке завершения. Сверь провайдера, модель, `Thinking=high`, режим и дерево с поручением. При расхождении или отсутствии доказательств остановись и сообщи причину.

Перед каждым запуском или `send` добавь в бриф новый уникальный ID поручения, запроси этот ID и фактический HEAD в итоговом ответе, в том числе на развилке. Непосредственно перед отправкой сохрани `sent_at` в ISO 8601. Держи одно активное поручение. После проверенного завершения продолжай того же исполнителя через `paseo send "$agent_id" --behavior queue "$brief"`.

Дождись завершения через `paseo wait "$agent_id" --json` или статус MCP. Возьми последний ответ через `paseo logs "$agent_id" --filter assistant_message --since "$sent_at" --tail 1 --json`. Прими его только при однозначном завершении, точном совпадении ID поручения и сверенном с деревом HEAD.

Для правки скила передай путь `~/.agents/skills/create-skill/SKILL.md`, для APM-скила ещё `~/.agents/skills/skill-dev/SKILL.md`.
