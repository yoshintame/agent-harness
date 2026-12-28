import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(packageDir, "../..");
const commitAtomic = join(repoRoot, ".apm/skills/git-flow/scripts/git-commit-atomic");
const tmpRoots: string[] = [];

function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: Record<string, string>;
  } = {},
) {
  return execFileSync(command, args, {
    cwd: options.cwd,
    env: {
      ...process.env,
      LANG: "C",
      LC_ALL: "C",
      ...options.env,
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trimEnd();
}

function runGit(repo: string, args: string[], env?: Record<string, string>) {
  return run("git", ["-C", repo, ...args], { env });
}

function makeRepo(prefix: string) {
  const repo = mkdtempSync(join(tmpdir(), `${prefix}-`));
  tmpRoots.push(repo);
  runGit(repo, ["init"]);
  runGit(repo, ["config", "user.name", "test"]);
  runGit(repo, ["config", "user.email", "test@example.com"]);
  runGit(repo, ["config", "commit.gpgsign", "false"]);
  runGit(repo, ["config", "core.editor", "true"]);
  writeFileSync(join(repo, "tracked.txt"), "base\n");
  runGit(repo, ["add", "--", "tracked.txt"]);
  runGit(repo, ["commit", "-m", "chore: init"]);
  return repo;
}

function writeRepoFile(repo: string, relativePath: string, content: string) {
  writeFileSync(join(repo, relativePath), content);
}

function statusShort(repo: string) {
  return runGit(repo, ["status", "--short"]);
}

function statusEntries(repo: string) {
  return statusShort(repo)
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0 && !line.startsWith("## "));
}

afterEach(() => {
  while (tmpRoots.length > 0) {
    const repo = tmpRoots.pop();
    if (repo) {
      rmSync(repo, { recursive: true, force: true });
    }
  }
});

type AtomicOptions = {
  auto?: boolean;
  env?: Record<string, string>;
  extraArgs?: string[];
};

function runAtomic(
  repo: string,
  message: string,
  files: string[] = [],
  patches: string[] = [],
  options: AtomicOptions = {},
) {
  const args: string[] = [];
  if (options.auto) args.push("--auto");
  if (options.extraArgs) args.push(...options.extraArgs);
  args.push(message, ...files);
  if (patches.length > 0) args.push("--", ...patches);
  return run(commitAtomic, args, {
    env: {
      GIT_DIR: join(repo, ".git"),
      GIT_WORK_TREE: repo,
      ...(options.env ?? {}),
    },
    cwd: repo,
  });
}

function writeFakeEditor(repo: string, body: string): string {
  const path = join(repo, "fake-editor.sh");
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

describe("git-commit-atomic e2e", () => {
  test("commits new files", () => {
    const repo = makeRepo("atomic-new-files");
    writeRepoFile(repo, "added.txt", "fresh content\n");

    runAtomic(repo, "feat: add fresh file", ["added.txt"], [], { auto: true });

    expect(runGit(repo, ["log", "-1", "--pretty=%s"])).toBe("feat: add fresh file");
    expect(runGit(repo, ["show", "HEAD:added.txt"])).toBe("fresh content");
    expect(statusEntries(repo)).toEqual([]);
  });

  test("commits modifications", () => {
    const repo = makeRepo("atomic-modifications");
    writeRepoFile(repo, "tracked.txt", "updated\n");

    runAtomic(repo, "fix: update tracked", ["tracked.txt"], [], { auto: true });

    expect(runGit(repo, ["log", "-1", "--pretty=%s"])).toBe("fix: update tracked");
    expect(runGit(repo, ["show", "HEAD:tracked.txt"])).toBe("updated");
    expect(statusEntries(repo)).toEqual([]);
  });

  test("ignores unrelated staged entries in shared index", () => {
    const repo = makeRepo("atomic-isolation");
    writeRepoFile(repo, "noise.txt", "noise pre-staged in shared index\n");
    runGit(repo, ["add", "--", "noise.txt"]);

    writeRepoFile(repo, "feature.txt", "feature payload\n");
    runAtomic(repo, "feat: feature only", ["feature.txt"], [], { auto: true });

    expect(runGit(repo, ["log", "-1", "--name-only", "--pretty="]).trim()).toBe("feature.txt");
    expect(runGit(repo, ["ls-tree", "-r", "HEAD", "--name-only"]).split("\n").sort()).toEqual([
      "feature.txt",
      "tracked.txt",
    ]);
    expect(statusEntries(repo).sort()).toEqual(["?? noise.txt"]);
  });

  test("does not block when shared .git/index.lock is held by another process", () => {
    const repo = makeRepo("atomic-shared-lock-isolation");
    writeRepoFile(repo, "isolated.txt", "no contention\n");
    const lockPath = join(repo, ".git", "index.lock");
    writeFileSync(lockPath, "");
    try {
      runAtomic(repo, "chore: bypass shared lock", ["isolated.txt"], [], { auto: true });
    } finally {
      rmSync(lockPath, { force: true });
    }
    expect(runGit(repo, ["log", "-1", "--pretty=%s"])).toBe("chore: bypass shared lock");
    expect(runGit(repo, ["show", "HEAD:isolated.txt"])).toBe("no contention");
  });

  test("applies single patch", () => {
    const repo = makeRepo("atomic-patch-single");
    writeRepoFile(repo, "tracked.txt", "base\nadded line\n");
    const patch = join(repo, "p.patch");
    writeFileSync(patch, `${runGit(repo, ["diff", "tracked.txt"])}\n`);
    writeRepoFile(repo, "tracked.txt", "base\nadded line\nstray edit\n");

    runAtomic(repo, "feat: apply patch", [], [patch], { auto: true });

    expect(runGit(repo, ["log", "-1", "--pretty=%s"])).toBe("feat: apply patch");
    expect(runGit(repo, ["show", "HEAD:tracked.txt"])).toBe("base\nadded line");
  });

  test("mixes whole-file edits with patches in one commit", () => {
    const repo = makeRepo("atomic-mixed");
    writeRepoFile(repo, "second.txt", "second base\n");
    runGit(repo, ["add", "--", "second.txt"]);
    runGit(repo, ["commit", "-m", "chore: add second"]);

    writeRepoFile(repo, "tracked.txt", "fully replaced\n");
    writeRepoFile(repo, "second.txt", "second base\nappended\n");
    const patch = join(repo, "second.patch");
    writeFileSync(patch, `${runGit(repo, ["diff", "second.txt"])}\n`);
    runGit(repo, ["checkout", "--", "second.txt"]);

    runAtomic(repo, "feat: mix whole and patch", ["tracked.txt"], [patch], { auto: true });

    expect(runGit(repo, ["show", "HEAD:tracked.txt"])).toBe("fully replaced");
    expect(runGit(repo, ["show", "HEAD:second.txt"])).toBe("second base\nappended");
    const files = runGit(repo, ["show", "--name-only", "--pretty=", "HEAD"])
      .split("\n")
      .filter(Boolean)
      .sort();
    expect(files).toEqual(["second.txt", "tracked.txt"]);
  });

  test("retries via CAS when HEAD moves between snapshot and update-ref", () => {
    const repo = makeRepo("atomic-cas-retry");
    writeRepoFile(repo, "tracked.txt", "base\npatched\n");
    const patch = join(repo, "p.patch");
    writeFileSync(patch, `${runGit(repo, ["diff", "tracked.txt"])}\n`);
    runGit(repo, ["checkout", "--", "tracked.txt"]);

    writeRepoFile(repo, "competitor.txt", "outside change\n");
    runGit(repo, ["add", "--", "competitor.txt"]);
    runGit(repo, ["commit", "-m", "chore: head bump from peer"]);

    runAtomic(repo, "feat: under HEAD move", [], [patch], { auto: true });

    expect(runGit(repo, ["log", "-2", "--pretty=%s"]).split("\n")).toEqual([
      "feat: under HEAD move",
      "chore: head bump from peer",
    ]);
    expect(runGit(repo, ["show", "HEAD:tracked.txt"])).toBe("base\npatched");
    expect(runGit(repo, ["show", "HEAD:competitor.txt"])).toBe("outside change");
  });

  test("rejects malformed patch with clear error", () => {
    const repo = makeRepo("atomic-bad-patch");
    const patch = join(repo, "bad.patch");
    writeFileSync(patch, "not a real diff\n");

    let threw = false;
    try {
      runAtomic(repo, "feat: nope", [], [patch], { auto: true });
    } catch (err) {
      threw = true;
      const stderr = (err as { stderr?: Buffer | string }).stderr?.toString() ?? "";
      expect(stderr.length).toBeGreaterThan(0);
    }
    expect(threw).toBe(true);
    expect(runGit(repo, ["log", "--oneline"]).split("\n")).toHaveLength(1);
  });

  test("--edit opens the editor on the commit message and uses the edited result", () => {
    const repo = makeRepo("atomic-editor-preview");
    const editor = writeFakeEditor(repo, 'printf "\\nedited-by-fake-editor\\n" >> "$1"');
    runGit(repo, ["config", "core.editor", editor]);

    writeRepoFile(repo, "x.txt", "x\n");
    runAtomic(repo, "feat: original", ["x.txt"], [], { extraArgs: ["--edit"] });

    const msg = runGit(repo, ["log", "-1", "--pretty=%B"]);
    expect(msg).toContain("feat: original");
    expect(msg).toContain("edited-by-fake-editor");
  });

  test("--auto skips editor invocation entirely", () => {
    const repo = makeRepo("atomic-auto");
    const sentinel = join(repo, "editor-was-called");
    const editor = writeFakeEditor(
      repo,
      `touch "${sentinel}"\nprintf "\\nshould-not-appear\\n" >> "$1"`,
    );
    runGit(repo, ["config", "core.editor", editor]);

    writeRepoFile(repo, "y.txt", "y\n");
    runAtomic(repo, "feat: clean", ["y.txt"], [], { auto: true });

    const msg = runGit(repo, ["log", "-1", "--pretty=%B"]).trim();
    expect(msg).toBe("feat: clean");
    expect(existsSync(sentinel)).toBe(false);
  });

  test("--signoff appends Signed-off-by trailer", () => {
    const repo = makeRepo("atomic-signoff");
    runGit(repo, ["config", "user.name", "Test User"]);
    runGit(repo, ["config", "user.email", "test@example.com"]);

    writeRepoFile(repo, "x.txt", "x\n");
    runAtomic(repo, "feat: signed", ["x.txt"], [], { auto: true, extraArgs: ["-s"] });

    const msg = runGit(repo, ["log", "-1", "--pretty=%B"]);
    expect(msg).toContain("feat: signed");
    expect(msg).toContain("Signed-off-by: Test User <test@example.com>");
  });

  test("--no-verify accepted as no-op (plumbing flow never invokes hooks)", () => {
    const repo = makeRepo("atomic-no-verify");
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho 'hook should never fire' >&2\nexit 1\n");
    chmodSync(hook, 0o755);

    writeRepoFile(repo, "x.txt", "x\n");
    runAtomic(repo, "chore: hook bypass", ["x.txt"], [], {
      auto: true,
      extraArgs: ["--no-verify"],
    });

    expect(runGit(repo, ["log", "-1", "--pretty=%s"])).toBe("chore: hook bypass");
  });

  test("--no-edit runs pre-commit hooks and commits without opening an editor", () => {
    const repo = makeRepo("atomic-no-edit-hooks");
    const hookRan = join(repo, "hook-ran");
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, `#!/bin/sh\ntouch "${hookRan}"\nexit 0\n`);
    chmodSync(hook, 0o755);
    const editorCalled = join(repo, "editor-was-called");
    const editor = writeFakeEditor(repo, `touch "${editorCalled}"`);
    runGit(repo, ["config", "core.editor", editor]);

    writeRepoFile(repo, "x.txt", "x\n");
    runAtomic(repo, "feat: no-edit", ["x.txt"], [], { extraArgs: ["--no-edit"] });

    expect(runGit(repo, ["log", "-1", "--pretty=%s"])).toBe("feat: no-edit");
    expect(runGit(repo, ["show", "HEAD:x.txt"])).toBe("x");
    expect(existsSync(hookRan)).toBe(true);
    expect(existsSync(editorCalled)).toBe(false);
  });

  test("--no-edit aborts the commit when a pre-commit hook fails", () => {
    const repo = makeRepo("atomic-no-edit-hook-fail");
    const hook = join(repo, ".git", "hooks", "pre-commit");
    writeFileSync(hook, "#!/bin/sh\nexit 1\n");
    chmodSync(hook, 0o755);

    writeRepoFile(repo, "x.txt", "x\n");
    let threw = false;
    try {
      runAtomic(repo, "feat: should be blocked", ["x.txt"], [], {
        extraArgs: ["--no-edit"],
      });
    } catch {
      threw = true;
    }
    expect(threw).toBe(true);
    expect(runGit(repo, ["log", "--oneline"]).split("\n")).toHaveLength(1);
  });

  test("--auto and --no-edit are mutually exclusive", () => {
    const repo = makeRepo("atomic-mutually-exclusive");
    writeRepoFile(repo, "x.txt", "x\n");

    let threw = false;
    try {
      runAtomic(repo, "feat: nope", ["x.txt"], [], {
        auto: true,
        extraArgs: ["--no-edit"],
      });
    } catch (err) {
      threw = true;
      const stderr = (err as { stderr?: Buffer | string }).stderr?.toString() ?? "";
      expect(stderr).toContain("mutually exclusive");
    }
    expect(threw).toBe(true);
    expect(runGit(repo, ["log", "--oneline"]).split("\n")).toHaveLength(1);
  });

  test("refuses to commit while a merge is in progress", () => {
    const repo = makeRepo("atomic-merge");
    const base = runGit(repo, ["rev-parse", "HEAD"]);
    writeRepoFile(repo, "merged.txt", "from branch\n");
    runAtomic(repo, "feat: branch work", ["merged.txt"], [], { auto: true });
    const branch = runGit(repo, ["rev-parse", "HEAD"]);
    runGit(repo, ["reset", "--hard", base]);
    runGit(repo, ["merge", "--no-ff", "--no-commit", branch]);
    writeRepoFile(repo, "tracked.txt", "resolved\n");

    expect(() => runAtomic(repo, "fix: resolve", ["tracked.txt"], [], { auto: true })).toThrow("a merge is in progress");

    expect(runGit(repo, ["rev-parse", "HEAD"])).toBe(base);
    expect(runGit(repo, ["diff", "--cached", "--name-only"])).toBe("merged.txt");
  });

  test("--author overrides commit author", () => {
    const repo = makeRepo("atomic-author");
    writeRepoFile(repo, "x.txt", "x\n");

    runAtomic(repo, "feat: with author", ["x.txt"], [], {
      auto: true,
      extraArgs: ["--author", "Alice <alice@example.org>"],
    });

    expect(runGit(repo, ["log", "-1", "--pretty=%an <%ae>"])).toBe("Alice <alice@example.org>");
  });

  test("--allow-empty-message lets the editor return an empty string", () => {
    const repo = makeRepo("atomic-allow-empty");
    const editor = writeFakeEditor(repo, ': > "$1"');
    runGit(repo, ["config", "core.editor", editor]);

    writeRepoFile(repo, "x.txt", "x\n");
    runAtomic(repo, "feat: this gets erased", ["x.txt"], [], {
      extraArgs: ["--edit", "--allow-empty-message"],
    });

    const msg = runGit(repo, ["log", "-1", "--pretty=%B"]).replace(/\s/g, "");
    expect(msg).toBe("");
  });

  test("rejects unsupported flags rather than silently passing them through", () => {
    const repo = makeRepo("atomic-bad-flag");
    writeRepoFile(repo, "x.txt", "x\n");

    let threw = false;
    try {
      runAtomic(repo, "feat: nope", ["x.txt"], [], {
        auto: true,
        extraArgs: ["--this-flag-does-not-exist"],
      });
    } catch (err) {
      threw = true;
      const stderr = (err as { stderr?: Buffer | string }).stderr?.toString() ?? "";
      expect(stderr).toContain("unsupported flag");
      expect(stderr).toContain("--this-flag-does-not-exist");
    }
    expect(threw).toBe(true);
    expect(runGit(repo, ["log", "--oneline"]).split("\n")).toHaveLength(1);
  });

  describe.each(["--auto", "--no-edit"])("%s and added code comments", (mode) => {
    function commit(files: Record<string, string>, { flags = [], base = {} }: { flags?: string[]; base?: Record<string, string> } = {}) {
      const repo = makeRepo("atomic-comments");
      for (const [name, content] of Object.entries(base)) writeRepoFile(repo, name, content);
      if (Object.keys(base).length > 0) {
        runGit(repo, ["add", "--", ...Object.keys(base)]);
        runGit(repo, ["commit", "-m", "chore: base"]);
      }
      const head = runGit(repo, ["rev-parse", "HEAD"]);
      for (const [name, content] of Object.entries(files)) writeRepoFile(repo, name, content);
      return { repo, head, ...attempt(repo, Object.keys(files), [], flags) };
    }

    function attempt(repo: string, files: string[], patches: string[], flags: string[] = []) {
      try {
        runAtomic(repo, "feat: change", files, patches, { extraArgs: [mode, ...flags] });
        return { code: 0, stderr: "" };
      } catch (err) {
        const { status, stderr } = err as { status: number; stderr: string };
        return { code: status, stderr };
      }
    }

    test("a whole-line comment is refused with its place and no commit", () => {
      const { repo, head, code, stderr } = commit({ "a.ts": "const a = 1\n// sets b\nconst b = 2\n" });

      expect(stderr).toBe(
        "git-flow: the diff adds whole-line code comments:\n  a.ts:2: // sets b\nRemove only the ones you wrote without being asked.\nIf the others are the user's, requested, generated, or not comments at all, repeat with --allow-comments\n",
      );
      expect(code).toBe(2);
      expect(runGit(repo, ["rev-parse", "HEAD"])).toBe(head);
      expect(runGit(repo, ["ls-files", "--others", "--cached"])).toBe("a.ts\ntracked.txt");
      expect(new Bun.Glob("idx-atomic.*").scanSync({ cwd: join(repo, ".git") }).next().done).toBe(true);
    });

    test.each([
      ["a.ts", "/**\n * Adds.\n */\n", [1, 2, 3]],
      ["a.tsx", "<b>\n  {/* title */}\n</b>\n", [2]],
      ["a.py", "x = 1\n# next\n", [2]],
      ["a.sql", "-- rows\nselect\n  *\nfrom t\n", [1]],
      ["a.lua", "-- rows\n", [1]],
      ["a.vue", "<!-- head -->\n<b />\n", [1]],
      ["my file.test.ts", "// case\n", [1]],
      ["b.ts", "/** Adds. */\n/** @type {A} the config */\n/** @param {A} a */\n// reference path=a\n", [1, 2, 3, 4]],
      ["c.ts", "/**\n * @type {A}\n */\n", [1, 2, 3]],
      ["d.ts", "/**\n * {@link x}\n * { id: 1 }\n */\n", [1, 2, 3, 4]],
      ["a.css", "/*\n * {@link x}\n * Resets { margin }\n */\n", [1, 2, 3, 4]],
    ])("%s comment lines are recognised", (name, content, lines) => {
      const { stderr } = commit({ [name]: content });

      expect([...stderr.matchAll(/^  (.+?):(\d+): /gm)].map((match) => [match[1], Number(match[2])])).toEqual(
        lines.map((line) => [name, line]),
      );
    });

    test.each([
      ["a trailing comment", { "a.ts": "const a = 1 // one\n/* x */ run()\n" }],
      ["a shebang", { "a.sh": "#!/usr/bin/env bash\necho\n" }],
      ["a tool directive", { "a.ts": "// eslint-disable-next-line no-console\n// @ts-expect-error\n// oxfmt-ignore\n// SPDX-License-Identifier: MIT\n", "a.sh": "# shellcheck disable=SC2016\n" }],
      ["a reference directive", { "a.ts": '/// <reference types="bun" />\n/// <reference path="./b.d.ts" />\n/// <reference lib="dom" />\n' }],
      ["a one-line type annotation", { "a.js": "/** @type {import('a').B<{ c: 1 }>} */\n/** @satisfies {A} */\n" }],
      ["a jsx pragma", { "a.tsx": "/** @jsx h */\n/* @jsxImportSource preact */\n/** @jsxRuntime classic @jsxFrag Fragment */\n" }],
      ["a test environment", { "a.ts": "// @vitest-environment jsdom\n/** @jest-environment node */\n" }],
      ["a formatter or tools directive", { "a.py": "# ruff: noqa: E501\n# fmt: off\n", "Package.swift": "// swift-tools-version:5.9\n" }],
      ["a css universal selector", { "a.css": "* {\n  margin: 0;\n}\n" }],
      ["a one-line css rule", { "a.css": "* { box-sizing: border-box; }\n* + * { margin: 0 }\n", "a.vue": "<style>\n* { margin: 0; }\n</style>\n" }],
      ["markdown, data and unknown files", { "a.md": "# Title\n", "a.yaml": "# note\n", Makefile: "# note\n" }],
      ["generated and vendored files", { ".gitattributes": "a.ts linguist-generated\nb.ts linguist-vendored=true\n", "a.ts": "// made\n", "b.ts": "// copied\n" }],
    ])("%s is allowed", (_, files) => {
      expect(commit(files as Record<string, string>)).toMatchObject({ code: 0, stderr: "" });
    });

    test("a comment moved to another file and re-indented is allowed", () => {
      const base = { "a.sql": "-- keep\nselect 1;\n", "b.sql": "select 2;\n" };

      expect(commit({ "a.sql": "select 1;\n", "b.sql": "select 2;\n  -- keep\n" }, { base }).code).toBe(0);
    });

    test("--allow-comments commits the comment", () => {
      const { repo, code } = commit({ "a.ts": "// why\n" }, { flags: ["--allow-comments"] });

      expect(code).toBe(0);
      expect(runGit(repo, ["show", "HEAD:a.ts"])).toBe("// why");
    });

    test("a comment that comes from a patch is refused", () => {
      const { repo } = commit({ "a.ts": "const a = 1\n" });
      const head = runGit(repo, ["rev-parse", "HEAD"]);
      writeRepoFile(repo, "a.ts", "const a = 1\n// from a patch\n");
      const patch = join(repo, "p.patch");
      writeFileSync(patch, `${runGit(repo, ["diff", "a.ts"])}\n`);

      const { code, stderr } = attempt(repo, [], [patch]);

      expect(code).toBe(2);
      expect(stderr).toContain("  a.ts:2: // from a patch\n");
      expect(runGit(repo, ["rev-parse", "HEAD"])).toBe(head);
    });
  });

  test("--edit leaves added comments to the user", () => {
    const repo = makeRepo("atomic-edit-comments");
    writeRepoFile(repo, "a.ts", "// why\n");

    runAtomic(repo, "feat: comment", ["a.ts"], [], { extraArgs: ["--edit"] });

    expect(runGit(repo, ["show", "HEAD:a.ts"])).toBe("// why");
  });

  test("parallel kitten/passport scenario lands both commits with correct attribution", async () => {
    for (let iter = 0; iter < 10; iter++) {
      const repo = makeRepo(`atomic-parallel-${iter}`);
      writeRepoFile(repo, "kitten.txt", "kitten payload\n");
      writeRepoFile(repo, "passport.txt", "passport payload\n");

      const kittenP = new Promise<void>((resolveK, rejectK) => {
        setTimeout(() => {
          try {
            runAtomic(repo, "docs(kitten): add kitten payload", ["kitten.txt"], [], {
              auto: true,
            });
            resolveK();
          } catch (e) {
            rejectK(e);
          }
        }, 0);
      });
      const passportP = new Promise<void>((resolveP, rejectP) => {
        setTimeout(() => {
          try {
            runAtomic(repo, "docs(passport): add passport payload", ["passport.txt"], [], {
              auto: true,
            });
            resolveP();
          } catch (e) {
            rejectP(e);
          }
        }, 0);
      });
      await Promise.all([kittenP, passportP]);

      const log = runGit(repo, ["log", "--pretty=%s"]).split("\n").sort();
      expect(log).toEqual([
        "chore: init",
        "docs(kitten): add kitten payload",
        "docs(passport): add passport payload",
      ]);
      expect(runGit(repo, ["show", "HEAD:kitten.txt"])).toBe("kitten payload");
      expect(runGit(repo, ["show", "HEAD:passport.txt"])).toBe("passport payload");

      for (const sha of runGit(repo, ["log", "--pretty=%H", "-2"]).split("\n")) {
        const subj = runGit(repo, ["log", "-1", "--pretty=%s", sha]);
        const files = runGit(repo, ["show", "--name-only", "--pretty=", sha])
          .split("\n")
          .filter(Boolean);
        if (subj.includes("kitten")) {
          expect(files).toEqual(["kitten.txt"]);
        } else if (subj.includes("passport")) {
          expect(files).toEqual(["passport.txt"]);
        }
      }
    }
  }, 30_000);
});
