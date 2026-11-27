import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import { ChildProcessSpawner } from "effect/process";

import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProjectStore from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import {
  deriveProjectTerms,
  exportedSymbol,
  PROJECT_TERMS_MAX,
  ProjectTerms,
  layer as projectTermsLayer,
} from "./projectTerms.ts";

const THREAD = ThreadId.make("thread-a");
const PROJECT = ProjectId.make("project-a");

describe("deriveProjectTerms", () => {
  it("keeps compound and rare names, and drops short, common, all-caps, numeric and secret ones", () => {
    const terms = deriveProjectTerms({
      paths: [
        "apps/client-runtime/src/useVoiceConversation.ts",
        "apps/server/src/speech/project_terms.py",
        "docs/Kubernetes.md",
        "src/settings/providers/running.ts",
        "README",
        "LICENSE.md",
        "build2024/deadbeef12/a1b2c3d4e5-cache/notes.txt",
        "keys/ghp_abcdefghijklmnopqr.txt",
      ],
      symbols: [{ path: "src/index.ts", name: "makeSpeechTextCorrector" }],
    });
    assert.deepStrictEqual([...terms].sort(), [
      "Kubernetes",
      "client-runtime",
      "makeSpeechTextCorrector",
      "project_terms",
      "useVoiceConversation",
    ]);
  });

  it("drops a whole source a secret shape touches before splitting it", () => {
    const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyIn0.c2lnbmF0dXJlLXZhbHVlcw";
    const terms = deriveProjectTerms({
      paths: [`authTokens/${jwt}.txt`, "src/sessionFixture.ts"],
      symbols: [{ path: `authTokens/${jwt}.ts`, name: "leakedHelper" }],
    });
    assert.deepStrictEqual(terms, ["sessionFixture"]);
  });

  it("caps the list, ranking by count, then depth, then name", () => {
    const paths = Array.from({ length: 250 }, (_, index) => `deep/dir/termName${index}`);
    const terms = deriveProjectTerms({
      paths: [...paths, "termName7", "zetaTerm", "alphaTerm", "deep/dir/termName3"],
      symbols: [{ path: "src/a.ts", name: "zetaTerm" }],
    });
    assert.strictEqual(terms.length, PROJECT_TERMS_MAX);
    // Seen twice: termName7 and zetaTerm at the root, termName3 deeper.
    assert.deepStrictEqual(terms.slice(0, 3), ["termName7", "zetaTerm", "termName3"]);
    assert.strictEqual(terms[3], "alphaTerm");
  });
});

describe("exportedSymbol", () => {
  it.each([
    ["src/a.ts", "export const useFoo", "useFoo"],
    ["src/a.tsx", "export default async function loadPanel", "loadPanel"],
    ["src/a.mjs", "export function* walkTree", "walkTree"],
    ["src/a.ts", "  export declare abstract class BaseRunner", "BaseRunner"],
    ["src/a.ts", "type GoShapedButLocal", null],
    ["tool/a.py", "def public_helper", "public_helper"],
    ["tool/a.py", "async def fetch_rows", "fetch_rows"],
    ["tool/a.py", "def _private_helper", null],
    ["cmd/a.go", "func (s *Server) ServeHTTP", "ServeHTTP"],
    ["cmd/a.go", "type Config", "Config"],
    ["cmd/a.go", "func helper", null],
    ["crate/a.rs", "pub fn run_all", "run_all"],
    ["crate/a.rs", "fn private_fn", null],
    ["notes.md", "export const nothing", null],
  ] as const)("%s: %s → %s", (path, match, name) => {
    assert.strictEqual(exportedSymbol(path, match), name);
  });
});

const layerTerms = (
  root: string,
  shell: { readonly worktreePath: string | null; readonly branch: string | null },
  vcs?: (real: VcsProcess.VcsProcess["Service"]) => VcsProcess.VcsProcess["Service"],
) =>
  projectTermsLayer.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.mock(ProjectionStore.ProjectionStoreV2)({
          getThreadShell: () => Effect.succeed({ projectId: PROJECT, ...shell } as never),
        }),
        Layer.mock(ProjectStore.ProjectStoreV2)({
          get: () => Effect.succeedSome({ workspaceRoot: root } as never),
        }),
        ServerSettings.layerTest({
          projectSettingsOverrides: {
            [PROJECT]: { speechProjectCustomWords: [{ term: "Phonon", aliases: [] }] },
          },
        }),
        vcs === undefined
          ? VcsProcess.layer
          : Layer.effect(VcsProcess.VcsProcess, VcsProcess.VcsProcess.pipe(Effect.map(vcs))).pipe(
              Layer.provide(VcsProcess.layer),
            ),
      ),
    ),
  );

