import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import * as z from "zod";

import { writeAtomically } from "./files.ts";
import { withVaultLock } from "./lock.ts";
import { accepts, signAssertion } from "./passkey.ts";
import type { SignRequest } from "./passkey.ts";
import { importFromProton } from "./proton-import.ts";
import { parsePasskey } from "./proton.ts";
import { openRequests } from "./requests.ts";
import { runWithSecrets } from "./run.ts";
import type { Stdio } from "./run.ts";
import { Store } from "./store.ts";
import type { Item } from "./store.ts";
import { totp } from "./totp.ts";

export interface VaultOptions {
  from?: string | undefined;
  home?: string;
  relay?: string;
  store?: ItemStore;
}

export type ItemStore = Pick<Store, "get" | "put" | "remove" | "names">;

export type { Request } from "./requests.ts";

interface ListedItem {
  name: string;
  fields: string[];
  pending?: string[];
}

export const formatItem = ({ name, fields, pending }: ListedItem) => {
  const saved = fields.join(", ");
  const status = pending ? `(pending: ${pending.join(", ")})` : "";

  return `${name}: ${[saved, status].filter(Boolean).join(" ")}`;
};

const armSchema = z.object({ name: z.string().min(1), field: z.string(), until: z.number() });

const hostedRelay = "https://moonlit-lynx-37.convex.cloud";
const SITE_FIELD = /^(?:urls?|website|original login uri)(?: \d+)?$/u;
const WHITESPACE = /\s+/u;
const SECRET_KIND = /^(?<kind>totp|passkey)(?: \d+)?$/u;
const OWNER_ONLY_DIR = 0o700;
const ARMED_FOR_MS = 300_000;

const sites = (item: Item) =>
  Object.entries(item)
    .filter(([field]) => SITE_FIELD.test(field))
    .flatMap(([, value]) => value.toLowerCase().split(WHITESPACE));

const readJson = async <T>(file: string, schema: z.ZodType<T>): Promise<T | undefined> => {
  try {
    const json = await readFile(file, "utf-8");

    return schema.safeParse(JSON.parse(json)).data;
  } catch {
    return undefined;
  }
};

const claim = async (file: string) => {
  try {
    await rename(file, `${file}.used`);
    await rm(`${file}.used`, { force: true });

    return true;
  } catch {
    return false;
  }
};

export const openVault = ({
  from = process.env.ENCLAVE_FROM,
  home = process.env.ENCLAVE_HOME ?? path.join(homedir(), ".enclave"),
  relay = process.env.ENCLAVE_RELAY ?? hostedRelay,
  store = new Store(home),
}: VaultOptions = {}) => {
  const update = async (name: string, fields: Item) => {
    await store.put(name, { ...(await store.get(name)), ...fields });
  };

  const { ask, wait, cancel, pendingFields } = openRequests(home, relay, from, update);
  const armed = path.join(home, "armed");

  const armFiles = async () => {
    const files = await readdir(armed).catch(() => []);

    return files.filter((file) => file.endsWith(".json")).map((file) => path.join(armed, file));
  };

  const read = async (name: string, field: string) => {
    const item = await store.get(name);
    const value = item && Object.hasOwn(item, field) ? item[field] : undefined;

    if (value === undefined) {
      throw new Error(`no ${field} saved for ${name}`);
    }

    return value;
  };

  const get = async (name: string, field: string) => {
    const kind = SECRET_KIND.exec(field)?.groups?.kind;

    if (kind === "passkey") {
      throw new Error(
        `${name}'s ${field} stays in the vault: sign in with it through \`enclave passkey\``,
      );
    }

    const value = await read(name, field);

    return kind === "totp" ? await totp(value) : value;
  };

  const list = async (search?: string) => {
    const term = search?.toLowerCase();
    const pending = await pendingFields();
    const names = [...new Set([...(await store.names()), ...pending.keys()])];

    const items = await Promise.all(
      names.map(async (name) => ({ name, item: (await store.get(name).catch(() => ({}))) ?? {} })),
    );

    return items
      .filter(
        ({ name, item }) =>
          term === undefined ||
          term === "" ||
          name.toLowerCase().includes(term) ||
          sites(item).some((site) => site.includes(term)),
      )
      .map(({ name, item }): ListedItem => {
        const fields = Object.keys(item);
        const requested = pending.get(name);

        return requested ? { name, fields, pending: requested } : { name, fields };
      });
  };

  const importProton = async (vaults: string[] = []) =>
    await importFromProton({ home, store, vaults });

  const passkey = async (name: string, field = "passkey", timeout = ARMED_FOR_MS) => {
    await withVaultLock(home, async () => {
      await read(name, field);
      await mkdir(armed, { recursive: true, mode: OWNER_ONLY_DIR });

      for (const file of await armFiles()) {
        const arm = await readJson(file, armSchema);

        if (arm?.name === name && arm.field === field) {
          await rm(file, { force: true });
        }
      }

      await writeAtomically(
        path.join(armed, `${randomUUID()}.json`),
        JSON.stringify({ name, field, until: Date.now() + timeout }),
      );
    });
  };

  const sign = async (request: SignRequest) => {
    for (const file of await armFiles()) {
      const arm = await readJson(file, armSchema);

      if (!arm) {
        continue;
      }

      if (arm.until < Date.now()) {
        await rm(file, { force: true });
        continue;
      }

      const item = await store.get(arm.name);
      const saved = item?.[arm.field];

      if (saved === undefined || saved === "") {
        await rm(file, { force: true });
        continue;
      }

      const key = parsePasskey(saved);

      if (accepts(key, request) && (await claim(file))) {
        return signAssertion(key, request);
      }
    }

    throw new Error(`no passkey is ready for ${request.rpId ?? new URL(request.origin).hostname}`);
  };

  const save = async (name: string, field: string, value: string) => {
    await withVaultLock(home, async () => {
      await update(name, { [field]: value });
    });
  };

  const remove = async (name: string) => {
    await withVaultLock(home, async () => {
      await store.remove(name);
    });
  };

  const run = async (command: string[], secrets: Record<string, string>, stdio?: Stdio) => {
    const values = await Promise.all(
      Object.entries(secrets).map(async ([variable, reference]) => {
        const slash = reference.lastIndexOf("/");

        if (slash < 1) {
          throw new Error(`${variable}=${reference} should look like ${variable}=<name>/<field>`);
        }

        const value = await get(reference.slice(0, slash), reference.slice(slash + 1));

        return [variable, value] as const;
      }),
    );

    return await runWithSecrets(command, Object.fromEntries(values), stdio);
  };

  return { ask, wait, cancel, get, save, list, remove, run, importProton, passkey, sign };
};

export type Vault = ReturnType<typeof openVault>;

export const vault = openVault();
