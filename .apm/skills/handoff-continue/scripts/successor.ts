#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  BODY_PLACEHOLDER,
  createHandoffFile,
  currentProvider,
  isTaskSlug,
  isWorkspaceId,
  parseTaskName,
  pickupCommand,
  type Provider,
  readMeta,
  splitFrontmatter,
  successorName,
  validateMeta,
} from "./handoff-meta.ts";

export enum Exit {
  Ok = 0,
  Failed = 1,
  Usage = 2,
  Refused = 3,
}

export class Refusal extends Error {}

export interface PaseoAgent {
  id: string;
  name: string | null;
  workspaceId: string | null;
  labels: Record<string, string>;
}

export interface Plan {
  workspaceId: string;
  taskSlug: string;
  number: number;
  successorName: string;
  workspaceTitle: string | null;
}

interface Options {
  task?: string;
  workspace?: string;
  provider?: Provider;
}

const HANDOFF_LABEL = "handoff";
const STATUS_EMOJI_PREFIX = /^(?:🔴|🟡|🟢) /u;
const USAGE = [
  "usage: successor.ts create <handoff-slug> [--task <task-slug>] [--workspace <wks_id>]",
  "       successor.ts launch <handoff-path> [--provider claude|codex]",
].join("\n");

if (import.meta.main) await main();

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === "create") create(rest);
    else if (command === "launch") launch(rest);
    else usage(`unknown command ${JSON.stringify(command ?? "")}`);
  } catch (error) {
    const refused = error instanceof Refusal;
    process.stderr.write(`successor: ${refused ? "refused, nothing launched" : "failed"}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(refused ? Exit.Refused : Exit.Failed);
  }
}

function create(args: string[]): void {
  const { positional, options } = parseArgs(args);
  if (positional.length !== 1) usage("create needs exactly one handoff slug");
  const plan = planSuccessor(options);
  const session = sessionOrThrow();
  const path = createHandoffFile(process.env.HOME ?? homedir(), process.cwd(), positional[0], session.ref, {
    workspace_id: plan.workspaceId,
    successor_name: plan.successorName,
    ...(plan.workspaceTitle === null ? {} : { workspace_title: plan.workspaceTitle }),
  });
  process.stdout.write(`${path}\n${plan.successorName}\n`);
}

function launch(args: string[]): void {
  const { positional, options } = parseArgs(args);
  if (positional.length !== 1) usage("launch needs exactly one handoff path");
  const path = realpathSync(positional[0]);
  const session = sessionOrThrow();
  const provider = options.provider ?? session.provider;

  const fm = splitFrontmatter(readFileSync(path, "utf8"));
  if (!fm) throw new Refusal(`no frontmatter in ${path}`);
  const kv = new Map(fm.entries);
  const meta = readMeta(fm.entries);
  const errors = validateMeta(meta);
  if (errors.length > 0) throw new Refusal(errors.join("; "));
  if (meta.workspace_id === undefined || meta.successor_name === undefined) {
    throw new Refusal("handoff has no workspace_id or successor_name; create it with `successor.ts create`");
  }
  if (kv.get("status") !== "open" || (kv.get("consumed_by") ?? "").replace(/[[\]\s]/g, "") !== "") {
    throw new Refusal(`handoff is not open or already picked up (status: ${kv.get("status") ?? "?"})`);
  }
  const createdBy = kv.get("created_by") ?? "";
  if ((createdBy.includes(":") ? createdBy : `claude:${createdBy}`) !== session.ref) {
    throw new Refusal(`handoff was created by ${createdBy || "unknown"}, not by this session`);
  }
  if (fm.body.includes(BODY_PLACEHOLDER)) throw new Refusal("handoff body is still the placeholder; write it first");

  const key = handoffKey(path);
  const lock = `${path}.launch`;
  try {
    writeFileSync(lock, `${JSON.stringify({ state: "launching", at: new Date().toISOString() })}\n`, { flag: "wx" });
  } catch {
    throw new Refusal(`a launch was already attempted (${lock}: ${readFileSync(lock, "utf8").trim()}); check \`paseo ls -a -g --label ${HANDOFF_LABEL}=${key}\``);
  }

  let agents: PaseoAgent[];
  try {
    agents = listAgents();
    checkLaunchable(agents, meta.workspace_id, meta.successor_name, key);
    if (!listWorkspaceIds().includes(meta.workspace_id)) throw new Refusal(`workspace ${meta.workspace_id} is not an active Paseo workspace`);
  } catch (error) {
    rmSync(lock, { force: true });
    throw error;
  }

  const titled = applyWorkspaceTitle(meta.workspace_id, meta.workspace_title);
  const run = paseo([
    "run",
    "--workspace",
    meta.workspace_id,
    "--title",
    meta.successor_name,
    "--provider",
    provider,
    "--label",
    `${HANDOFF_LABEL}=${key}`,
    "--no-wait",
    "--json",
    pickupCommand(provider, path, import.meta.dir),
  ]);

  let agentId = run.ok ? readAgentId(run.stdout) : null;
  if (agentId === null) {
    let found: PaseoAgent[];
    try {
      found = listAgents().filter((agent) => agent.labels[HANDOFF_LABEL] === key);
    } catch (error) {
      writeFileSync(lock, `${JSON.stringify({ state: "uncertain", at: new Date().toISOString() })}\n`);
      throw new Error(`paseo run failed (${run.stderr.trim() || "no output"}) and the agent list is unavailable (${String(error)}); successor state unknown, lock kept at ${lock}`);
    }
    if (found.length === 0) {
      rmSync(lock, { force: true });
      throw new Error(`paseo run failed: ${run.stderr.trim() || run.stdout.trim() || "no output"}`);
    }
    agentId = found[0].id;
  }

  writeFileSync(lock, `${JSON.stringify({ state: "launched", agentId, workspaceId: meta.workspace_id, name: meta.successor_name, at: new Date().toISOString() })}\n`);
  process.stdout.write(`${JSON.stringify({ agentId, workspaceId: meta.workspace_id, name: meta.successor_name, provider, workspaceTitle: titled })}\n`);
}

