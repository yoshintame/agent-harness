import { execFileSync } from "node:child_process"
import { parseArgs } from "node:util"

const text = { type: "string" } as const
const flag = { type: "boolean" } as const
const options = { provider: text, host: text, home: text, format: { ...text, short: "o" }, quiet: { ...flag, short: "q" }, json: flag }
const run = (args: string[]) => execFileSync("paseo", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

export function importSession(args: string[], dryRun = false): { output: string; warning: string } {
  const { values } = parseArgs({ args, strict: false, options })
  const codex = values.provider === "codex"
  const structured = values.quiet || values.json || values.format === "json" || values.format === "yaml"
  const importArgs = codex && !structured ? [...args, "--json"] : args
  const endpoint = (["host", "home"] as const).flatMap((name) => (values[name] ? [`--${name}`, String(values[name])] : []))
  const modeArgs = (agentId: string) => ["agent", "mode", agentId, "auto-review", ...endpoint]
  let agentId = "<agent-id>"
  if (dryRun) return { output: [importArgs, ...(codex ? [modeArgs(agentId)] : [])].map((command) => `paseo ${command.join(" ")}\n`).join(""), warning: "" }

  const output = run(importArgs)
  if (!codex) return { output, warning: "" }
  try {
    const result = Bun.YAML.parse(output) as string | { agentId: string }
    agentId = typeof result === "string" ? result : result.agentId
    run(modeArgs(agentId))
    return { output, warning: "" }
  } catch (error) {
    return { output, warning: `paseo-import: imported agent ${agentId}, but setting its mode failed: ${(error as Error).message.trim()}\nRun: paseo ${modeArgs(agentId).join(" ")}\n` }
  }
}
