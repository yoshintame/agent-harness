#!/usr/bin/env bun
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  createHandoffFile,
  currentProvider,
  isTaskSlug,
  isUnwritten,
  isWorkspaceId,
  normalizedSessionRef,
  parseList,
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

type Settings = Partial<Record<(typeof SETTINGS)[number], string>>;

type Source = { agent: PaseoAgent; settings: Settings } | { ambiguous: string } | null;

interface Options {
  task?: string;
  workspace?: string;
  provider?: Provider;
  release?: boolean;
}

interface LockRecord {
  state: "launching" | "uncertain" | "launched";
  key: string;
  guard: string;
  workspaceId: string;
  name: string;
  agentId?: string;
  detail?: string;
  at: string;
}

const HANDOFF_LABEL = "handoff";
const SETTINGS = ["model", "mode", "thinking"] as const;
const STATUS_EMOJI_PREFIX = /^(?:🔴|🟡|🟢) /u;
const SCRIPT = import.meta.path;
const USAGE = [
  "usage: successor.ts create <handoff-slug> [--task <task-slug>] [--workspace <wks_id>]",
  "       successor.ts launch <handoff-path> [--provider claude|codex]",
  "       successor.ts resolve <handoff-path> [--release]",
].join("\n");

if (import.meta.main) await main();

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === "create") create(rest);
    else if (command === "launch") launch(rest);
    else if (command === "resolve") resolveLaunch(rest);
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
  const path = createHandoffFile(homeDir(), process.cwd(), positional[0], session.ref, {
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
  if (kv.get("status") !== "open" || parseList(kv.get("consumed_by")).length > 0) {
    throw new Refusal(`handoff is not open or already picked up (status: ${kv.get("status") ?? "?"})`);
  }
  const createdBy = kv.get("created_by") ?? "";
  if (normalizedSessionRef(createdBy) !== session.ref) {
    throw new Refusal(`handoff was created by ${createdBy || "unknown"}, not by this session`);
  }
  if (isUnwritten(fm.body)) throw new Refusal("handoff body is still the placeholder; write it first");

  const locks = LaunchLocks.acquire(path, meta.workspace_id, meta.successor_name);
  let settings: Settings = {};
  try {
    const agents = listAgents();
    checkLaunchable(agents, meta.workspace_id, meta.successor_name, locks.key);
    if (!listWorkspaceIds().includes(meta.workspace_id)) throw new Refusal(`workspace ${meta.workspace_id} is not an active Paseo workspace`);
    const source = provider === session.provider ? sourceAgent(agents, session.id, process.env) : null;
    if (source !== null && "agent" in source) settings = source.settings;
  } catch (error) {
    locks.release();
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
    ...Object.entries(settings).flatMap(([name, value]) => [`--${name}`, value]),
    "--label",
    `${HANDOFF_LABEL}=${locks.key}`,
    "--no-wait",
    "--json",
    pickupCommand(provider, path),
  ]);

  const agentId = (run.ok ? readAgentId(run.stdout) : null) ?? findLabelled(locks.key)?.id ?? null;
  if (agentId === null) {
    const detail = run.ok
      ? `paseo run exited 0 without an agent id: ${run.stdout.trim() || "no output"}`
      : `paseo run failed: ${run.stderr.trim() || run.stdout.trim() || "no output"}`;
    locks.markUncertain(detail);
    throw new Error(`successor state unknown: ${detail}. ${locks.howToResolve()}`);
  }

  locks.markLaunched(agentId);
  const paseoDefaults = SETTINGS.filter((name) => settings[name] === undefined);
  process.stdout.write(
    `${JSON.stringify({ agentId, workspaceId: meta.workspace_id, name: meta.successor_name, provider, settings, paseoDefaults, workspaceTitle: titled })}\n`,
  );
}

function resolveLaunch(args: string[]): void {
  const { positional, options } = parseArgs(args);
  if (positional.length !== 1) usage("resolve needs exactly one handoff path");
  const locks = LaunchLocks.existing(realpathSync(positional[0]));
  if (locks.record.state === "launched") {
    process.stdout.write(`${JSON.stringify({ state: "launched", agentId: locks.record.agentId })}\n`);
    return;
  }
  const found = listAgents().find((agent) => agent.labels[HANDOFF_LABEL] === locks.key);
  if (found) {
    locks.markLaunched(found.id);
    process.stdout.write(`${JSON.stringify({ state: "launched", agentId: found.id })}\n`);
    return;
  }
  if (!options.release) {
    throw new Refusal(
      `no agent carries ${HANDOFF_LABEL}=${locks.key} yet; once Paseo shows no successor for this handoff, run \`bun ${SCRIPT} resolve ${positional[0]} --release\``,
    );
  }
  locks.release();
  process.stdout.write(`${JSON.stringify({ state: "released" })}\n`);
}