// Built in the test's scope, so the service's background derivations outlive each call.
const build = <E, R>(layer: Layer.Layer<ProjectTerms, E, R>) =>
  Layer.build(layer).pipe(Effect.map((context) => Context.get(context, ProjectTerms)));

const git = (cwd: string, ...args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((vcs) =>
      vcs.run({ operation: "projectTerms.test.git", command: "git", cwd, args }),
    ),
    Effect.provide(VcsProcess.layer),
  );

/** A git workspace with one tracked, one untracked and one ignored source file. */
const workspace = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-project-terms-" });
  const write = (relative: string, text: string) =>
    fileSystem
      .makeDirectory(path.dirname(path.join(root, relative)), { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(path.join(root, relative), text)));
  yield* git(root, "init", "--quiet");
  yield* write(".gitignore", "ignoredDir/\n");
  yield* write("packages/voiceKit/trackedModule.ts", "export class TrackedRunner {}\n");
  yield* git(root, "add", ".");
  yield* write("src/untrackedModule.ts", "export function freshlyWrittenHelper() {}\n");
  yield* write("ignoredDir/hiddenModule.ts", "export const hiddenHelper = 1;\n");
  return { root, write };
});

describe("ProjectTerms", () => {
  it.effect(
    "a turn gets typed words and the branch at once, and the derived terms once settled",
    () =>
      Effect.gen(function* () {
        const { root } = yield* workspace;
        const terms = yield* build(
          layerTerms(root, { worktreePath: null, branch: "feature/voice-d1" }),
        );
        assert.deepStrictEqual(yield* terms.terms(THREAD), {
          workspace: root,
          terms: ["Phonon", "feature/voice-d1"],
        });
        yield* terms.settled(THREAD);
        const ready = (yield* terms.terms(THREAD)).terms;
        assert.deepStrictEqual(ready.slice(0, 2), ["Phonon", "feature/voice-d1"]);
        for (const term of [
          "TrackedRunner",
          "trackedModule",
          "voiceKit",
          "freshlyWrittenHelper",
          "untrackedModule",
        ]) {
          assert.include(ready, term);
        }
        assert.notInclude(ready, "hiddenHelper");
        assert.notInclude(ready, "hiddenModule");
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("a folder outside git gives the typed words only", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-project-terms-" });
      yield* fileSystem.writeFileString(`${root}/plainModule.ts`, "export const plainThing = 1;\n");
      const terms = yield* build(layerTerms(root, { worktreePath: null, branch: null }));
      yield* terms.terms(THREAD);
      yield* terms.settled(THREAD);
      assert.deepStrictEqual((yield* terms.terms(THREAD)).terms, ["Phonon"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("scans are bounded, one at a time, and truncated output keeps its whole records", () =>
    Effect.gen(function* () {
      const { root } = yield* workspace;
      const seen: VcsProcess.VcsProcessInput[] = [];
      const truncated = (stdout: string): VcsProcess.VcsProcessOutput => ({
        exitCode: ChildProcessSpawner.ExitCode(0),
        stdout,
        stderr: "",
        stdoutTruncated: true,
        stderrTruncated: false,
      });
      const terms = yield* build(
        layerTerms(root, { worktreePath: null, branch: null }, (real) => ({
          run: (input) => {
            if (input.operation.startsWith("ProjectTerms.")) seen.push(input);
            if (input.args.includes("ls-files"))
              return Effect.succeed(truncated("src/wholeModule.ts\0src/cutModu"));
            if (input.args.includes("grep"))
              return Effect.succeed(
                truncated("src/a.ts\0export const wholeSymbol\nsrc/b.ts\0export const cutSymb"),
              );
            return real.run(input);
          },
        })),
      );
      yield* terms.terms(THREAD);
      yield* terms.settled(THREAD);
      const ready = (yield* terms.terms(THREAD)).terms;
      assert.deepStrictEqual([...ready].sort(), ["Phonon", "wholeModule", "wholeSymbol"]);
      assert.strictEqual(seen.length, 2);
      for (const input of seen) {
        assert.deepInclude(input, {
          timeoutMs: 10_000,
          maxOutputBytes: 1024 * 1024,
          outputMode: "truncate",
          concurrency: { key: "project-terms", limit: 1 },
        });
      }
      // POSIX ERE, which every Git build has, rather than PCRE.
      const grep = seen.find((input) => input.args.includes("grep"))!;
      assert.include(grep.args, "-E");
      assert.notInclude(grep.args, "-P");
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
