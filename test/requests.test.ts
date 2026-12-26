import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

import { withRequestLock } from "../src/lock.ts";
import { Store } from "../src/store.ts";
import { openVault } from "../src/vault.ts";
import { mockRelay } from "./relay.ts";

const setup = async (t: TestContext) => {
  const { home, relay, submit, closed } = await mockRelay(t);
  const vault = openVault({ home, relay });
  const store = new Store(home);
  const pending = path.join(home, "pending", "Example.json");

  return { home, vault, store, pending, submit, closed };
};

await test("a fresh agent can find and resume a request, including an answer awaiting pickup", async (t) => {
  const { home, vault, submit, closed } = await setup(t);
  const { url } = await vault.ask("Example", ["password"]);
  const restarted = openVault({ home });
  const resumed = await restarted.ask("Example");
  assert.equal(resumed.url, url);
  assert.deepEqual(await restarted.list("example"), [
    { name: "Example", fields: [], pending: ["password"] },
  ]);
  await assert.rejects(restarted.ask("Example", ["email"]), /already has a request/u);
  await submit(url, { password: "for this job", extra: "not requested" });
  await assert.rejects(restarted.ask("Example"), /wait/u);
  assert.equal(closed.size, 0);
  await restarted.save("Example", "email", "first@example.org");
  assert.deepEqual(await restarted.wait("Example"), ["password"]);
  assert.equal(closed.size, 1);
  assert.equal(await vault.get("Example", "password"), "for this job");
  assert.equal(await vault.get("Example", "email"), "first@example.org");
  await assert.rejects(vault.get("Example", "extra"));
  await assert.rejects(vault.wait("Example"), /nothing asked/u);
});

await test("a stale waiter and cancellation cannot change the replacement", async (t) => {
  const { vault, submit } = await setup(t);
  const first = await vault.ask("Example");
  await submit(first.url, { password: "old" });
  await vault.cancel("Example");
  const second = await vault.ask("Example");
  await assert.rejects(first.cancel(), /no longer pending/u);
  await assert.rejects(first.wait(), /no longer pending/u);
  await submit(second.url, { password: "new" });
  await second.wait();
  assert.equal(await vault.get("Example", "password"), "new");
});

await test("parallel pickups save once and never discard a concurrent local edit", async (t) => {
  const { home, vault, store, submit } = await setup(t);
  const first = await vault.ask("Example");
  await submit(first.url, { password: "value" });
  const other = openVault({ home });

  const [a, b, edit] = await Promise.allSettled([
    first.wait(),
    other.wait("Example"),
    other.save("Example", "email", "a@example.org"),
  ]);

  assert.equal(edit.status, "fulfilled");
  assert.deepEqual([a.status, b.status].toSorted(), ["fulfilled", "rejected"]);
  assert.deepEqual(await store.get("Example"), { password: "value", email: "a@example.org" });
});

await test("failed storage keeps the encrypted answer available for retry", async (t) => {
  const { home, vault, store, submit, closed } = await setup(t);
  const { url } = await vault.ask("Example");
  await submit(url, { password: "saved later" });
  const blocked = openVault({ home, store });

  const put = t.mock.method(store, "put", () => {
    throw new Error("storage unavailable");
  });

  await assert.rejects(blocked.wait("Example"), /storage unavailable/u);
  assert.equal(closed.size, 0);
  put.mock.restore();
  await blocked.wait("Example");
  assert.equal(await vault.get("Example", "password"), "saved later");
});

await test("a pending file from before resumable URLs can still be collected", async (t) => {
  const { vault, pending, submit } = await setup(t);
  const { url } = await vault.ask("Example");
  const saved = await readFile(pending, "utf-8");
  await writeFile(pending, saved.replace(`,"url":${JSON.stringify(url)}`, ""));
  await assert.rejects(vault.ask("Example"), /wait/u);
  await submit(url, { password: "legacy" });
  await vault.wait("Example");
  assert.equal(await vault.get("Example", "password"), "legacy");
});