export function planSuccessor(options: Options, env: NodeJS.ProcessEnv = process.env): Plan {
  if (options.task !== undefined && !isTaskSlug(options.task)) throw new Refusal(`--task must be a 2-5 word lowercase English kebab slug, got ${JSON.stringify(options.task)}`);
  const session = sessionOrThrow(env);
  const agents = listAgents();
  const source = sourceAgent(agents, session.id, env);
  const workspaceId = resolveWorkspace(options.workspace, source, env);
  if (!listWorkspaceIds().includes(workspaceId)) throw new Refusal(`workspace ${workspaceId} is not an active Paseo workspace`);

  const storedTitle = readWorkspaceTitle(workspaceId, env);
  const titleSlug = storedTitle?.replace(STATUS_EMOJI_PREFIX, "") ?? null;
  const sourceSlug = source?.name ? (parseTaskName(source.name)?.slug ?? null) : null;
  const taskSlug = options.task ?? sourceSlug ?? (titleSlug !== null && isTaskSlug(titleSlug) ? titleSlug : null);
  if (taskSlug === null) throw new Refusal("cannot tell the task name from this agent or its workspace title; pass --task <task-slug>");

  const number = nextNumber(agents, workspaceId, taskSlug);
  return {
    workspaceId,
    taskSlug,
    number,
    successorName: successorName(taskSlug, number),
    workspaceTitle: storedTitle === "" ? taskSlug : null,
  };
}

export function nextNumber(agents: readonly PaseoAgent[], workspaceId: string, taskSlug: string): number {
  const taken = agents
    .filter((agent) => agent.workspaceId === workspaceId && agent.name !== null)
    .map((agent) => parseTaskName(agent.name!))
    .filter((task) => task !== null && task.slug === taskSlug)
    .map((task) => task!.number);
  return Math.max(1, ...taken) + 1;
}

