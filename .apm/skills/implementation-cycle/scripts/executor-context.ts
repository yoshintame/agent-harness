#!/usr/bin/env bun
import { join } from "node:path"

const harness = process.env.AGENT_HARNESS
if (!harness) {
  console.error("AGENT_HARNESS не задан: executor-context.ts переехал в $AGENT_HARNESS/claude/tools/subagent-context.ts")
  process.exit(2)
}

const child = Bun.spawnSync([join(harness, "claude", "tools", "subagent-context.ts"), ...process.argv.slice(2)], {
  stdio: ["inherit", "inherit", "inherit"],
})
process.exit(child.exitCode ?? 1)
