import { execFileSync } from "node:child_process"
import { parseArgs } from "node:util"

const text = { type: "string" } as const
const options = { provider: text, host: text, home: text }
const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i
const run = (args: string[]) => execFileSync("paseo", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] })

export function importSession(args: string[], dryRun = false): { output: string; warning: string } {
  const { values } = parseArgs({ args, strict: false, options })
  const codex = values.provider === "codex"
  const endpoint = (["host", "home"] as const).flatMap((name) => (values[name] ? [`--${name}`, String(values[name])] : []))
  const modeArgs = (agentId: string) => ["agent", "mode", agentId, "auto-review", ...endpoint]
  let agentId = "<agent-id>"
  if (dryRun) return { output: [args, ...(codex ? [modeArgs(agentId)] : [])].map((command) => `paseo ${command.join(" ")}\n`).join(""), warning: "" }

  const output = run(args)
  if (!codex) return { output, warning: "" }
  try {
    const found = output.match(UUID)?.[0]
    if (!found) throw new Error("no agent ID in the import output")
    agentId = found
    run(modeArgs(agentId))
    return { output, warning: "" }
  } catch (error) {
    return { output, warning: `paseo-import: imported agent ${agentId}, but setting its mode failed: ${(error as Error).message.trim()}\nRun: paseo ${modeArgs(agentId).join(" ")}\n` }
  }
}