function checkLaunchable(agents: readonly PaseoAgent[], workspaceId: string, name: string, key: string): void {
  const launched = agents.find((agent) => agent.labels[HANDOFF_LABEL] === key);
  if (launched) throw new Refusal(`successor ${launched.id} (${launched.name ?? "unnamed"}) already exists for this handoff`);
  const parsed = parseTaskName(name);
  if (parsed === null) throw new Refusal(`successor_name ${JSON.stringify(name)} is not a task name`);
  const clash = agents.find((agent) => agent.workspaceId === workspaceId && agent.name === name);
  if (clash) throw new Refusal(`agent ${clash.id} in ${workspaceId} is already named ${JSON.stringify(name)}`);
  const expected = nextNumber(agents, workspaceId, parsed.slug);
  if (expected !== parsed.number) {
    throw new Refusal(`continuation number changed since the handoff was created: expected #${expected}, handoff says #${parsed.number}; create a new handoff`);
  }
}

function sourceAgent(agents: readonly PaseoAgent[], sessionId: string, env: NodeJS.ProcessEnv): PaseoAgent | null {
  const agentId = env.PASEO_AGENT_ID;
  const records = readAgentRecords(env);
  if (agentId) {
    const agent = agents.find((candidate) => candidate.id === agentId);
    if (!agent) throw new Refusal(`PASEO_AGENT_ID ${agentId} is not a Paseo agent on this daemon`);
    const record = records.find((candidate) => candidate.id === agentId);
    if (record?.sessionId && record.sessionId !== sessionId) {
      throw new Refusal(`PASEO_AGENT_ID ${agentId} belongs to provider session ${record.sessionId}, not this session ${sessionId}; pass --workspace`);
    }
    return agent;
  }
  const matches = records.filter((record) => record.sessionId === sessionId);
  if (matches.length > 1) throw new Refusal(`several Paseo agents hold session ${sessionId}: ${matches.map((m) => m.id).join(", ")}; pass --workspace`);
  if (matches.length === 0) return null;
  return agents.find((agent) => agent.id === matches[0].id) ?? null;
}

function resolveWorkspace(explicit: string | undefined, source: PaseoAgent | null, env: NodeJS.ProcessEnv): string {
  if (explicit !== undefined) {
    if (!isWorkspaceId(explicit)) throw new Refusal(`--workspace must look like wks_<id>, got ${JSON.stringify(explicit)}`);
    if (source?.workspaceId && source.workspaceId !== explicit) {
      throw new Refusal(`--workspace ${explicit} differs from this agent's workspace ${source.workspaceId}`);
    }
    return explicit;
  }
  if (source === null || !source.workspaceId) {
    throw new Refusal("this session is not a Paseo agent with a workspace; pass --workspace <wks_id> (the workspace is never taken from cwd)");
  }
  const declared = env.PASEO_WORKSPACE_ID;
  if (declared && declared !== source.workspaceId) {
    throw new Refusal(`PASEO_WORKSPACE_ID ${declared} differs from agent ${source.id}'s workspace ${source.workspaceId}; pass --workspace`);
  }
  return source.workspaceId;
}

function readWorkspaceTitle(workspaceId: string, env: NodeJS.ProcessEnv): string | null {
  for (const file of ["workspaces.v2.json", "workspaces.json"]) {
    const path = join(paseoHome(env), "projects", file);
    if (!existsSync(path)) continue;
    try {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!Array.isArray(value)) continue;
      const entry = value.find((candidate) => isRecord(candidate) && candidate.workspaceId === workspaceId);
      if (!isRecord(entry)) continue;
      return typeof entry.title === "string" ? entry.title.trim() : "";
    } catch {
      return null;
    }
  }
  return null;
}

function applyWorkspaceTitle(workspaceId: string, title: string | undefined): string | null {
  if (title === undefined) return null;
  if (readWorkspaceTitle(workspaceId, process.env) !== "") return null;
  const renamed = paseo(["workspace", "rename", workspaceId, title]);
  if (!renamed.ok) {
    process.stderr.write(`successor: workspace title not set: ${renamed.stderr.trim()}\n`);
    return null;
  }
  return title;
}

