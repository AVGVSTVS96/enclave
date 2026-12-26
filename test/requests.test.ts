import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { getFunctionName } from "convex/server";
import type { FunctionReference } from "convex/server";

import { sealAnswer } from "../src/answer.ts";
import { decode } from "../src/base64url.ts";
import { Store } from "../src/store.ts";
import { openVault } from "../src/vault.ts";

const setup = async (t: TestContext) => {
  const home = await mkdtemp(path.join(tmpdir(), "enclave-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const relay = "http://127.0.0.1:9";
  const vault = openVault({ home, relay });
  const store = new Store(home);
  const pending = path.join(home, "pending", "Example.json");
  const closed = new Set<string>();
  let answer: ArrayBuffer | null = null;
  let opened = 0;

  const status = (token: string) => (closed.has(token) ? null : { answer });

  t.mock.method(
    ConvexHttpClient.prototype,
    "mutation",
    async (fn: FunctionReference<"mutation">, { token }: { token: string }) => {
      await Promise.resolve();

      if (getFunctionName(fn) === "requests:close") {
        closed.add(token);

        return null;
      }

      opened += 1;
      answer = null;

      return `${relay}/${opened}`;
    },
  );
  t.mock.method(
    ConvexHttpClient.prototype,
    "query",
    (_fn: FunctionReference<"query">, { token }: { token: string }) => status(token),
  );
  t.mock.method(
    ConvexClient.prototype,
    "onUpdate",
    (
      _fn: FunctionReference<"query">,
      { token }: { token: string },
      update: (value: ReturnType<typeof status>) => void,
    ) => {
      update(status(token));
    },
  );

  const submit = async (url: string, data: Record<string, string>) => {
    const fields = new URLSearchParams(new URL(url).hash.slice(1));

    const sealed = await sealAnswer(
      decode(fields.get("key") ?? ""),
      fields.get("name") ?? "",
      data,
    );

    answer = sealed.buffer;
  };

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
