import type { ThreadId } from "@t3tools/contracts";
import { redact } from "@t3tools/shared/frontModelQuote";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { parseGitGrepRecords } from "../workspace/WorkspaceSearchIndex.ts";
import { isCommonWord } from "./customWords.ts";

export const PROJECT_TERMS_MAX = 200;

const TOKEN = /^[A-Za-z][A-Za-z0-9]*(?:[_-][A-Za-z0-9]+)*$/u;
const HEX = /^[0-9a-f]{8,}$/iu;

/** Whether one path segment or symbol is a name worth spelling out to the front model. */
function isProjectTerm(token: string): boolean {
  if (token.length < 3 || token.length > 40 || !TOKEN.test(token) || /\d{4,}/u.test(token)) {
    return false;
  }
  if (token.split(/[_-]/u).some((part) => /\d/u.test(part) && HEX.test(part))) return false;
  if (redact(token) !== token) return false;
  if (/[a-z][A-Z]/u.test(token) || /[_-]/u.test(token)) return true;
  return token.length >= 5 && token !== token.toUpperCase() && !isCommonWord(token);
}

/**
 * Names in a workspace, most frequent then shallowest first, at most `PROJECT_TERMS_MAX`. A
 * source a secret shape touches gives nothing, so no fragment of it survives the split.
 */
export function deriveProjectTerms(input: {
  readonly paths: ReadonlyArray<string>;
  readonly symbols: ReadonlyArray<{ readonly path: string; readonly name: string }>;
}): string[] {
  const seen = new Map<string, { count: number; depth: number }>();
  const add = (token: string, depth: number) => {
    if (!isProjectTerm(token)) return;
    const entry = seen.get(token);
    if (entry === undefined) seen.set(token, { count: 1, depth });
    else {
      entry.count += 1;
      entry.depth = Math.min(entry.depth, depth);
    }
  };
  for (const path of input.paths) {
    if (redact(path) !== path) continue;
    path.split("/").forEach((segment, depth) => {
      for (const token of segment.split(".")) add(token, depth);
    });
  }
  for (const { path, name } of input.symbols) {
    if (redact(path) === path && redact(name) === name) add(name, path.split("/").length - 1);
  }
  return [...seen]
    .sort(
      ([a, left], [b, right]) =>
        right.count - left.count || left.depth - right.depth || (a < b ? -1 : a > b ? 1 : 0),
    )
    .slice(0, PROJECT_TERMS_MAX)
    .map(([token]) => token);
}

// Public declarations only: `export` in JS/TS, no leading `_` in Python, an upper-case first
// letter in Go, `pub` in Rust. Git matches with POSIX ERE, so no build needs PCRE.
const LANGUAGES = [
  {
    globs: ["*.ts", "*.tsx", "*.mts", "*.cts", "*.js", "*.jsx", "*.mjs", "*.cjs"],
    grep: "^[[:space:]]*export[[:space:]]+(default[[:space:]]+)?(declare[[:space:]]+)?(abstract[[:space:]]+)?(async[[:space:]]+)?(function[*]?|class|const|let|var|type|interface|enum)[[:space:]]+[A-Za-z_$][A-Za-z0-9_$]*",
    name: /^\s*export\s+(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const|let|var|type|interface|enum)\s+([A-Za-z_$][\w$]*)$/u,
  },
  {
    globs: ["*.py"],
    grep: "^(async[[:space:]]+)?(def|class)[[:space:]]+[A-Za-z][A-Za-z0-9_]*",
    name: /^(?:async\s+)?(?:def|class)\s+([A-Za-z]\w*)$/u,
  },
  {
    globs: ["*.go"],
    grep: "^(func[[:space:]]+(\\([^)]*\\)[[:space:]]*)?|type[[:space:]]+)[A-Z][A-Za-z0-9_]*",
    name: /^(?:func\s+(?:\([^)]*\)\s*)?|type\s+)([A-Z]\w*)$/u,
  },
  {
    globs: ["*.rs"],
    grep: "^[[:space:]]*pub[[:space:]]+(async[[:space:]]+)?(fn|struct|enum|trait|type|const)[[:space:]]+[A-Za-z_][A-Za-z0-9_]*",
    name: /^\s*pub\s+(?:async\s+)?(?:fn|struct|enum|trait|type|const)\s+([A-Za-z_]\w*)$/u,
  },
] as const;

/** The public name in one `git grep -o` match, read by the rules of the file's language. */
export function exportedSymbol(path: string, match: string): string | null {
  const language = LANGUAGES.find(({ globs }) =>
    globs.some((glob) => path.endsWith(glob.slice(1))),
  );
  return language?.name.exec(match)?.[1] ?? null;
}

// One scan at a time across the server, each bounded, so cold scans never crowd foreground Git.
const SCAN = {
  timeoutMs: 10_000,
  maxOutputBytes: 1024 * 1024,
  outputMode: "truncate",
  appendTruncationMarker: false,
  allowNonZeroExit: true,
  concurrency: { key: "project-terms", limit: 1 },
} as const;
const GIT_CONFIG = [
  "-c",
  "core.quotePath=false",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "submodule.recurse=false",
];

