import { mkdir, readFile, rm } from "node:fs/promises";
import path from "node:path";

import * as z from "zod";

import { jsonNames, unlessMissing, writeAtomically } from "./files.ts";
import { withRequestLock } from "./lock.ts";
import { createLogin, findLogins, isProtonId, matchesLogin } from "./proton.ts";
import { defaultHome, openRequests } from "./requests.ts";
import type { ListedItem, RequestOptions } from "./requests.ts";
import type { Item } from "./store.ts";

export interface ProtonOptions extends RequestOptions {
  shareId: string;
}

const secret = new Set(["password", "key", "token"]);

const receipt = z.object({
  request: z.string(),
  fields: z.array(z.enum(["username", "email", "password", "key", "token"])),
  itemId: z.string().refine(isProtonId).optional(),
});

const checkFields = (fields: string[]) => {
  if (
    fields.filter((field) => secret.has(field)).length !== 1 ||
    !fields.every((field) => secret.has(field) || field === "email" || field === "username")
  ) {
    throw new Error(
      "For Proton Pass ask for password, key or token, optionally with username or email.",
    );
  }
};

const checkAvailable = async (shareId: string, name: string) => {
  const found = await findLogins(shareId, name);

  if (found.length > 0) {
    throw new Error(
      `A login named ${name} already exists in Proton Pass. Use its ID or choose another name.`,
    );
  }
};

const unconfirmed = (name: string) =>
  new Error(
    `Couldn't confirm the previous write for ${name}. Check Proton Pass before using forget to clear the attempt.`,
  );

const reconcile = async (shareId: string, name: string, login: Item) => {
  const matches = await findLogins(shareId, name);
  const [id] = matches;

  if (matches.length === 1 && id !== undefined && (await matchesLogin(shareId, id, name, login))) {
    return id;
  }

  throw unconfirmed(name);
};

export const openProton = ({ shareId, home: root = defaultHome(), ...options }: ProtonOptions) => {
  if (!isProtonId(shareId)) {
    throw new Error(
      "Use the Proton Pass share ID from pass-cli vault list, including the final ==.",
    );
  }

  const home = path.join(root, "inbox", shareId);
  const dir = path.join(home, "refs");
  const file = (name: string) => path.join(dir, `${encodeURIComponent(name)}.json`);

  const read = async (name: string) => {
    const data = await unlessMissing(readFile(file(name), "utf-8"));

    return data === undefined ? undefined : receipt.parse(JSON.parse(data));
  };

  const beforeDiscard = async (name: string) => {
    const saved = await read(name);

    if (saved && saved.itemId === undefined) {
      throw unconfirmed(name);
    }
  };

  const prepare = async (name: string, fields: string[]) => {
    checkFields(fields);

    if (await read(name)) {
      throw new Error(`Check the existing Proton Pass request for ${name} before asking again.`);
    }

    await checkAvailable(shareId, name);
  };

  const save = async (name: string, values: Item, request: string, signal?: AbortSignal) => {
    const fields = Object.keys(values);
    checkFields(fields);
    const password = values.password ?? values.key ?? values.token;

    if (password === undefined || password === "") {
      throw new Error("The Proton Pass login needs a nonempty password, key or token.");
    }

    const login: Item = { password };

    if (values.email !== undefined) {
      login.email = values.email;
    }

    if (values.username !== undefined) {
      login.username = values.username;
    }

    const previous = await read(name);

    if (previous && previous.request !== request) {
      throw new Error(`A different Proton Pass request already used ${name}.`);
    }

    if (previous?.itemId !== undefined) {
      return;
    }

    if (!previous) {
      await checkAvailable(shareId, name);
      await mkdir(dir, { recursive: true, mode: 0o700 });
      signal?.throwIfAborted();
      // WHY: pass-cli can commit a login before it returns its ID. Never replay an uncertain create.
      await writeAtomically(file(name), JSON.stringify({ request, fields }));
    }

    const itemId = previous
      ? await reconcile(shareId, name, login)
      : await createLogin(shareId, name, login);

    await writeAtomically(file(name), JSON.stringify({ request, fields, itemId }));
  };

  const { ask, wait, cancel, pendingFields } = openRequests({
    ...options,
    home,
    destination: "proton",
    prepare,
    beforeDiscard,
    save,
  });

  const ref = async (name: string, field?: string) => {
    const saved = await read(name);

    if (!saved) {
      throw new Error(`No confirmed Proton Pass reference for ${name}.`);
    }

    if (saved.itemId === undefined) {
      throw unconfirmed(name);
    }

    const key = field ?? saved.fields.find((part) => secret.has(part));

    if (key === undefined || !saved.fields.some((part) => part === key)) {
      throw new Error(`No matching Proton Pass field for ${name}.`);
    }

    return `pass://${shareId}/${saved.itemId}/${secret.has(key) ? "password" : key}`;
  };

  const forget = async (name: string) => {
    await withRequestLock(home, name, async () => {
      await rm(file(name), { force: true });
    });
  };

  const list = async (search = "") => {
    const pending = await pendingFields();
    const names = new Set([...(await jsonNames(dir)), ...pending.keys()]);
    const items: ListedItem[] = [];

    for (const name of names) {
      if (!name.toLowerCase().includes(search.toLowerCase())) {
        continue;
      }

      const saved = await read(name).catch(() => null);

      if (!saved && !pending.has(name)) {
        continue;
      }

      const fields = saved?.itemId === undefined ? [] : saved.fields;
      const requested = pending.get(name);
      const item: ListedItem = requested ? { name, fields, pending: requested } : { name, fields };

      if (saved && saved.itemId === undefined) {
        item.unconfirmed = true;
      }

      items.push(item);
    }

    return items;
  };

  return { ask, wait, cancel, list, ref, forget };
};

export type ProtonInbox = ReturnType<typeof openProton>;
