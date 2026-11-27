// @effect-diagnostics nodeBuiltinImport:off - builds package trees on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it } from "vite-plus/test";

import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

import {
  findMissingPhononAssets,
  findMissingRuntimeDependencies,
  provisionVerifiedFile,
  SMART_TURN_PROBE_MODEL,
} from "./voice-runtime-checks.ts";

const roots: string[] = [];
const tempRoot = () => {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-voice-checks-"));
  roots.push(root);
  return root;
};
afterEach(() => {
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
});

const writePackage = (dir: string, dependencies: Record<string, string> = {}) => {
  NodeFS.mkdirSync(dir, { recursive: true });
  NodeFS.writeFileSync(NodePath.join(dir, "package.json"), JSON.stringify({ dependencies }));
};

// pnpm's layout: each package's dependencies are siblings in its virtual-store node_modules.
const pnpmTree = (withLong: boolean) => {
  const root = tempRoot();
  const store = NodePath.join(root, "node_modules/.pnpm/onnxruntime-web@1/node_modules");
  writePackage(NodePath.join(store, "onnxruntime-web"), { "onnxruntime-common": "1", long: "5" });
  writePackage(
    NodePath.join(root, "node_modules/.pnpm/onnxruntime-common@1/node_modules/onnxruntime-common"),
  );
  NodeFS.symlinkSync(
    "../../onnxruntime-common@1/node_modules/onnxruntime-common",
    NodePath.join(store, "onnxruntime-common"),
    "junction",
  );
  if (withLong) writePackage(NodePath.join(store, "long"));
  NodeFS.symlinkSync(
    ".pnpm/onnxruntime-web@1/node_modules/onnxruntime-web",
    NodePath.join(root, "node_modules/onnxruntime-web"),
    "junction",
  );
  return root;
};

describe("findMissingRuntimeDependencies", () => {
  it.skipIf(!symlinksSupported)(
    "reports a declared dependency that the packaged tree lacks, though inference never imports it",
    async () => {
      expect(await findMissingRuntimeDependencies(pnpmTree(false), ["onnxruntime-web"])).toEqual([
        "onnxruntime-web -> long",
      ]);
      expect(await findMissingRuntimeDependencies(pnpmTree(true), ["onnxruntime-web"])).toEqual([]);
    },
  );

  it("resolves hoisted dependencies and reports a missing root package by name", async () => {
    const root = tempRoot();
    writePackage(NodePath.join(root, "node_modules/onnxruntime-web"), { protobufjs: "7" });
    writePackage(NodePath.join(root, "node_modules/protobufjs"), { "@protobufjs/float": "1" });
    writePackage(NodePath.join(root, "node_modules/@protobufjs/float"));
    expect(
      await findMissingRuntimeDependencies(root, ["onnxruntime-web", "transcribe-cpp"]),
    ).toEqual(["transcribe-cpp"]);
  });

  it("does not let a package above the packaged tree satisfy a dependency", async () => {
    const outer = tempRoot();
    writePackage(NodePath.join(outer, "node_modules/long"));
    const root = NodePath.join(outer, "app");
    writePackage(NodePath.join(root, "node_modules/onnxruntime-web"), { long: "5" });
    expect(await findMissingRuntimeDependencies(root, ["onnxruntime-web"])).toEqual([
      "onnxruntime-web -> long",
    ]);
  });
});

describe("findMissingPhononAssets", () => {
  const client = (wasm: readonly string[]) => {
    const assets = NodePath.join(tempRoot(), "assets");
    NodeFS.mkdirSync(assets);
    NodeFS.writeFileSync(
      NodePath.join(assets, "phonon.worker-A1.js"),
      "import(`./phonon_tts-B2.js`);r?import(`./phonon_tts_bg-C3.js`):import(`./phonon_tts_simd_bg-D4.js`)",
    );
    NodeFS.writeFileSync(NodePath.join(assets, "phonon_tts-B2.js"), "export default 1");
    NodeFS.writeFileSync(
      NodePath.join(assets, "phonon_tts_bg-C3.js"),
      "var e=`/assets/phonon_tts_bg-E5.wasm`;export{e as default};",
    );
    NodeFS.writeFileSync(
      NodePath.join(assets, "phonon_tts_simd_bg-D4.js"),
      "var e=`/assets/phonon_tts_simd_bg-F6.wasm`;export{e as default};",
    );
    for (const name of wasm) NodeFS.writeFileSync(NodePath.join(assets, name), "\0asm");
    return assets;
  };

  it("accepts a client with the worker, its chunks and both SIMD variants", async () => {
    const assets = client(["phonon_tts_bg-E5.wasm", "phonon_tts_simd_bg-F6.wasm"]);
    expect(await findMissingPhononAssets(assets)).toEqual([]);
  });

  it("reports a missing .wasm variant and a missing worker", async () => {
    expect(await findMissingPhononAssets(client(["phonon_tts_bg-E5.wasm"]))).toEqual([
      "phonon_tts_simd_bg-F6.wasm",
    ]);
    const empty = tempRoot();
    expect(await findMissingPhononAssets(empty)).toEqual(["phonon.worker-*.js"]);
  });
});

describe("provisionVerifiedFile", () => {
  it("refuses a local file whose size or SHA-256 differs from the pin", async () => {
    const root = tempRoot();
    const wrongSize = NodePath.join(root, "short.onnx");
    NodeFS.writeFileSync(wrongSize, "not a model");
    const wrongHash = NodePath.join(root, "same-size.onnx");
    NodeFS.writeFileSync(wrongHash, Buffer.alloc(SMART_TURN_PROBE_MODEL.size));
    for (const local of [wrongSize, wrongHash, NodePath.join(root, "missing.onnx")]) {
      await expect(
        provisionVerifiedFile(SMART_TURN_PROBE_MODEL, local, NodePath.join(root, "cache")),
      ).rejects.toThrow(SMART_TURN_PROBE_MODEL.sha256);
    }
  });

  it("returns a local file that matches the pin", async () => {
    const root = tempRoot();
    const local = NodePath.join(root, "pinned.bin");
    NodeFS.writeFileSync(local, "pinned");
    const file = {
      url: "https://example.invalid/pinned.bin",
      filename: "pinned.bin",
      size: 6,
      sha256: "3fab5c181bd28a09b64397df76ae2bfaf1eac182979b5fdb7a342858004f36af",
    };
    expect(await provisionVerifiedFile(file, local, NodePath.join(root, "cache"))).toBe(local);
  });
});
