#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import {
  currentProvider,
  formatFrontmatter,
  type HandoffMeta,
  normalizedSessionRef,
  parseList,
  readMeta,
  splitFrontmatter,
  validateMeta,
} from "./handoff-meta.ts";

const path = (process.argv[2] ?? "").trim();
if (!path) {
  console.error("usage: handoff-pickup.ts <absolute-path> [force]");
  process.exit(1);
}
if (!existsSync(path)) {
  console.error(`handoff not found: ${path}`);
  process.exit(1);
}
const force = process.argv.slice(3).some((a) => a === "force" || a === "--force");

const session = currentProvider(process.env);
if ("error" in session) {
  console.error(`handoff-pickup: ${session.error}`);
  process.exit(1);
}
const sessionRef = session.ref;
const now = new Date().toISOString();

const fm = splitFrontmatter(readFileSync(path, "utf8"));
if (!fm) {
  console.error(`no frontmatter in ${path}`);
  process.exit(1);
}
const { entries, body } = fm;
const meta = readMeta(entries);
for (const warning of validateMeta(meta)) console.error(`handoff-pickup: ${warning}`);

const kv = new Map(entries);
const createdBy = kv.get("created_by");
if (createdBy && normalizedSessionRef(createdBy) === sessionRef) {
  console.error("refusing pickup: current session is the creator");
  process.exit(2);
}

const consumedBy = parseList(kv.get("consumed_by"));
const consumedAt = parseList(kv.get("consumed_at"));
const consumedByCurrentSession = consumedBy.some((ref) => normalizedSessionRef(ref) === sessionRef);

const others = consumedBy
  .map((id, i) => ({ id, at: consumedAt[i] ?? "?" }))
  .filter((p) => normalizedSessionRef(p.id) !== sessionRef);
if (others.length > 0 && !consumedByCurrentSession && !force) {
  const rows = others.map((p) => `  - ${p.id}  at ${p.at}`).join("\n");
  process.stdout.write(
    "ALREADY PICKED UP — nothing written, file untouched (no `force`).\n" +
      `${others.length} other session(s) already picked up this handoff:\n${rows}\n` +
      `status: ${kv.get("status") ?? "?"}\n` +
      "This handoff is in progress elsewhere. Confirm with the user before taking it; " +
      "then re-run with `force` as the second argument.\n",
  );
  process.exit(3);
}

if (!consumedByCurrentSession) {
  consumedBy.push(sessionRef);
  consumedAt.push(now);
}

kv.set("status", "consumed");
kv.set("consumed_by", `[${consumedBy.join(", ")}]`);
kv.set("consumed_at", `[${consumedAt.join(", ")}]`);
writeFileSync(path, `${formatFrontmatter(kv)}${body}`);

reportTarget(meta);
process.stdout.write(body);

function reportTarget(meta: HandoffMeta): void {
  if (meta.workspace_id === undefined) return;
  const here = process.env.PASEO_WORKSPACE_ID;
  const name = meta.successor_name === undefined ? "" : ` as ${meta.successor_name}`;
  console.error(`handoff-pickup: target workspace ${meta.workspace_id}${name}`);
  if (here && here !== meta.workspace_id) {
    console.error(`handoff-pickup: warning: this session runs in workspace ${here}, not the handoff's ${meta.workspace_id}`);
  }
}
