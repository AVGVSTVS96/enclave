import { readFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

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

const itemsSchema = z.record(z.string(), z.record(z.string(), z.string()));

const planSchema = z.object({
  retained: manifestSchema,
  before: manifestSchema,
  after: manifestSchema,
  local: itemsSchema,
  replacements: itemsSchema,
});

type Plan = z.infer<typeof planSchema>;

type Destination = Pick<ImportOptions, "home" | "store">;

const planImport = async ({ home, store, vaults }: ImportOptions, incoming: Incoming) => {
  const saved = await unlessMissing(readFile(path.join(home, "proton.json"), "utf-8"));
  const manifest = saved === undefined ? {} : manifestSchema.parse(JSON.parse(saved));
  const lastSeen = new Store(home, "proton");
  const names = new Set(await store.names());
  const taken = new Map<string, Item | true>([...names].map((name) => [name, true]));
  const local: Record<string, Item> = {};
  const retained: Manifest = {};
  const before: Manifest = {};
  const unchanged = new Set<string>();

  for (const [id, previous] of Object.entries(manifest)) {
    const { name, vault } = previous;

    if (!vaults.includes(vault)) {
      retained[id] = previous;
      taken.set(name, true);
      continue;
    }

    before[id] = previous;
    const seen = await lastSeen.get(id);
    const item = incoming.get(id)?.item;
    const existing = (await store.get(name)) ?? {};
    const fields = localFields(existing, previous, seen, item);

    if (isDeepStrictEqual(item, seen)) {
      unchanged.add(id);
    }

    if (Object.keys(fields).length > 0) {
      local[id] = fields;
    }

    if (item || !local[id]) {
      taken.delete(name);
    }
  }

  const after = nameEntries([...incoming.values()], before, taken);
  const replacements: Record<string, Item> = {};

  // WHY: A rename can overwrite the next account in a swap. Keep only changes needed to finish it.
  for (const [id, { item }] of incoming) {
    const target = after[id];

    if (target && (before[id] || names.has(target.name)) && !unchanged.has(id)) {
      replacements[id] = item;
    }
  }

  return { retained, before, after, local, replacements };
};

const finishImport = async (
  { home, store }: Destination,
  { retained, before, after, local, replacements }: Plan,
  incoming?: Incoming,
) => {
  const lastSeen = new Store(home, "proton");
  const imported = new Map<string, string[]>();
  const manifest = { ...retained };

  for (const [id, target] of Object.entries(after)) {
    const { name } = target;
    const item = incoming?.get(id)?.item ?? replacements[id] ?? (await lastSeen.get(id));

    // WHY: A planned new name may have never been written. Never adopt an unrelated local login.
    const fresh = !before[id] && !replacements[id];

    if (!incoming && fresh && (!item || !isDeepStrictEqual(await store.get(name), item))) {
      await lastSeen.remove(id);
      continue;
    }

    if (!item) {
      throw new Error(
        "Missing Proton import history. Restore the interrupted import before continuing.",
      );
    }

    const merged = { ...item, ...local[id] };
    await lastSeen.put(id, item);
    await store.put(name, merged);
    manifest[id] = { ...target, fields: Object.keys(item) };
    imported.set(name, Object.keys(merged));
  }

  const removed: string[] = [];

  for (const [id, { name }] of Object.entries(before)) {
    const remaining = after[id] ? undefined : local[id];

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

  await writeAtomically(path.join(home, "proton.json"), JSON.stringify(manifest));
  await lastSeen.remove("pending");

  return { items: [...imported].map(([name, fields]) => ({ name, fields })), removed };
};

export const withLocalWrite = async <T>(destination: Destination, write: () => Promise<T>) =>
  await withVaultLock(destination.home, async () => {
    const pending = await new Store(destination.home, "proton").get("pending");

    if (pending) {
      await finishImport(destination, planSchema.parse(JSON.parse(pending.plan ?? "")));
    }

    return await write();
  });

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

  return await withLocalWrite({ home, store }, async () => {
    const plan = await planImport({ home, store, vaults: read }, incoming);
    await new Store(home, "proton").put("pending", { plan: JSON.stringify(plan) });

    return await finishImport({ home, store }, plan, incoming);
  });
};
