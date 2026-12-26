import { mkdir } from "node:fs/promises";
import path from "node:path";

import { lock } from "proper-lockfile";

export const withVaultLock = async <T>(home: string, action: () => Promise<T>): Promise<T> => {
  await mkdir(home, { recursive: true, mode: 0o700 });

  const release = await lock(home, {
    lockfilePath: path.join(home, ".write.lock"),
    retries: { retries: 60, minTimeout: 10, maxTimeout: 250, randomize: true },
  });

  try {
    return await action();
  } finally {
    await release();
  }
};
