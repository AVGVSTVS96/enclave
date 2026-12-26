import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Store } from "../src/store.ts";
import { openVault } from "../src/vault.ts";

const login = (id: string, title: string, email: string, password = "x") => ({
  id,
  share_id: "s",
  content: { title, content: { Login: { email, password } } },
});

const fieldOf = async (store: Store, name: string, field: string) => {
  const item = await store.get(name);

  return item?.[field];
};

const has = async (store: Store, name: string) => {
  const names = await store.names();

  return names.includes(name);
};

const github = (fields: Record<string, string>) => [
  { id: "1", share_id: "s", content: { title: "GitHub", content: { Login: fields } } },
];

const githubWithNote = (password: string, note = "") => [
  {
    id: "1",
    share_id: "s",
    content: { title: "GitHub", note, content: { Login: { email: "me@a.com", password } } },
  },
];

const proton = async (t: TestContext) => {
  const dir = await mkdtemp(path.join(tmpdir(), "enclave-"));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
  });
  const data = path.join(dir, "proton.json");
  const cli = path.join(dir, "pass-cli");
  await writeFile(
    cli,
    `#!/usr/bin/env node
const vaults = JSON.parse(require("fs").readFileSync(${JSON.stringify(data)}, "utf8"))
const args = process.argv.slice(2)
const named = args.find((arg) => arg.startsWith("--vault-name="))?.slice(13)
console.log(JSON.stringify(args[0] === "vault" ? { vaults: Object.keys(vaults).map((name) => ({ name })) } : { items: vaults[named] }))
`,
  );
  await chmod(cli, 0o755);
  process.env.ENCLAVE_PASS_CLI = cli;
  t.after(() => delete process.env.ENCLAVE_PASS_CLI);
  const home = path.join(dir, "vault");

  return {
    home,
    vault: openVault({ home }),
    store: new Store(home),
    set: async (vaults: Record<string, object[]>) => {
      await writeFile(data, JSON.stringify(vaults));
    },
  };
};

const interruptImport = async (home: string, store: Store, failAt: number, afterWrite = false) => {
  let writes = 0;

  const interrupted = openVault({
    home,
    store: {
      get: async (name) => await store.get(name),
      names: async () => await store.names(),
      remove: async (name) => {
        await store.remove(name);
      },
      put: async (name, item) => {
        writes += 1;

        if (writes !== failAt || afterWrite) {
          await store.put(name, item);
        }

        if (writes === failAt) {
          throw new Error("interrupted");
        }
      },
    },
  });

  await assert.rejects(interrupted.importProton(), /interrupted/u);
};

await test("a planned name alone does not give Proton ownership of a local login", async (t) => {
  const { home, store, vault, set } = await proton(t);
  await set({ Vault: [login("1", "A", "remote", "from Proton")] });
  await interruptImport(home, store, 1);
  await store.put("A", { password: "later local login" });

  await vault.importProton();

  assert.deepEqual(await store.get("A"), { password: "later local login" });
  assert.deepEqual(await store.get("A (remote)"), { email: "remote", password: "from Proton" });
  assert.deepEqual(await new Store(home, "proton").names(), ["s/1"]);
  const manifest = await readFile(path.join(home, "proton.json"), "utf-8");
  assert.doesNotMatch(manifest, /from Proton|later local login/u);
});

await test("a deletion before retry also cleans up an item written by the failing put", async (t) => {
  const { home, store, vault, set } = await proton(t);
  await set({ Vault: [login("1", "A", "a"), login("2", "B", "b"), login("3", "C", "c")] });
  await interruptImport(home, store, 2, true);

  await set({ Vault: [] });
  const { removed } = await vault.importProton();
  assert.deepEqual(removed.toSorted(), ["A", "B"]);
  assert.deepEqual(await store.names(), []);
  assert.deepEqual(await new Store(home, "proton").names(), []);
});

await test("retrying a partial first import keeps edits without duplicating or orphaning accounts", async (t) => {
  const { home, store, vault, set } = await proton(t);
  await set({ Vault: [login("1", "A", "a"), login("2", "B", "b"), login("3", "C", "c")] });
  await interruptImport(home, store, 3);

  await vault.save("A", "password", "changed here");
  await vault.save("C", "token", "separate login");
  await vault.importProton();
  const names = await store.names();
  assert.deepEqual(names.toSorted(), ["A", "B", "C", "C (c)"]);
  assert.deepEqual(await store.get("A"), { email: "a", password: "changed here" });
  assert.deepEqual(await store.get("C"), { token: "separate login" });

  await set({ Vault: [] });
  await vault.importProton();
  const remaining = await store.names();
  assert.deepEqual(remaining.toSorted(), ["A", "C"]);
  assert.deepEqual(await store.get("A"), { password: "changed here" });
  assert.deepEqual(await store.get("C"), { token: "separate login" });
});

