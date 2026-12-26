import { readFile } from "node:fs/promises";
import path from "node:path";

import * as z from "zod";

import { unlessMissing, writeAtomically } from "./files.ts";
import { withVaultLock } from "./lock.ts";
import { protonVaults, readProton, toItem, toItems } from "./proton.ts";
import type { ProtonEntry } from "./proton.ts";
import { Store } from "./store.ts";
import type { Item, Store as StoreType } from "./store.ts";

const protonImportSchema = z.object({
  name: z.string(),
  vault: z.string(),
  fields: z.array(z.string()).optional(),
});

type ProtonImport = z.infer<typeof protonImportSchema>;

type Manifest = Record<string, ProtonImport>;

const manifestSchema = z.record(z.string(), protonImportSchema);

type ItemStore = Pick<StoreType, "get" | "put" | "remove" | "names">;

interface ImportOptions {
  home: string;
  store: ItemStore;
  vaults: string[];
}

const keepsItsName = (entry: ProtonEntry, name: string, taken: Map<string, Item | true>) => {
  const title = entry.content.title.trim() || "Untitled";

  return name !== "" && (name === title || name.startsWith(`${title} (`)) && !taken.has(name);
};

const nameEntries = (entries: ProtonEntry[], before: Manifest, taken: Map<string, Item | true>) => {
  const after: Manifest = {};
  const fresh: ProtonEntry[] = [];

  for (const entry of entries) {
    const name = before[entry.id]?.name;

    if (name !== undefined && keepsItsName(entry, name, taken)) {
      after[entry.id] = { name, vault: entry.vault };
      taken.set(name, true);
    } else {
      fresh.push(entry);
    }
  }

  const contents = fresh.map(({ content, id, vault }) => ({ ...content, id, vault }));

  for (const [name, , { id, vault }] of toItems(contents, taken)) {
    after[id] = { name, vault };
  }

  return after;
};

const localFields = (
  existing: Item,
  previous: ProtonImport,
  seen: Item | undefined,
  incoming: Item | undefined,
) =>
  Object.fromEntries(
    Object.entries(existing).filter(([field, value]) => {
      const local = seen ? value !== seen[field] : previous.fields?.includes(field) !== true;

      return local && (incoming?.[field] === undefined || incoming[field] === seen?.[field]);
    }),
  );

type Incoming = Map<string, ProtonEntry & { item: Item }>;

const applyImport = async ({ home, store, vaults }: ImportOptions, incoming: Incoming) => {
  const manifest = path.join(home, "proton.json");
  const saved = await unlessMissing(readFile(manifest, "utf-8"));
  const before: Manifest = saved === undefined ? {} : manifestSchema.parse(JSON.parse(saved));
  const lastSeen = new Store(home, "proton");
  const names = await store.names();
  const taken = new Map<string, Item | true>(names.map((name) => [name, true]));
  const local = new Map<string, Item>();
  const kept: Manifest = {};

  for (const [id, previous] of Object.entries(before)) {
    const { name, vault } = previous;

    if (!vaults.includes(vault)) {
      kept[id] = previous;
      taken.set(name, true);
      continue;
    }

    const item = incoming.get(id)?.item;
    const existing = (await store.get(name)) ?? {};
    const fields = localFields(existing, previous, await lastSeen.get(id), item);

    if (Object.keys(fields).length > 0) {
      local.set(id, fields);
    }

    if (item || !local.has(id)) {
      taken.delete(name);
    }
  }

  const after = nameEntries([...incoming.values()], before, taken);
  const imported = new Map<string, string[]>();

  for (const [id, { item }] of incoming) {
    const target = after[id];

    if (target) {
      const merged = { ...item, ...local.get(id) };

      await store.put(target.name, merged);
      await lastSeen.put(id, item);
      target.fields = Object.keys(item);
      imported.set(target.name, Object.keys(merged));
    }
  }

  const removed: string[] = [];

  for (const [id, { name, vault }] of Object.entries(before)) {
    if (!vaults.includes(vault)) {
      continue;
    }

    const remaining = after[id] ? undefined : local.get(id);

    if (remaining) {
      await store.put(name, remaining);
    } else if (!imported.has(name)) {
      await store.remove(name);
      removed.push(name);
    }

    if (!after[id]) {
      await lastSeen.remove(id);
    }
  }

  await writeAtomically(manifest, JSON.stringify({ ...kept, ...after }));

  return { items: [...imported].map(([name, fields]) => ({ name, fields })), removed };
};

export const importFromProton = async ({ home, store, vaults }: ImportOptions) => {
  const read = vaults.length > 0 ? vaults : await protonVaults();
  const perVault = await Promise.all(read.map(readProton));
  const incoming: Incoming = new Map();

  for (const entry of perVault.flat()) {
    const item = toItem(entry.content);

    if (Object.keys(item).length > 0) {
      incoming.set(entry.id, { ...entry, item });
    }
  }

  return await withVaultLock(
    home,
    async () => await applyImport({ home, store, vaults: read }, incoming),
  );
};
