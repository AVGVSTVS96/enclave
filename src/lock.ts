import { hash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { lock } from "proper-lockfile";

const withLock = async <T>(home: string, file: string, action: () => Promise<T>): Promise<T> => {
  await mkdir(home, { recursive: true, mode: 0o700 });

  const release = await lock(path.join(home, file), {
    realpath: false,
    retries: { retries: 60, minTimeout: 10, maxTimeout: 250, randomize: true },
  });

  try {
    return await action();
  } finally {
    await release();
  }
};

export const withVaultLock = async <T>(home: string, action: () => Promise<T>) =>
  await withLock(home, ".write", action);

export const withRequestLock = async <T>(home: string, name: string, action: () => Promise<T>) =>
  await withLock(home, `.request-${hash("sha256", name)}`, action);