await test("a partially imported rename keeps later edits and removes the old name on retry", async (t) => {
  const { home, store, vault, set } = await proton(t);
  await set({ Vault: [login("1", "A", "a")] });
  await vault.importProton();
  await vault.save("A", "token", "saved before");
  await set({ Vault: [login("1", "Renamed", "a"), login("2", "B", "b")] });
  await interruptImport(home, store, 2);
  await vault.save("Renamed", "password", "saved later");

  await vault.importProton();
  const names = await store.names();
  assert.deepEqual(names.toSorted(), ["B", "Renamed"]);
  assert.deepEqual(await store.get("Renamed"), {
    email: "a",
    token: "saved before",
    password: "saved later",
  });
});

await test("a re-import keeps every name on the same account, follows renames and drops what Proton deleted", async (t) => {
  const { vault, store, set } = await proton(t);
  await set({
    Vault: [login("1", "Google", "me@a.com"), login("2", "Netflix", "me@a.com")],
    Work: [login("3", "Google", "me@work.com")],
  });
  await vault.importProton();
  const names = await store.names();

  assert.deepEqual(names.toSorted(), ["Google", "Google (me@work.com)", "Netflix"]);

  await store.put("Twitter", { password: "typed by link" });
  await set({
    Work: [login("3", "Google", "me@work.com")],
    Vault: [
      login("4", "Google", "new@a.com"),
      login("1", "Google", "me@a.com"),
      login("2", "Netflix (old)", "me@a.com"),
      login("5", "Twitter", "me@a.com"),
    ],
  });
  const { removed } = await vault.importProton();
  assert.equal(await fieldOf(store, "Google", "email"), "me@a.com");
  assert.equal(await fieldOf(store, "Google (me@work.com)", "email"), "me@work.com");
  assert.equal(await fieldOf(store, "Google (new@a.com)", "email"), "new@a.com");
  assert.equal(await fieldOf(store, "Twitter", "password"), "typed by link");
  assert.equal(await fieldOf(store, "Twitter (me@a.com)", "email"), "me@a.com");
  assert.deepEqual(removed, ["Netflix"]);
  assert.ok(await has(store, "Netflix (old)"));

  await set({ Vault: [login("1", "Google", "me@a.com")], Work: [] });
  const { removed: removedNow } = await vault.importProton(["Vault"]);

  assert.deepEqual(removedNow.toSorted(), [
    "Google (new@a.com)",
    "Netflix (old)",
    "Twitter (me@a.com)",
  ]);
  assert.ok(await has(store, "Google (me@work.com)"));
  assert.ok(await has(store, "Twitter"));
});

await test("a field saved onto an imported item stays through re-imports, and a field Proton dropped goes", async (t) => {
  const { vault, store, set } = await proton(t);

  await set({ Vault: github({ email: "me@a.com", password: "x", username: "me" }) });
  await vault.importProton();
  await vault.save("GitHub", "token", "ghp_saved");

  await set({ Vault: github({ email: "me@a.com", password: "y" }) });
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), {
    email: "me@a.com",
    password: "y",
    token: "ghp_saved",
  });
  await vault.importProton();
  assert.equal(await fieldOf(store, "GitHub", "token"), "ghp_saved");
});

await test("a first import leaves same-title local accounts separate, including suffixes", async (t) => {
  const { vault, store, set } = await proton(t);
  await store.put("GitHub", { token: "ghp_saved", password: "local" });
  await store.put("GitHub (me@a.com)", { token: "another" });

  await set({ Vault: [login("1", "GitHub", "me@a.com")] });
  await vault.importProton();
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), { token: "ghp_saved", password: "local" });
  assert.deepEqual(await store.get("GitHub (me@a.com)"), { token: "another" });
  assert.deepEqual(await store.get("GitHub (2)"), { email: "me@a.com", password: "x" });
});

await test("deleting a Proton item leaves local fields and overrides under the old name", async (t) => {
  const { vault, store, set, home } = await proton(t);
  await set({ Vault: githubWithNote("old", "from Proton") });
  await vault.importProton();
  await vault.save("GitHub", "token", "local");
  await vault.save("GitHub", "password", "saved here");

  await set({ Vault: [] });
  assert.deepEqual(await vault.importProton(), { items: [], removed: [] });
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), { token: "local", password: "saved here" });
  assert.deepEqual(await new Store(home, "proton").names(), []);
});

await test("a new Proton account reusing a title cannot inherit the previous account's local fields", async (t) => {
  const { vault, store, set } = await proton(t);
  await set({ Vault: githubWithNote("old") });
  await vault.importProton();
  await vault.save("GitHub", "token", "local");

  await set({ Vault: [login("2", "GitHub", "other@a.com")] });
  await vault.importProton();
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), { token: "local" });
  assert.deepEqual(await store.get("GitHub (other@a.com)"), {
    email: "other@a.com",
    password: "x",
  });
});

