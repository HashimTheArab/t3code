// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - plain async so the plain-Node launch check shares it.
/** Inputs and structural checks that prove packaged builds ship working voice runtimes. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import * as Schema from "effect/Schema";

import { PHONON_VOICE, SMART_TURN } from "@t3tools/shared/speech";

export interface VerifiedFile {
  readonly url: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
}

const huggingFaceFile = (file: {
  readonly id: string;
  readonly revision: string;
  readonly filename: string;
  readonly path?: string;
  readonly size: number;
  readonly sha256: string;
}): VerifiedFile => ({
  url: `https://huggingface.co/${file.id}/resolve/${file.revision}/${file.path ?? file.filename}`,
  filename: file.filename,
  size: file.size,
  sha256: file.sha256,
});

export const SMART_TURN_PROBE_MODEL = huggingFaceFile(SMART_TURN);
/** In the order the Phonon worker's `init` takes them. */
export const PHONON_PROBE_FILES = PHONON_VOICE.files.map(huggingFaceFile);

const fileMatches = async (filePath: string, file: VerifiedFile) => {
  const stat = await NodeFSP.stat(filePath).catch(() => null);
  if (stat?.isFile() !== true || stat.size !== file.size) return false;
  const hash = NodeCrypto.createHash("sha256");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(filePath), hash);
  return hash.digest("hex") === file.sha256;
};

/**
 * Returns a local copy of `file` verified by size and SHA-256: `localPath` when given, otherwise a
 * download into `cacheDir`, reused while it still verifies. Callers then read only the local file.
 */
export async function provisionVerifiedFile(
  file: VerifiedFile,
  localPath: string | undefined,
  cacheDir: string,
): Promise<string> {
  if (localPath) {
    if (!(await fileMatches(localPath, file)))
      throw new Error(`${localPath} is not ${file.filename} (${file.size} bytes, ${file.sha256}).`);
    return localPath;
  }
  const target = NodePath.join(cacheDir, file.filename);
  if (await fileMatches(target, file)) return target;
  await NodeFSP.mkdir(cacheDir, { recursive: true });
  const response = await fetch(file.url);
  if (!response.ok || response.body === null)
    throw new Error(`Downloading ${file.url} failed (${response.status}).`);
  const partial = `${target}.partial`;
  await NodeStreamPromises.pipeline(response.body, NodeFS.createWriteStream(partial));
  if (!(await fileMatches(partial, file)))
    throw new Error(`${file.url} does not match its pinned size and SHA-256.`);
  await NodeFSP.rename(partial, target);
  return target;
}

const probeCacheDir = () => NodePath.join(NodeOS.tmpdir(), "t3code-voice-probe");

/** The pinned Smart Turn weights: `T3CODE_SMART_TURN_PROBE_MODEL` when set, else downloaded once. */
export const provisionSmartTurnProbeModel = () =>
  provisionVerifiedFile(
    SMART_TURN_PROBE_MODEL,
    process.env.T3CODE_SMART_TURN_PROBE_MODEL,
    probeCacheDir(),
  );

/** The pinned Phonon release: files from `T3CODE_PHONON_PROBE_DIR` when set, else downloaded once. */
export const provisionPhononProbeFiles = () => {
  const dir = process.env.T3CODE_PHONON_PROBE_DIR;
  return Promise.all(
    PHONON_PROBE_FILES.map((file) =>
      provisionVerifiedFile(file, dir && NodePath.join(dir, file.filename), probeCacheDir()),
    ),
  );
};

const PackageManifest = Schema.Struct({
  dependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});
const decodeManifest = Schema.decodeUnknownSync(Schema.fromJsonString(PackageManifest));

const exists = (filePath: string) =>
  NodeFSP.stat(filePath).then(
    () => true,
    () => false,
  );

/**
 * Returns every `parent -> dependency` of `packages`' declared runtime closure that Node's lookup
 * from `root` cannot find inside `root` (a bare name when a root package itself is missing).
 */
export async function findMissingRuntimeDependencies(
  root: string,
  packages: ReadonlyArray<string>,
): Promise<ReadonlyArray<string>> {
  const top = await NodeFSP.realpath(root);
  const inside = (candidate: string) => {
    const relative = NodePath.relative(top, candidate);
    return !relative.startsWith("..") && !NodePath.isAbsolute(relative);
  };
  const resolve = async (from: string, name: string) => {
    for (let dir = from; ; dir = NodePath.dirname(dir)) {
      if (NodePath.basename(dir) !== "node_modules") {
        const candidate = NodePath.join(dir, "node_modules", name);
        if (await exists(NodePath.join(candidate, "package.json"))) {
          const real = await NodeFSP.realpath(candidate);
          return inside(real) ? real : undefined;
        }
      }
      if (dir === top) return undefined;
    }
  };
  const missing: string[] = [];
  const seen = new Set<string>();
  const visit = async (from: string, name: string, parent: string | undefined) => {
    const found = await resolve(from, name);
    if (found === undefined) {
      missing.push(parent === undefined ? name : `${parent} -> ${name}`);
      return;
    }
    if (seen.has(found)) return;
    seen.add(found);
    const manifest = decodeManifest(
      await NodeFSP.readFile(NodePath.join(found, "package.json"), "utf8"),
    );
    for (const dependency of Object.keys(manifest.dependencies ?? {})) {
      await visit(found, dependency, name);
    }
  };
  for (const name of packages) await visit(top, name, undefined);
  return missing;
}

/**
 * The Phonon worker chunks among a built client's asset `names` and the `.wasm` modules each loads,
 * read through `read` so a packaged archive can be inspected without extracting it.
 */
export async function readPhononAssets(
  names: ReadonlyArray<string>,
  read: (name: string) => Promise<string | undefined>,
) {
  return Promise.all(
    names
      .filter((name) => /^phonon\.worker-[\w-]+\.js$/.test(name))
      .map(async (worker) => {
        const source = (await read(worker)) ?? "";
        const chunks = [...source.matchAll(/["'`]\.\/([\w.-]+\.js)["'`]/g)].map(
          (match) => match[1]!,
        );
        const wasm = new Set<string>();
        for (const chunk of chunks) {
          for (const match of ((await read(chunk)) ?? "").matchAll(
            /["'`]\/assets\/([\w.-]+\.wasm)["'`]/g,
          ))
            wasm.add(match[1]!);
        }
        return { worker, chunks, wasm: [...wasm].sort() };
      }),
  );
}

/** Returns what a built client's `assets` lacks of Phonon: its worker, its chunks, both `.wasm` variants. */
export async function findMissingPhononAssets(assetsDir: string): Promise<ReadonlyArray<string>> {
  const names = await NodeFSP.readdir(assetsDir).catch((): string[] => []);
  const workers = await readPhononAssets(names, (name) =>
    NodeFSP.readFile(NodePath.join(assetsDir, name), "utf8").catch(() => undefined),
  );
  if (workers.length === 0) return ["phonon.worker-*.js"];
  const missing: string[] = [];
  for (const { worker, chunks, wasm } of workers) {
    for (const file of [...chunks, ...wasm]) {
      if (!names.includes(file)) missing.push(file);
    }
    if (wasm.length < 2) missing.push(`both SIMD .wasm variants named by ${worker}`);
  }
  return missing;
}
