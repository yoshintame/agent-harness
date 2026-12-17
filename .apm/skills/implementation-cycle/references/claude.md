# Claude Code

Запусти нативный `Agent` типа `general-purpose` с `model: opus` и сохрани agent id. Для близких доработок и ответа на развилку продолжи его через `SendMessage` по этому ID. Перед продолжением выполни `$AGENT_HARNESS/claude/tools/subagent-context.ts <id>`. При `cache=cold` и `context` больше 100000 или для работы далеко от его контекста дай новому исполнителю полный бриф, сохранив состояние задачи и хода.

Для правки скила передай исполнителю путь `~/.claude/skills/create-skill/SKILL.md`, для APM-скила ещё `~/.claude/skills/skill-dev/SKILL.md`. В основной сессии Claude вызывай скилы через `Skill`. Исполнитель без этого инструмента читает переданные `SKILL.md`.
