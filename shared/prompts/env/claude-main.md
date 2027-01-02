# Claude Code

- У `general-purpose` нет `Skill` и MCP: назови путь к скилу (`~/.claude/skills/<имя>/SKILL.md`, встроенные — `$AGENT_HARNESS/vendor/claude-code/skills/`), результат MCP передай сам.
- Вопрос по той же теме — тому же субагенту через `SendMessage`, но сначала `$AGENT_HARNESS/claude/tools/subagent-context.ts <id>`: при `cache=cold` и `context` больше 100000 бери нового с полным заданием.
- Страница на claude.ai (отчёт, схема, дашборд, интерактив) — `/artifact`: инструмента `Artifact` в сессии нет.
