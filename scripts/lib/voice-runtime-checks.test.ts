// @effect-diagnostics nodeBuiltinImport:off - builds package trees on disk.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  findMissingPhononAssets,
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
  vi.unstubAllGlobals();
  for (const root of roots.splice(0)) NodeFS.rmSync(root, { recursive: true, force: true });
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

  const pinned = {
    url: "https://example.invalid/pinned.bin",
    filename: "pinned.bin",
    size: 6,
    sha256: "3fab5c181bd28a09b64397df76ae2bfaf1eac182979b5fdb7a342858004f36af",
  };

  it("returns a local file that matches the pin as an absolute path", async () => {
    const root = tempRoot();
    const local = NodePath.join(root, "pinned.bin");
    NodeFS.writeFileSync(local, "pinned");
    const cache = NodePath.join(root, "cache");
    expect(await provisionVerifiedFile(pinned, local, cache)).toBe(local);
    // Packaged probes run from another directory, so a relative override must not reach them.
    const relative = NodePath.relative(process.cwd(), local);
    expect(await provisionVerifiedFile(pinned, relative, cache)).toBe(local);
  });

  // The fake fetch holds the second download open until the first has published the file.
  it("lets concurrent downloads of the same file both succeed", async () => {
    const cache = NodePath.join(tempRoot(), "cache");
    let followerPulled!: () => void;
    const followerStarted = new Promise<void>((resolve) => (followerPulled = resolve));
    let firstSettled!: Promise<unknown>;
    let calls = 0;
    vi.stubGlobal("fetch", async () => {
      const leader = calls++ === 0;
      return new Response(
        new ReadableStream({
          async pull(controller) {
            if (leader) await followerStarted;
            else {
              followerPulled();
              await firstSettled;
            }
            controller.enqueue(new TextEncoder().encode("pinned"));
            controller.close();
          },
        }),
      );
    });
    const downloads = [0, 1].map(() => provisionVerifiedFile(pinned, undefined, cache));
    firstSettled = Promise.race(downloads.map((download) => download.catch(() => undefined)));
    expect(await Promise.all(downloads)).toEqual([
      NodePath.join(cache, "pinned.bin"),
      NodePath.join(cache, "pinned.bin"),
    ]);
    expect(NodeFS.readdirSync(cache)).toEqual(["pinned.bin"]);
  });

  it("leaves nothing in the cache when a download does not match the pin", async () => {
    const cache = NodePath.join(tempRoot(), "cache");
    vi.stubGlobal("fetch", async () => new Response("tamper"));
    await expect(provisionVerifiedFile(pinned, undefined, cache)).rejects.toThrow(
      "does not match its pinned size and SHA-256",
    );
    expect(NodeFS.readdirSync(cache)).toEqual([]);
  });
});
