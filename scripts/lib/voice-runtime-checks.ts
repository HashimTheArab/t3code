// @effect-diagnostics nodeBuiltinImport:off globalFetch:off - plain async helpers shared by the bundled verify scripts.
/** Inputs and structural checks that prove packaged builds ship working voice runtimes. */
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeStreamPromises from "node:stream/promises";

import { SMART_TURN } from "@t3tools/shared/speech";

export interface VerifiedFile {
  readonly url: string;
  readonly filename: string;
  readonly size: number;
  readonly sha256: string;
}

export const SMART_TURN_PROBE_MODEL: VerifiedFile = {
  url: `https://huggingface.co/${SMART_TURN.id}/resolve/${SMART_TURN.revision}/${SMART_TURN.filename}`,
  filename: SMART_TURN.filename,
  size: SMART_TURN.size,
  sha256: SMART_TURN.sha256,
};

const fileMatches = async (filePath: string, file: VerifiedFile) => {
  const stat = await NodeFSP.stat(filePath).catch(() => null);
  if (stat?.isFile() !== true || stat.size !== file.size) return false;
  const hash = NodeCrypto.createHash("sha256");
  await NodeStreamPromises.pipeline(NodeFS.createReadStream(filePath), hash);
  return hash.digest("hex") === file.sha256;
};

/**
 * Returns an absolute path to a local copy of `file` verified by size and SHA-256: `localPath` when
 * given, otherwise a download into `cacheDir`, reused while it still verifies.
 */
export async function provisionVerifiedFile(
  file: VerifiedFile,
  localPath: string | undefined,
  cacheDir: string,
): Promise<string> {
  if (localPath) {
    const absolute = NodePath.resolve(localPath);
    if (!(await fileMatches(absolute, file)))
      throw new Error(`${absolute} is not ${file.filename} (${file.size} bytes, ${file.sha256}).`);
    return absolute;
  }
  const target = NodePath.join(cacheDir, file.filename);
  if (await fileMatches(target, file)) return target;
  await NodeFSP.mkdir(cacheDir, { recursive: true });
  // Concurrent builds share the cache, so each downloads into its own directory and renames.
  const scratch = await NodeFSP.mkdtemp(NodePath.join(cacheDir, `${file.filename}-`));
  try {
    const response = await fetch(file.url);
    if (!response.ok || response.body === null)
      throw new Error(`Downloading ${file.url} failed (${response.status}).`);
    const download = NodePath.join(scratch, file.filename);
    await NodeStreamPromises.pipeline(response.body, NodeFS.createWriteStream(download));
    if (!(await fileMatches(download, file)))
      throw new Error(`${file.url} does not match its pinned size and SHA-256.`);
    await NodeFSP.rename(download, target);
    return target;
  } finally {
    await NodeFSP.rm(scratch, { recursive: true, force: true });
  }
}

/** The pinned Smart Turn weights: `T3CODE_SMART_TURN_PROBE_MODEL` when set, else downloaded once. */
export const provisionSmartTurnProbeModel = () =>
  provisionVerifiedFile(
    SMART_TURN_PROBE_MODEL,
    process.env.T3CODE_SMART_TURN_PROBE_MODEL,
    NodePath.join(NodeOS.tmpdir(), "t3code-voice-probe"),
  );

const isInside = (root: string, candidate: string) => {
  const relative = NodePath.relative(root, candidate);
  return !relative.startsWith("..") && !NodePath.isAbsolute(relative);
};

/**
 * Returns the probability a `__smart-turn-probe` run printed, or undefined unless the ONNX Runtime
 * entry it reports lies inside `root` (compared resolved, as the probe reports it).
 */
export async function smartTurnProbeScore(stdout: string, root: string) {
  const [, probability, entry] = /^smart-turn-probe (\S+) (.+)$/m.exec(stdout) ?? [];
  if (!entry || !isInside(await NodeFSP.realpath(root), entry)) return undefined;
  return probability;
}

/** Returns what a built client's `assets` lacks of Phonon: its worker, its chunks, both `.wasm` variants. */
export async function findMissingPhononAssets(assetsDir: string) {
  const names = await NodeFSP.readdir(assetsDir).catch((): string[] => []);
  const read = (name: string) =>
    NodeFSP.readFile(NodePath.join(assetsDir, name), "utf8").catch(() => "");
  const workers = names.filter((name) => /^phonon\.worker-[\w-]+\.js$/.test(name));
  if (workers.length === 0) return ["phonon.worker-*.js"];
  const missing: string[] = [];
  for (const worker of workers) {
    const chunks = [...(await read(worker)).matchAll(/["'`]\.\/([\w.-]+\.js)["'`]/g)].map(
      (match) => match[1]!,
    );
    const wasm = new Set<string>();
    for (const chunk of chunks) {
      for (const match of (await read(chunk)).matchAll(/["'`]\/assets\/([\w.-]+\.wasm)["'`]/g))
        wasm.add(match[1]!);
    }
    for (const file of [...chunks, ...wasm]) {
      if (!names.includes(file)) missing.push(file);
    }
    if (wasm.size < 2) missing.push(`both SIMD .wasm variants named by ${worker}`);
  }
  return missing;
}
