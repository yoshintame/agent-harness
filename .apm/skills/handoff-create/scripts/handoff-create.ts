#!/usr/bin/env bun
import { homedir } from "node:os";

import { createHandoffFile, currentProvider, pickupCommand } from "./handoff-meta.ts";

const slug = (process.argv[2] ?? "").trim();
if (!slug) {
  console.error("usage: handoff-create.ts <kebab-slug>");
  process.exit(1);
}

const session = currentProvider(process.env);
if ("error" in session) {
  console.error(`handoff-create: ${session.error}`);
  process.exit(1);
}

let path: string;
try {
  path = createHandoffFile(process.env.HOME ?? homedir(), process.cwd(), slug, session.ref);
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exit(1);
}

console.log(path);
console.log(pickupCommand(session.provider, path));
