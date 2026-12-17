# Codex в Paseo

Через `$paseo` вызови `list_profiles` и `list_models` для `codex`. Сверь профиль Sol с каталогом. Без указания пользователя предпочти `gpt-6.2-sol` с `high`, затем другой доступный Sol с `high`. Сообщи об отклонении от профиля. Если Sol High недоступен или явное указание пользователя невыполнимо, верни вопрос.

Сверь путь workspace с деревом и укажи его ID. Если подходящего workspace нет, замени `--workspace "$workspace_id"` на `--new-workspace local --cwd "$worktree"`.

```bash
paseo run --provider "codex/$sol_model" --thinking high --mode auto-review \
  --env AGENT_HARNESS_CHILD=1 --workspace "$workspace_id" --no-wait --json "$brief"
```

Сохрани ID агента. Используй `paseo inspect "$agent_id" --json` после старта, перед каждым продолжением и при проверке завершения. Сверь провайдера, модель, `Thinking=high`, режим и дерево с поручением. При расхождении или отсутствии доказательств остановись и сообщи причину.

Перед каждым `run` или `send` добавь в бриф новый уникальный ID поручения, запроси этот ID и фактический HEAD в итоговом ответе, в том числе на развилке. Непосредственно перед отправкой сохрани `sent_at` в ISO 8601. Держи одно активное поручение. После проверенного завершения продолжай того же исполнителя через `paseo send "$agent_id" --behavior queue "$brief"`.

Дождись завершения через `paseo wait "$agent_id" --json` или статус MCP. Возьми последний ответ через `paseo logs "$agent_id" --filter assistant_message --since "$sent_at" --tail 1 --json`. Прими его только при однозначном завершении, точном совпадении ID поручения и сверенном с деревом HEAD.

Для правки скила передай путь `~/.agents/skills/create-skill/SKILL.md`, для APM-скила ещё `~/.agents/skills/skill-dev/SKILL.md`.
