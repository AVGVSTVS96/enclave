import { randomUUID } from "node:crypto";
import { readdir, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";

export const unlessMissing = async <T>(read: Promise<T>): Promise<T | undefined> => {
  try {
    return await read;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return undefined;
    }

    throw error;
  }
};

export const writeAtomically = async (file: string, data: string | Uint8Array) => {
  const temporary = path.join(path.dirname(file), `${randomUUID()}.tmp`);

  try {
    await writeFile(temporary, data, { mode: 0o600 });
    await rename(temporary, file);
  } catch (error) {
    await rm(temporary, { force: true });
    throw error;
  }
};

export const jsonNames = async (dir: string) => {
  const entries = (await unlessMissing(readdir(dir))) ?? [];

  return entries.flatMap((entry) => {
    try {
      return entry.endsWith(".json") ? [decodeURIComponent(entry.slice(0, -5))] : [];
    } catch {
      return [];
    }
  });
};