/** What a front-model turn may name from the thread's project. */
export interface ProjectTermsSnapshot {
  readonly workspace: string | null; // the thread's cwd, which the derived terms come from
  readonly terms: ReadonlyArray<string>;
}

export class ProjectTerms extends Context.Service<
  ProjectTerms,
  {
    /**
     * The typed project words, the live branch and the derived terms already at hand; never
     * waits. A missing or expired derivation starts in the background for a later turn.
     */
    readonly terms: (threadId: ThreadId) => Effect.Effect<ProjectTermsSnapshot>;
    /** Waits for a derivation already started for the thread's workspace, starting none. */
    readonly settled: (threadId: ThreadId) => Effect.Effect<void>;
  }
>()("t3/speech/projectTerms") {}

const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const projects = yield* ProjectStore.ProjectStoreV2;
  const settingsService = yield* ServerSettings.ServerSettingsService;
  const vcs = yield* VcsProcess.VcsProcess;
  const scope = yield* Effect.scope;

  const git = (operation: string, cwd: string, args: ReadonlyArray<string>) =>
    vcs
      .run({ operation, command: "git", cwd, args: [...GIT_CONFIG, ...args], ...SCAN })
      .pipe(Effect.option);

  const listPaths = (cwd: string) =>
    git("ProjectTerms.listPaths", cwd, [
      "ls-files",
      "--cached",
      "--others",
      "--exclude-standard",
      "-z",
    ]).pipe(
      Effect.map((result) => {
        if (Option.isNone(result) || result.value.exitCode !== 0) return [];
        const paths = result.value.stdout.split("\0");
        // The last record is empty after a whole listing, or cut short by truncation.
        paths.pop();
        return paths;
      }),
    );

  const listSymbols = (cwd: string) =>
    git("ProjectTerms.listSymbols", cwd, [
      "-c",
      "grep.lineNumber=false",
      "-c",
      "grep.column=false",
      "-c",
      "grep.fullName=false",
      "grep",
      "--untracked",
      "--no-color",
      "-I",
      "-z",
      "-o",
      "-E",
      "-m",
      "100",
      ...LANGUAGES.flatMap(({ grep }) => ["-e", grep]),
      "--",
      ...LANGUAGES.flatMap(({ globs }) => globs),
    ]).pipe(
      Effect.map((result) => {
        if (Option.isNone(result) || result.value.exitCode !== 0) return [];
        return parseGitGrepRecords(result.value.stdout, 2, result.value.stdoutTruncated).flatMap(
          ([path = "", match = ""]) => {
            const name = exportedSymbol(path, match);
            return name === null ? [] : [{ path, name }];
          },
        );
      }),
    );

  const derived = yield* Cache.makeWith(
    (cwd: string) =>
      Effect.all({ paths: listPaths(cwd), symbols: listSymbols(cwd) }, { concurrency: 2 }).pipe(
        Effect.map(deriveProjectTerms),
      ),
    { capacity: 16, timeToLive: (exit) => (Exit.isSuccess(exit) ? "5 minutes" : 0) },
  );

  const locate = Effect.fnUntraced(function* (threadId: ThreadId) {
    const shell = yield* projections
      .getThreadShell(threadId)
      .pipe(Effect.orElseSucceed(() => null));
    if (shell === null) return null;
    const project = yield* projects
      .get(shell.projectId)
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(project)) return null;
    return {
      projectId: shell.projectId,
      cwd: shell.worktreePath ?? project.value.workspaceRoot,
      branch: shell.branch,
    };
  });

  const terms = Effect.fn("ProjectTerms.terms")(function* (threadId: ThreadId) {
    const located = yield* locate(threadId);
    if (located === null) return { workspace: null, terms: [] };
    const typed = yield* settingsService.getSettings.pipe(
      Effect.map((settings) =>
        resolveProjectSettings(settings, located.projectId).settings.speechProjectCustomWords.map(
          ({ term }) => term,
        ),
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
    const ready = yield* Cache.getSuccess(derived, located.cwd);
    // Concurrent misses share the one lookup the cache holds for the key.
    if (Option.isNone(ready)) {
      yield* Cache.get(derived, located.cwd).pipe(Effect.forkIn(scope, { startImmediately: true }));
    }
    // The branch is read live, so a replaced one never lingers beside its successor.
    const all = [
      ...typed,
      ...(located.branch === null ? [] : [located.branch]),
      ...Option.getOrElse(ready, (): ReadonlyArray<string> => []),
    ];
    return { workspace: located.cwd, terms: [...new Set(all)] };
  });

  const settled = Effect.fn("ProjectTerms.settled")(function* (threadId: ThreadId) {
    const located = yield* locate(threadId);
    if (located !== null) yield* Cache.getOption(derived, located.cwd);
  });

  return ProjectTerms.of({ terms, settled });
});

export const layer = Layer.effect(ProjectTerms, make);
