export async function requestMicrophone(
  microphoneId: string,
  signal?: AbortSignal,
  processing?: MediaTrackConstraints,
): Promise<MediaStream> {
  const constraints = {
    audio: microphoneId
      ? { deviceId: { exact: microphoneId }, ...processing }
      : (processing ?? true),
  };
  const open = async () => {
    let stream: MediaStream;
    try {
      stream = await navigator.mediaDevices.getUserMedia(constraints);
    } catch (error) {
      const name = typeof error === "object" && error !== null && "name" in error ? error.name : "";
      if (!microphoneId || (name !== "OverconstrainedError" && name !== "NotFoundError"))
        throw error;
      signal?.throwIfAborted();
      stream = await navigator.mediaDevices.getUserMedia({ audio: processing ?? true });
    }
    if (signal?.aborted) {
      stream.getTracks().forEach((track) => track.stop());
      signal.throwIfAborted();
    }
    return stream;
  };
  try {
    return await open();
  } catch (error) {
    const desktop = window.desktopBridge;
    if (
      signal?.aborted ||
      !(error instanceof DOMException) ||
      (error.name !== "NotFoundError" && error.name !== "NotReadableError") ||
      desktop?.getClientPlatform() !== "linux" ||
      !(await desktop.restartAudioService?.().catch(() => false))
    )
      throw error;
    signal?.throwIfAborted();
    return open();
  }
}

export interface VoiceLock {
  readonly release: () => void;
}

/**
 * Takes the origin's one voice lock without waiting: "held" while another tab owns voice,
 * "unsupported" without Web Locks. A grant that lands after `signal` aborted is released at once.
 */
export function requestVoiceLock(signal: AbortSignal): Promise<VoiceLock | "held" | "unsupported"> {
  const locks = typeof navigator === "undefined" ? undefined : navigator.locks;
  if (locks === undefined) return Promise.resolve("unsupported");
  return new Promise((resolve, reject) => {
    locks
      .request("t3code:voice", { ifAvailable: true }, (lock) => {
        if (lock === null) return resolve("held");
        if (signal.aborted) return reject(signal.reason);
        const held = Promise.withResolvers<void>();
        resolve({ release: () => held.resolve() });
        return held.promise;
      })
      .catch(reject);
  });
}
