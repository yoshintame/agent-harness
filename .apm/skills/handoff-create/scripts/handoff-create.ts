#!/usr/bin/env bun
import { homedir } from "node:os";

import { createHandoffFile, currentProvider, type HandoffMeta, pickupCommand, validateMeta } from "./handoff-meta.ts";

const USAGE =
  "usage: handoff-create.ts <kebab-slug> [--workspace-id <wks_id>] [--successor-name <name>] [--workspace-title <kebab-title>]";
const FLAGS = {
  "--workspace-id": "workspace_id",
  "--successor-name": "successor_name",
  "--workspace-title": "workspace_title",
} as const satisfies Record<string, keyof HandoffMeta>;

const { slug, meta } = parseArgs(process.argv.slice(2));
const errors = validateMeta(meta);
if (errors.length > 0) {
  for (const error of errors) console.error(`handoff-create: ${error}`);
  process.exit(1);
}

const session = currentProvider(process.env);
if ("error" in session) {
  console.error(`handoff-create: ${session.error}`);
  process.exit(1);
}
let path: string;
try {
  path = createHandoffFile(process.env.HOME ?? homedir(), process.cwd(), slug, session.ref, meta);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

console.log(path);
console.log(pickupCommand(session.provider, path, import.meta.dir));

function parseArgs(argv: string[]): { slug: string; meta: HandoffMeta } {
  const meta: HandoffMeta = {};
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    if (flag in FLAGS) {
      const value = inline ?? argv[++index];
      if (value === undefined) fail(`${flag} needs a value`);
      meta[FLAGS[flag as keyof typeof FLAGS]] = value;
    } else if (arg.startsWith("-")) {
      fail(`unknown flag ${JSON.stringify(arg)}`);
    } else {
      positional.push(arg.trim());
    }
  }
  if (positional.length !== 1 || positional[0] === "") fail("expected exactly one slug");
  return { slug: positional[0], meta };
}

function fail(message: string): never {
  console.error(`handoff-create: ${message}`);
  console.error(USAGE);
  process.exit(1);
}
