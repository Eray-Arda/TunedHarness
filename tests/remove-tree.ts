import { rmSync } from "node:fs";

/**
 * Delete a temp directory in which a real runner may still be finishing. A job is `done` slightly before
 * its detached runner exits (it still starts the queue), so files can appear while the tree is deleted.
 * `rmSync`'s own `maxRetries` does not list the directory again, so start over instead.
 */
export function removeTree(dir: string, timeoutMs = 5_000): void {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOTEMPTY" || Date.now() >= deadline) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
}