await test("local fields follow a renamed account even when a new account takes its old name", async (t) => {
  const { vault, store, set } = await proton(t);
  await set({ Vault: githubWithNote("old") });
  await vault.importProton();
  await vault.save("GitHub", "token", "local");
  await set({
    Vault: [login("2", "GitHub", "other@a.com"), login("1", "Work", "me@a.com", "new")],
  });

  const { removed } = await vault.importProton();
  assert.deepEqual(removed, []);
  assert.deepEqual(await store.get("GitHub"), { email: "other@a.com", password: "x" });
  assert.deepEqual(await store.get("Work"), { email: "me@a.com", password: "new", token: "local" });
});

await test("removing a field or emptying a Proton item keeps a local override", async (t) => {
  const { vault, store, set } = await proton(t);
  await set({ Vault: githubWithNote("old", "from Proton") });
  await vault.importProton();
  await vault.save("GitHub", "password", "saved here");

  await set({ Vault: github({ email: "me@a.com" }) });
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), { email: "me@a.com", password: "saved here" });
  await set({ Vault: github({}) });
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), { password: "saved here" });
});

await test("an item imported before field lists keeps the fields hex added on its next import", async (t) => {
  const { vault, store, set, home } = await proton(t);
  await set({ Vault: [login("1", "GitHub", "me@a.com")] });
  await vault.importProton();
  await vault.save("GitHub", "token", "ghp_saved");
  await new Store(home, "proton").remove("s/1");
  await writeFile(
    path.join(home, "proton.json"),
    JSON.stringify({ "s/1": { name: "GitHub", vault: "Vault" } }),
  );

  await vault.importProton();
  assert.equal(await fieldOf(store, "GitHub", "token"), "ghp_saved");
});

await test("an empty manifest stops the import before it can overwrite local history", async (t) => {
  const { vault, store, set, home } = await proton(t);
  await set({ Vault: githubWithNote("old") });
  await vault.importProton();
  await writeFile(path.join(home, "proton.json"), "");

  await set({ Vault: githubWithNote("new") });
  await assert.rejects(vault.importProton(), SyntaxError);
  assert.deepEqual(await store.names(), ["GitHub"]);
  assert.equal(await fieldOf(store, "GitHub", "password"), "old");
});

await test("an import keeps a value saved over Proton's until Proton changes that field", async (t) => {
  const { vault, store, set, home } = await proton(t);

  await set({ Vault: githubWithNote("old") });
  await vault.importProton();
  await vault.save("GitHub", "password", "changed by hex");

  await vault.importProton();
  assert.equal(await fieldOf(store, "GitHub", "password"), "changed by hex");

  await set({ Vault: githubWithNote("old", "edited the note in Proton") });
  await vault.importProton();
  assert.deepEqual(await store.get("GitHub"), {
    email: "me@a.com",
    password: "changed by hex",
    note: "edited the note in Proton",
  });

  await set({ Vault: githubWithNote("changed in Proton", "edited the note in Proton") });
  await vault.importProton();
  assert.equal(await fieldOf(store, "GitHub", "password"), "changed in Proton");

  await set({ Vault: [] });
  await vault.importProton();
  assert.deepEqual(await new Store(home, "proton").names(), []);
});

await test("a login moved to another Proton vault survives importing one vault at a time", async (t) => {
  const { vault, store, set } = await proton(t);
  await set({ Vault: [login("1", "GitHub", "me@a.com")], Work: [] });
  await vault.importProton();

  await set({ Vault: [], Work: [login("2", "GitHub", "me@a.com", "moved")] });
  await vault.importProton(["Work"]);
  await vault.importProton(["Vault"]);
  const names = await store.names();
  const items = await Promise.all(names.map(async (name) => await store.get(name)));

  assert.deepEqual(
    items.map((item) => item?.password),
    ["moved"],
  );
});

await test("interrupted title swaps keep local fields on their original accounts", async (t) => {
  const { home, store, vault, set } = await proton(t);
  await set({ Vault: [login("1", "A", "one", "first"), login("2", "B", "two", "second")] });
  await vault.importProton();
  await vault.save("A", "token", "added to one");
  await vault.save("B", "token", "added to two");

  await set({ Vault: [login("1", "B", "one", "first"), login("2", "A", "two", "second")] });
  await interruptImport(home, store, 1, true);
  await vault.importProton();

  assert.deepEqual(await store.get("A"), {
    email: "two",
    password: "second",
    token: "added to two",
  });
  assert.deepEqual(await store.get("B"), {
    email: "one",
    password: "first",
    token: "added to one",
  });
  const names = await store.names();
  assert.deepEqual(names.toSorted(), ["A", "B"]);
});

await test("a crash after writing a renamed login cannot produce a duplicate on retry", async (t) => {
  const { home, store, vault, set } = await proton(t);
  await set({ Vault: [login("1", "A", "one")] });
  await vault.importProton();
  await vault.save("A", "note", "keep me");

  await set({ Vault: [login("1", "Z", "one")] });
  await interruptImport(home, store, 1, true);
  await vault.importProton();

  assert.deepEqual(await store.names(), ["Z"]);
  assert.deepEqual(await store.get("Z"), { email: "one", password: "x", note: "keep me" });
});
