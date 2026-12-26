import assert from "node:assert/strict";
import { readFile, readdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { openProton } from "../src/index.ts";
import { mockRelay } from "./relay.ts";

const shareId = `${"s".repeat(86)}==`;
const itemId = `${"a".repeat(86)}==`;
const password = "synthetic\napi-key";
const name = "GitHub";

const setup = async (t: TestContext) => {
  const { home: dir, relay, submit, closed } = await mockRelay(t);
  const home = path.join(dir, "home");
  const cli = path.join(dir, "pass-cli");
  const item = path.join(dir, "login");
  const attempts = path.join(dir, "creates");
  const mode = path.join(dir, "mode");

  await writeFile(
    cli,
    `#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync, existsSync } = require("node:fs");
const assert = require("node:assert/strict");
const file = ${JSON.stringify(item)};
const mode = readFileSync(${JSON.stringify(mode)}, "utf8");
const args = process.argv.slice(2);
const share = "--share-id=${shareId}";
const login = existsSync(file) && JSON.parse(readFileSync(file, "utf8"));
const metadata = { title: login.title, id: "${itemId}", share_id: "${shareId}", state: "Active", item_type: "login" };
if (args[1] === "list") {
  assert.deepEqual(args, ["item", "list", share, "--filter-type=login", "--filter-state=active", "--output=json"]);
  if (mode === "offline") { console.error("private diagnostics"); process.exit(1) }
  console.log(JSON.stringify({ items: login ? [metadata] : [] }));
} else if (args[1] === "create") {
  assert.deepEqual(args, ["item", "create", "login", share, "--from-template", "-"]);
  const input = readFileSync(0, "utf8");
  appendFileSync(${JSON.stringify(attempts)}, "1");
  if (mode !== "denied") writeFileSync(file, input);
  if (mode === "uncertain" || mode === "denied") { console.error(input); process.exit(1) }
  console.log(mode === "invalid" ? "not-an-id" : metadata.id);
} else {
  assert.deepEqual(args, ["item", "view", share, "--item-id=${itemId}", "--output=json"]);
  const { title, ...Login } = login;
  console.log(JSON.stringify({ item: { ...metadata, content: { title, content: { Login } } }, attachments: [] }));
}
`,
    { mode: 0o700 },
  );
  const old = process.env.ENCLAVE_PASS_CLI;
  process.env.ENCLAVE_PASS_CLI = cli;
  t.after(() => {
    if (old === undefined) {
      delete process.env.ENCLAVE_PASS_CLI;
    } else {
      process.env.ENCLAVE_PASS_CLI = old;
    }
  });

  const setMode = async (value: string) => {
    await writeFile(mode, value);
  };

  await setMode("online");
  const options = { home, relay, shareId };

  return { home, item, attempts, setMode, options, inbox: openProton(options), submit, closed };
};

await test("Proton intake survives a restart and keeps only a field reference", async (t) => {
  const { inbox, submit, item, home, options, closed, attempts } = await setup(t);
  const { url } = await inbox.ask(name, ["username", "token"]);
  const fragment = new URLSearchParams(new URL(url).hash.slice(1));
  assert.equal(fragment.get("to"), "proton");
  assert.ok(!url.includes(shareId));
  assert.deepEqual(await inbox.list(), [{ name, fields: [], pending: ["username", "token"] }]);
  const other = openProton({ ...options, shareId: itemId });
  await assert.rejects(other.wait(name), /nothing asked/u);
  await submit(url, { username: "sample", token: password });
  const restarted = openProton(options);
  const results = await Promise.allSettled([restarted.wait(name), inbox.wait(name)]);
  assert.deepEqual(results.map((result) => result.status).toSorted(), ["fulfilled", "rejected"]);
  assert.equal(closed.size, 1);
  assert.equal(await readFile(attempts, "utf-8"), "1");
  assert.deepEqual(JSON.parse(await readFile(item, "utf-8")), {
    title: name,
    username: "sample",
    password,
    urls: [],
  });
  assert.deepEqual(await restarted.list("hub"), [{ name, fields: ["username", "token"] }]);
  assert.equal(await restarted.ref(name), `pass://${shareId}/${itemId}/password`);
  assert.equal(await restarted.ref(name, "username"), `pass://${shareId}/${itemId}/username`);
  await assert.rejects(other.ref(name));
  await assert.rejects(inbox.ref(name, "email"));
  assert.deepEqual(await readdir(home), ["inbox"]);
  const pathToShare = path.join(home, "inbox", shareId);
  assert.deepEqual(await readdir(path.join(pathToShare, "pending")), []);
  const reference = await readFile(path.join(pathToShare, "refs", "GitHub.json"), "utf-8");
  assert.doesNotMatch(reference, /sample|api-key|synthetic|privateKey|https?:/u);
  await inbox.forget(name);
  await assert.rejects(inbox.ref(name));
  await assert.rejects(inbox.ask(name), /already exists/u);
});

await test("a missing session, conflicting title or unsupported field never falls back to the local vault", async (t) => {
  const { inbox, home, item, setMode, submit, options, closed } = await setup(t);
  assert.throws(() => openProton({ ...options, shareId: "name" }), /share ID/u);
  await assert.rejects(inbox.ask(name, ["totp"]), /password, key or token/u);
  await assert.rejects(inbox.ask(name, ["password", "key"]), /password, key or token/u);
  await setMode("offline");
  await assert.rejects(inbox.ask(name), {
    message: /^pass-cli item list failed\. Check access with pass-cli info\.$/u,
  });
  await setMode("online");
  const { url } = await inbox.ask(name);
  await submit(url, { password });
  await writeFile(item, JSON.stringify({ title: name, password: "another" }));
  await assert.rejects(inbox.wait(name), /already exists/u);
  assert.equal(closed.size, 0);
  assert.deepEqual(await readdir(home), ["inbox"]);
});

for (const failure of ["uncertain", "invalid"]) {
  await test(`an ${failure} create result is reconciled after restart without creating twice`, async (t) => {
    const { inbox, setMode, submit, options, closed, attempts } = await setup(t);
    const { url } = await inbox.ask(name, ["key"]);
    await submit(url, { key: password });
    await setMode(failure);
    await assert.rejects(inbox.wait(name), {
      message:
        /^Couldn't confirm creation of GitHub in Proton Pass\. Check for editor access and run wait to look for the login\.$/u,
    });
    assert.equal(closed.size, 0);
    await assert.rejects(inbox.ref(name));
    const restarted = openProton(options);
    await restarted.wait(name);
    assert.equal(await restarted.ref(name), `pass://${shareId}/${itemId}/password`);
    assert.equal(await readFile(attempts, "utf-8"), "1");
    assert.equal(closed.size, 1);
  });
}

await test("an uncertain write never adopts an unrelated login or silently retries", async (t) => {
  const { inbox, setMode, submit, item, closed, attempts } = await setup(t);
  const { url } = await inbox.ask(name);
  await submit(url, { password });
  await setMode("denied");
  await assert.rejects(inbox.wait(name), /confirm creation/u);
  await assert.rejects(inbox.cancel(name), /previous write/u);
  assert.deepEqual(await inbox.list(), [
    { name, fields: [], pending: ["password"], unconfirmed: true },
  ]);
  await setMode("online");
  await assert.rejects(inbox.wait(name), /previous write/u);
  await writeFile(item, JSON.stringify({ title: name, password: "unrelated" }));
  await assert.rejects(inbox.wait(name), /previous write/u);
  await assert.rejects(inbox.ref(name));
  assert.equal(await readFile(attempts, "utf-8"), "1");
  assert.equal(closed.size, 0);
});