interface AgentRecord {
  id: string;
  sessionId: string | null;
}

function readAgentRecords(env: NodeJS.ProcessEnv): AgentRecord[] {
  const root = join(paseoHome(env), "agents");
  if (!existsSync(root)) return [];
  return walkJson(root).flatMap((path) => {
    try {
      const value: unknown = JSON.parse(readFileSync(path, "utf8"));
      if (!isRecord(value) || typeof value.id !== "string") return [];
      const persistence = isRecord(value.persistence) ? value.persistence : {};
      const runtime = isRecord(value.runtimeInfo) ? value.runtimeInfo : {};
      const sessionId = [persistence.nativeHandle, persistence.sessionId, runtime.sessionId].find((v): v is string => typeof v === "string") ?? null;
      return [{ id: value.id, sessionId }];
    } catch {
      return [];
    }
  });
}

function walkJson(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const path = join(root, entry.name);
    if (entry.isDirectory()) return walkJson(path);
    return entry.isFile() && entry.name.endsWith(".json") ? [path] : [];
  });
}

function listAgents(): PaseoAgent[] {
  const result = paseo(["ls", "-a", "-g", "--json"]);
  if (!result.ok) throw new Error(`paseo ls failed: ${result.stderr.trim()}`);
  const value: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(value)) throw new Error("paseo ls did not return a list");
  return value.filter(isRecord).map((agent) => ({
    id: String(agent.id),
    name: typeof agent.name === "string" ? agent.name : null,
    workspaceId: typeof agent.workspaceId === "string" ? agent.workspaceId : null,
    labels: isRecord(agent.labels) ? Object.fromEntries(Object.entries(agent.labels).map(([k, v]) => [k, String(v)])) : {},
  }));
}

function listWorkspaceIds(): string[] {
  const result = paseo(["workspace", "ls", "--background", "--json"]);
  if (!result.ok) throw new Error(`paseo workspace ls failed: ${result.stderr.trim()}`);
  const value: unknown = JSON.parse(result.stdout);
  if (!Array.isArray(value)) throw new Error("paseo workspace ls did not return a list");
  return value.filter(isRecord).map((workspace) => String(workspace.workspaceId));
}

function readAgentId(stdout: string): string | null {
  try {
    const value: unknown = JSON.parse(stdout);
    return isRecord(value) && typeof value.agentId === "string" ? value.agentId : null;
  } catch {
    return null;
  }
}

function paseo(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const { PASEO_AGENT_ID: _agent, PASEO_WORKSPACE_ID: _workspace, ...env } = process.env;
  const result = Bun.spawnSync(["paseo", ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function handoffKey(path: string): string {
  return createHash("sha256").update(path).digest("hex").slice(0, 16);
}

function sessionOrThrow(env: NodeJS.ProcessEnv = process.env): { provider: Provider; ref: string; id: string } {
  const session = currentProvider(env);
  if ("error" in session) throw new Refusal(session.error);
  return { ...session, id: session.ref.slice(session.ref.indexOf(":") + 1) };
}

function paseoHome(env: NodeJS.ProcessEnv): string {
  return env.PASEO_HOME || join(homedir(), ".paseo");
}

function parseArgs(args: string[]): { positional: string[]; options: Options } {
  const options: Options = {};
  const positional: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    const [flag, inline] = arg.startsWith("--") && arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = () => inline ?? args[++index] ?? usage(`${flag} needs a value`);
    if (flag === "--task") options.task = value();
    else if (flag === "--workspace") options.workspace = value();
    else if (flag === "--provider") {
      const provider = value();
      if (provider !== "claude" && provider !== "codex") usage(`--provider must be claude or codex, got ${JSON.stringify(provider)}`);
      options.provider = provider;
    } else if (arg.startsWith("-")) usage(`unknown flag ${JSON.stringify(arg)}`);
    else positional.push(arg);
  }
  return { positional, options };
}

function usage(message: string): never {
  process.stderr.write(`successor: ${message}\n${USAGE}\n`);
  process.exit(Exit.Usage);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