await test("an encrypted refusal closes the link without changing a saved item", async (t) => {
  const { vault, submit, closed } = await setup(t);
  await vault.save("Example", "password", "existing");
  const { url } = await vault.ask("Example");
  assert.equal(new URLSearchParams(new URL(url).hash.slice(1)).get("v"), "2");
  await submit(url, {});
  await assert.rejects(vault.wait("Example"), /declined.*do not ask again/u);
  assert.equal(closed.size, 1);
  assert.equal(await vault.get("Example", "password"), "existing");
  await assert.rejects(vault.wait("Example"), /nothing asked/u);
});

await test("the deadline applies even when a relay query is cached or cleanup is late", async (t) => {
  const { home, relay, expireAt, submit } = await mockRelay(t);
  const vault = openVault({ home, relay });
  const { url } = await vault.ask("Example");
  await submit(url, { password: "late" });
  expireAt(Date.now() - 1);
  await assert.rejects(vault.wait("Example"), /expired/u);
  assert.deepEqual(await vault.list(), []);
  const request = await vault.ask("Example");
  expireAt(Date.now() + 25);
  await assert.rejects(request.wait(), /expired/u);
  assert.deepEqual(await vault.list(), []);
});

await test("a fast host clock cannot erase a live pending key or a filled answer", async (t) => {
  const { home, relay, expireAt, submit } = await mockRelay(t);
  const vault = openVault({ home, relay });
  const { url } = await vault.ask("Example");
  expireAt(6000, 1000);
  const resumed = await vault.ask("Example");
  assert.equal(resumed.url, url);
  await submit(url, { password: "on time" });
  await assert.rejects(vault.ask("Example"), /wait/u);
  await vault.wait("Example");
  assert.equal(await vault.get("Example", "password"), "on time");
});

await test("after a failed cancellation only the host can retry closure", async (t) => {
  const { home, relay, submit, failClose, closed } = await mockRelay(t);
  const vault = openVault({ home, relay });
  const first = await vault.ask("Example");
  failClose(new Error("offline"));
  await assert.rejects(first.cancel(), /offline/u);
  assert.equal(closed.size, 0);
  const restarted = openVault({ home, relay });
  await assert.rejects(restarted.ask("Example"), /cancelled/u);
  await assert.rejects(restarted.wait("Example"), /cancelled/u);
  await submit(first.url, { password: "too late" });
  await assert.rejects(first.wait(), /no longer pending/u);
  assert.deepEqual(await vault.list(), [{ name: "Example", fields: [], needsClose: true }]);
  failClose();
  await restarted.cancel("Example");
  assert.equal(closed.size, 1);
  assert.deepEqual(await vault.list(), []);
  const replacement = await restarted.ask("Example");
  assert.notEqual(replacement.url, first.url);
});

await test("a cancelled pickup queued behind another writer leaves the answer pending", async (t) => {
  const { home, vault, submit } = await setup(t);
  const { url } = await vault.ask("Example");
  await submit(url, { password: "collected later" });
  const controller = new AbortController();

  const queued = await withRequestLock(home, "Example", async () => {
    const check = assert.rejects(vault.wait("Example", controller.signal), { name: "AbortError" });
    await delay(50);
    controller.abort();

    return { check };
  });

  await queued.check;
  await assert.rejects(vault.get("Example", "password"));
  await vault.wait("Example");
  assert.equal(await vault.get("Example", "password"), "collected later");
});

await test("corrupt pending files neither hide other items nor allow silent replacement", async (t) => {
  const { home, vault, pending } = await setup(t);
  await vault.ask("Example");
  await vault.save("Other", "key", "sample");
  await writeFile(pending, "private contents");
  await writeFile(path.join(home, "pending", "%wrong.json"), "");
  assert.deepEqual(await vault.list(), [{ name: "Other", fields: ["key"] }]);
  await assert.rejects(vault.ask("Example"), {
    message:
      /^Couldn't read the pending request for Example\. Check the file before replacing it\.$/u,
  });
  assert.equal(await readFile(pending, "utf-8"), "private contents");
});
