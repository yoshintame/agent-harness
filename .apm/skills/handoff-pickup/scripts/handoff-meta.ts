import { existsSync, mkdirSync, writeFileSync } from "node:fs";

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
export const FRONTMATTER_ORDER = ["status", "created_by", "created_at", ...META_KEYS, "consumed_by", "consumed_at"];
export const ACTIVE_EMOJI = "🔴";
export const BODY_PLACEHOLDER = "<!-- handoff body -->";

const SLUG = "[a-z0-9]+(?:-[a-z0-9]+){1,4}";
const TASK_SLUG_RE = new RegExp(`^${SLUG}$`);
const WORKSPACE_ID_RE = /^wks_[A-Za-z0-9_-]+$/;
const SUCCESSOR_NAME_RE = new RegExp(`^(?:🔴|🟡|🟢) (${SLUG})(?: #([1-9][0-9]*))?$`, "u");
const LEGACY_TYPED_NAME_RE = new RegExp(`^(?:🔴|🟡|🟢) [a-z]+/(${SLUG})$`, "u");
const FRONTMATTER_RE = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/;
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

export function formatFrontmatter(kv: ReadonlyMap<string, string>): string {
  const keys = [...FRONTMATTER_ORDER.filter((k) => kv.has(k)), ...[...kv.keys()].filter((k) => !FRONTMATTER_ORDER.includes(k))];
  return `---\n${keys.map((k) => `${k}: ${kv.get(k)}`).join("\n")}\n---\n`;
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

export function parseList(value: string | undefined): string[] {
  if (!value) return [];
  const s = value.trim();
  if (s.startsWith("[") && s.endsWith("]")) {
    return s.slice(1, -1).split(",").map((x) => x.trim()).filter(Boolean);
  }
  return [s];
}

export function normalizedSessionRef(ref: string): string {
  return ref.includes(":") ? ref : `claude:${ref}`;
}

export function isUnwritten(body: string): boolean {
  return body.trim() === BODY_PLACEHOLDER;
}

export function pickupCommand(provider: Provider, path: string): string {
  const arg = /[\s"']/.test(path) ? JSON.stringify(path) : path;
  return `${provider === "codex" ? "$" : "/"}handoff-pickup ${arg}`;
}

export function currentProvider(env: NodeJS.ProcessEnv): { provider: Provider; ref: string } | { error: string } {
  const refs = [
    env.CODEX_THREAD_ID ? { provider: "codex" as const, ref: `codex:${env.CODEX_THREAD_ID}` } : null,
    env.CLAUDE_CODE_SESSION_ID ? { provider: "claude" as const, ref: `claude:${env.CLAUDE_CODE_SESSION_ID}` } : null,
  ].filter((ref) => ref !== null);
  if (refs.length === 1) return refs[0];
  return { error: refs.length === 0 ? "no session id found" : "multiple session ids found" };
}

export function createHandoffFile(home: string, cwd: string, slug: string, ref: string, meta: HandoffMeta = {}): string {
  const dir = `${home}/.agents/handoffs/${cwd.replaceAll("/", "-")}`;
  const path = `${dir}/${slug}.md`;
  if (existsSync(path)) throw new Error(`already exists: ${path}`);
  mkdirSync(dir, { recursive: true });
  const kv = new Map<string, string>([
    ["status", "open"],
    ["created_by", ref],
    ["created_at", new Date().toISOString()],
  ]);
  for (const key of META_KEYS) if (meta[key] !== undefined) kv.set(key, JSON.stringify(meta[key]));
  writeFileSync(path, `${formatFrontmatter(kv)}\n${BODY_PLACEHOLDER}\n`, { flag: "wx" });
  return path;
}