class LaunchLocks {
  private constructor(
    readonly handoffLock: string,
    readonly key: string,
    public record: LockRecord,
    private readonly path: string,
  ) {}

  static acquire(path: string, workspaceId: string, name: string): LaunchLocks {
    const key = hash(path);
    const guardDir = join(homeDir(), ".agents", "handoffs", ".launch-guards");
    const guard = join(guardDir, `${hash(`${workspaceId}\n${name}`)}.lock`);
    const record: LockRecord = { state: "launching", key, guard, workspaceId, name, at: new Date().toISOString() };
    const locks = new LaunchLocks(`${path}.launch`, key, record, path);

    const held = claim(locks.handoffLock, record);
    if (held !== null) {
      throw new Refusal(`a launch of this handoff was already attempted (${locks.handoffLock}: ${held}); run \`bun ${SCRIPT} resolve ${path}\``);
    }
    let other: string | null;
    try {
      mkdirSync(guardDir, { recursive: true });
      other = claim(guard, { handoff: path, at: record.at });
    } catch (error) {
      rmSync(locks.handoffLock, { force: true });
      throw error;
    }
    if (other !== null) {
      rmSync(locks.handoffLock, { force: true });
      throw new Refusal(`another launch of ${JSON.stringify(name)} in ${workspaceId} holds ${guard} (${other}); resolve that handoff first`);
    }
    return locks;
  }

  static existing(path: string): LaunchLocks {
    const handoffLock = `${path}.launch`;
    if (!existsSync(handoffLock)) throw new Refusal(`no launch lock at ${handoffLock}`);
    const record = JSON.parse(readFileSync(handoffLock, "utf8")) as LockRecord;
    return new LaunchLocks(handoffLock, record.key, record, path);
  }

  markUncertain(detail: string): void {
    this.write({ ...this.record, state: "uncertain", detail, at: new Date().toISOString() });
  }

  markLaunched(agentId: string): void {
    this.write({ ...this.record, state: "launched", agentId, detail: undefined, at: new Date().toISOString() });
    rmSync(this.record.guard, { force: true });
  }

  release(): void {
    rmSync(this.record.guard, { force: true });
    rmSync(this.handoffLock, { force: true });
  }

  howToResolve(): string {
    return [
      `Locks kept: ${this.handoffLock} and ${this.record.guard}.`,
      `Check with \`paseo ls -a -g --label ${HANDOFF_LABEL}=${this.key} --json\` or \`bun ${SCRIPT} resolve ${this.path}\`;`,
      `when Paseo shows no successor, \`bun ${SCRIPT} resolve ${this.path} --release\` clears the locks for a new launch.`,
    ].join(" ");
  }

  private write(record: LockRecord): void {
    this.record = record;
    writeFileSync(this.handoffLock, `${JSON.stringify(record)}\n`);
  }
}

function claim(path: string, content: object): string | null {
  try {
    writeFileSync(path, `${JSON.stringify(content)}\n`, { flag: "wx" });
    return null;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    try {
      return readFileSync(path, "utf8").trim();
    } catch {
      return "unreadable";
    }
  }
}

