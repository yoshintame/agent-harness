#!/usr/bin/env bun
import { existsSync, readFileSync, writeFileSync } from "node:fs";

import {
  ACTIVE_EMOJI,
  currentProvider,
  type HandoffMeta,
  legacyTaskSlug,
  pickupPathFromPrompt,
  readMeta,
  splitFrontmatter,
  validateMeta,
} from "./handoff-meta.ts";

const USAGE = "usage: handoff-pickup.ts <absolute-path> [force]\n       handoff-pickup.ts --naming (<absolute-path> | --prompt <init-prompt>)";
const ORDER = ["status", "created_by", "created_at", "workspace_id", "successor_name", "workspace_title", "consumed_by", "consumed_at"];

const argv = process.argv.slice(2);
if (argv[0] === "--naming") naming(argv.slice(1));
else pickup(argv);

function naming(args: string[]): never {
  const path = args[0] === "--prompt" ? pickupPathFromPrompt(args[1] ?? "") : (args[0] ?? "").trim();
  if (!path) fail(args[0] === "--prompt" ? "prompt is not a /handoff-pickup or $handoff-pickup command" : "missing path");
  const { meta, warnings } = load(path);
  if (warnings.length > 0) {
    for (const warning of warnings) console.error(`handoff-pickup: ${warning}`);
    process.exit(1);
  }
  const fromFrontmatter = meta.successor_name !== undefined;
  const legacySlug = fromFrontmatter ? null : legacyTaskSlug(path);
  const result = {
    path,
    source: fromFrontmatter ? "frontmatter" : "filename",
    workspaceId: meta.workspace_id ?? null,
    successorName: meta.successor_name ?? (legacySlug === null ? null : `${ACTIVE_EMOJI} ${legacySlug}`),
    workspaceTitle: fromFrontmatter ? (meta.workspace_title ?? null) : (meta.workspace_title ?? legacySlug),
  };
  process.stdout.write(`${JSON.stringify(result)}\n`);
  process.exit(0);
}

function pickup(args: string[]): void {
  const path = (args[0] ?? "").trim();
  if (!path) fail("missing path");
  const force = args.slice(1).some((a) => a === "force" || a === "--force");

  const session = currentProvider(process.env);
  if ("error" in session) {
    console.error(`handoff-pickup: ${session.error}`);
    process.exit(1);
  }
  const sessionRef = session.ref;
  const now = new Date().toISOString();
  const { entries, body, meta, warnings } = load(path);
  for (const warning of warnings) console.error(`handoff-pickup: ${warning}`);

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

  const keys = [...ORDER.filter((k) => kv.has(k)), ...[...kv.keys()].filter((k) => !ORDER.includes(k))];
  const newFm = keys.map((k) => `${k}: ${kv.get(k)}`).join("\n");
  writeFileSync(path, `---\n${newFm}\n---\n${body}`);

  reportTarget(meta);
  process.stdout.write(body);
}

function load(path: string): { entries: [string, string][]; body: string; meta: HandoffMeta; warnings: string[] } {
  if (!existsSync(path)) {
    console.error(`handoff not found: ${path}`);
    process.exit(1);
  }
  const fm = splitFrontmatter(readFileSync(path, "utf8"));
  if (!fm) {
    console.error(`no frontmatter in ${path}`);
    process.exit(1);
  }
  const meta = readMeta(fm.entries);
  return { ...fm, meta, warnings: validateMeta(meta) };
}

function reportTarget(meta: HandoffMeta): void {
  if (meta.workspace_id === undefined) return;
  const here = process.env.PASEO_WORKSPACE_ID;
  const name = meta.successor_name === undefined ? "" : ` as ${meta.successor_name}`;
  console.error(`handoff-pickup: target workspace ${meta.workspace_id}${name}`);
  if (here && here !== meta.workspace_id) {
    console.error(`handoff-pickup: warning: this session runs in workspace ${here}, not the handoff's ${meta.workspace_id}`);
  }
}

function parseList(v: string | undefined): string[] {
  if (!v) return [];
  const s = v.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    return s.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean);
  }
  return [s];
}

function normalizedSessionRef(ref: string): string {
  return ref.includes(":") ? ref : `claude:${ref}`;
}

function fail(message: string): never {
  console.error(`handoff-pickup: ${message}`);
  console.error(USAGE);
  process.exit(1);
}
