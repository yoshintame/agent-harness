import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

export type Provider = "claude" | "codex";

export interface HandoffMeta {
  workspace_id?: string;
  successor_name?: string;
  workspace_title?: string;
}

export interface TaskName {
  slug: string;
  number: number;
}

export interface Frontmatter {
  entries: [string, string][];
  body: string;
}

export const META_KEYS = ["workspace_id", "successor_name", "workspace_title"] as const;
export const ACTIVE_EMOJI = "🔴";
export const BODY_PLACEHOLDER = "<!-- handoff body -->";

const SLUG = "[a-z0-9]+(?:-[a-z0-9]+){1,4}";
const TASK_SLUG_RE = new RegExp(`^${SLUG}$`);
const WORKSPACE_ID_RE = /^wks_[A-Za-z0-9_-]+$/;
const SUCCESSOR_NAME_RE = new RegExp(`^(?:🔴|🟡|🟢) (${SLUG})(?: #([1-9][0-9]*))?$`, "u");
const LEGACY_TYPED_NAME_RE = new RegExp(`^(?:🔴|🟡|🟢) [a-z]+/(${SLUG})$`, "u");
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
const PICKUP_PROMPT_RE = /^\s*[/$](?:dev-)?handoff-pickup\s+(.+?)\s*$/;
const MAX_NAME_LEN = 80;

export function isTaskSlug(value: string): boolean {
  return TASK_SLUG_RE.test(value);
}

export function isWorkspaceId(value: string): boolean {
  return WORKSPACE_ID_RE.test(value);
}

export function parseTaskName(name: string): TaskName | null {
  const current = name.match(SUCCESSOR_NAME_RE);
  if (current) return { slug: current[1], number: current[2] === undefined ? 1 : Number(current[2]) };
  const legacy = name.match(LEGACY_TYPED_NAME_RE);
  if (legacy) return { slug: legacy[1], number: 1 };
  return null;
}

export function successorName(slug: string, number: number): string {
  const name = number <= 1 ? `${ACTIVE_EMOJI} ${slug}` : `${ACTIVE_EMOJI} ${slug} #${number}`;
  if (!isTaskSlug(slug) || [...name].length > MAX_NAME_LEN) throw new Error(`invalid task slug ${JSON.stringify(slug)}`);
  return name;
}

export function validateMeta(meta: HandoffMeta): string[] {
  const errors: string[] = [];
  if (meta.workspace_id !== undefined && !isWorkspaceId(meta.workspace_id)) {
    errors.push(`workspace_id must look like wks_<id>, got ${JSON.stringify(meta.workspace_id)}`);
  }
  if (meta.successor_name !== undefined) {
    const parsed = SUCCESSOR_NAME_RE.exec(meta.successor_name);
    if (!parsed || [...meta.successor_name].length > MAX_NAME_LEN || parsed[2] === "1") {
      errors.push(`successor_name must be "<status-emoji> <task-slug>" with optional " #N" (N >= 2), got ${JSON.stringify(meta.successor_name)}`);
    }
  }
  if (meta.workspace_title !== undefined && !isTaskSlug(meta.workspace_title)) {
    errors.push(`workspace_title must be a 2-5 word lowercase English kebab slug, got ${JSON.stringify(meta.workspace_title)}`);
  }
  return errors;
}

export function formatMetaLines(meta: HandoffMeta): string[] {
  return META_KEYS.flatMap((key) => (meta[key] === undefined ? [] : [`${key}: ${JSON.stringify(meta[key])}`]));
}

export function splitFrontmatter(content: string): Frontmatter | null {
  const match = content.match(FRONTMATTER_RE);
  if (!match) return null;
  const entries: [string, string][] = [];
  for (const line of match[1].split("\n")) {
    const kv = line.match(/^([a-z_]+): ?(.*)$/);
    if (kv) entries.push([kv[1], kv[2]]);
  }
  return { entries, body: match[2] };
}

export function readScalar(raw: string): string {
  const value = raw.trim();
  if (value.startsWith('"')) {
    try {
      const parsed: unknown = JSON.parse(value);
      if (typeof parsed === "string") return parsed;
    } catch {
      return value;
    }
  }
  return value;
}

export function readMeta(entries: readonly [string, string][]): HandoffMeta {
  const meta: HandoffMeta = {};
  for (const [key, raw] of entries) {
    if ((META_KEYS as readonly string[]).includes(key)) meta[key as keyof HandoffMeta] = readScalar(raw);
  }
  return meta;
}

export function pickupCommand(provider: Provider, path: string, scriptDir: string): string {
  const skill = basename(dirname(scriptDir)).startsWith("dev-") ? "dev-handoff-pickup" : "handoff-pickup";
  return `${provider === "codex" ? "$" : "/"}${skill} ${path}`;
}

export function pickupPathFromPrompt(prompt: string): string | null {
  const firstLine = prompt.split("\n").find((line) => line.trim().length > 0) ?? "";
  const match = firstLine.match(PICKUP_PROMPT_RE);
  if (!match) return null;
  const rest = match[1].replace(/\s+(?:--)?force$/, "").trim();
  const unquoted = rest.replace(/^(["'])(.*)\1$/, "$2");
  return unquoted.length > 0 ? unquoted : null;
}

export function legacyTaskSlug(path: string): string | null {
  const words = basename(path)
    .replace(/\.md$/i, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 5);
  return words.length >= 2 ? words.join("-") : null;
}

export function currentProvider(env: NodeJS.ProcessEnv): { provider: Provider; ref: string } | { error: string } {
  const refs = [
    env.CODEX_THREAD_ID ? { provider: "codex" as const, ref: `codex:${env.CODEX_THREAD_ID}` } : null,
    env.CLAUDE_CODE_SESSION_ID ? { provider: "claude" as const, ref: `claude:${env.CLAUDE_CODE_SESSION_ID}` } : null,
  ].filter((ref) => ref !== null);
  if (refs.length === 1) return refs[0];
  return { error: refs.length === 0 ? "no session id found" : "multiple session ids found" };
}

export function createHandoffFile(home: string, cwd: string, slug: string, ref: string, meta: HandoffMeta): string {
  const dir = `${home}/.agents/handoffs/${cwd.replaceAll("/", "-")}`;
  const path = `${dir}/${slug}.md`;
  if (existsSync(path)) throw new Error(`already exists: ${path}`);
  mkdirSync(dir, { recursive: true });
  const frontmatter = ["status: open", `created_by: ${ref}`, `created_at: ${new Date().toISOString()}`, ...formatMetaLines(meta)];
  writeFileSync(path, `---\n${frontmatter.join("\n")}\n---\n\n${BODY_PLACEHOLDER}\n`, { flag: "wx" });
  return path;
}