export function planSuccessor(options: Options, env: NodeJS.ProcessEnv = process.env): Plan {
  if (options.task !== undefined && !isTaskSlug(options.task)) {
    throw new Refusal(`--task must be a 2-5 word lowercase English kebab slug, got ${JSON.stringify(options.task)}`);
  }
  const session = sessionOrThrow(env);
  const agents = listAgents();
  const source = sourceAgent(agents, session.id, env);
  const workspaceId = resolveWorkspace(options.workspace, source);
  if (!listWorkspaceIds().includes(workspaceId)) throw new Refusal(`workspace ${workspaceId} is not an active Paseo workspace`);

  const storedTitle = readWorkspaceTitle(workspaceId, env);
  const titleSlug = storedTitle?.replace(STATUS_EMOJI_PREFIX, "") ?? null;
  const sourceName = source !== null && "agent" in source ? source.agent.name : null;
  const sourceSlug = sourceName ? (parseTaskName(sourceName)?.slug ?? null) : null;
  const derived = sourceSlug ?? (titleSlug !== null && isTaskSlug(titleSlug) ? titleSlug : null);
  if (options.task !== undefined && derived !== null && options.task !== derived) {
    throw new Refusal(`--task ${options.task} differs from this task's name ${derived}; drop --task`);
  }
  const taskSlug = derived ?? options.task ?? null;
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

function sourceAgent(agents: readonly PaseoAgent[], sessionId: string, env: NodeJS.ProcessEnv): Source {
  const records = readAgentRecords(env);
  const agentId = env.PASEO_AGENT_ID;
  let agent: PaseoAgent | undefined;
  let settings: Settings = {};
  if (agentId) {
    agent = agents.find((candidate) => candidate.id === agentId);
    if (!agent) return { ambiguous: `PASEO_AGENT_ID ${agentId} is not a Paseo agent on this daemon` };
    const record = records.find((candidate) => candidate.id === agentId);
    if (record && record.sessionIds.length > 0 && !record.sessionIds.includes(sessionId)) {
      return { ambiguous: `PASEO_AGENT_ID ${agentId} belongs to provider session ${record.sessionIds.join(" / ")}, not this session ${sessionId}` };
    }
    settings = record?.settings ?? {};
  } else {
    const matches = records.filter((record) => record.sessionIds.includes(sessionId));
    if (matches.length > 1) return { ambiguous: `several Paseo agents hold session ${sessionId}: ${matches.map((m) => m.id).join(", ")}` };
    if (matches.length === 0) return null;
    agent = agents.find((candidate) => candidate.id === matches[0].id);
    if (!agent) return null;
    settings = matches[0].settings;
  }
  if (!agent.workspaceId) return null;
  const declared = env.PASEO_WORKSPACE_ID;
  if (declared && declared !== agent.workspaceId) {
    return { ambiguous: `PASEO_WORKSPACE_ID ${declared} differs from agent ${agent.id}'s workspace ${agent.workspaceId}` };
  }
  return { agent, settings };
}

function resolveWorkspace(explicit: string | undefined, source: Source): string {
  if (explicit !== undefined) {
    if (!isWorkspaceId(explicit)) throw new Refusal(`--workspace must look like wks_<id>, got ${JSON.stringify(explicit)}`);
    if (source !== null && "agent" in source && source.agent.workspaceId !== explicit) {
      throw new Refusal(`--workspace ${explicit} differs from this agent's workspace ${source.agent.workspaceId}`);
    }
    return explicit;
  }
  if (source === null) {
    throw new Refusal("this session is not a Paseo agent with a workspace; pass --workspace <wks_id> (the workspace is never taken from cwd)");
  }
  if ("ambiguous" in source) throw new Refusal(`${source.ambiguous}; pass --workspace <wks_id>`);
  return source.agent.workspaceId!;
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
  sessionIds: string[];
  settings: Settings;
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
      const sessionIds = [persistence.nativeHandle, persistence.sessionId, runtime.sessionId].filter(
        (v): v is string => typeof v === "string" && v.length > 0,
      );
      const config = isRecord(value.config) ? value.config : {};
      const settings = Object.fromEntries(
        Object.entries({ model: config.model, mode: config.modeId, thinking: config.thinkingOptionId }).filter(([, v]) => typeof v === "string" && v),
      );
      return [{ id: value.id, sessionIds: [...new Set(sessionIds)], settings }];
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

function findLabelled(key: string): PaseoAgent | null {
  try {
    return listAgents().find((agent) => agent.labels[HANDOFF_LABEL] === key) ?? null;
  } catch {
    return null;
  }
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
    return isRecord(value) && typeof value.agentId === "string" && value.agentId.length > 0 ? value.agentId : null;
  } catch {
    return null;
  }
}

function paseo(args: string[]): { ok: boolean; stdout: string; stderr: string } {
  const { PASEO_AGENT_ID: _agent, PASEO_WORKSPACE_ID: _workspace, ...env } = process.env;
  const result = Bun.spawnSync(["paseo", ...args], { env, stdout: "pipe", stderr: "pipe" });
  return { ok: result.exitCode === 0, stdout: result.stdout.toString(), stderr: result.stderr.toString() };
}

function hash(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function sessionOrThrow(env: NodeJS.ProcessEnv = process.env): { provider: Provider; ref: string; id: string } {
  const session = currentProvider(env);
  if ("error" in session) throw new Refusal(session.error);
  return { ...session, id: session.ref.slice(session.ref.indexOf(":") + 1) };
}

function homeDir(): string {
  return process.env.HOME ?? homedir();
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
    else if (flag === "--release") options.release = true;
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
