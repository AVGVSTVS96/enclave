import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  CallToolResultSchema,
  ElicitationCompleteNotificationSchema,
  ElicitRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

import { serve } from "../src/mcp.ts";
import { openProton } from "../src/proton-inbox.ts";
import { RequestDeclinedError } from "../src/requests.ts";
import { openVault } from "../src/vault.ts";
import { mockRelay } from "./relay.ts";

const ask = { name: "request_secret", arguments: { name: "Example" } };

const run = {
  name: "run_with_secrets",
  arguments: {
    command: [process.execPath, "-p", "process.env.TOKEN"],
    secrets: { TOKEN: "Example/password" },
  },
};

const connect = async (
  t: TestContext,
  {
    supportsUrl = true,
    ...options
  }: {
    supportsUrl?: boolean;
    allowRun?: boolean;
    allowPasskey?: boolean;
    allowChatLink?: boolean;
  } = {},
) => {
  const { home, relay, submit, failClose, calls } = await mockRelay(t);
  const vault = openVault({ home, relay, from: "Test" });
  const [peer, transport] = InMemoryTransport.createLinkedPair();

  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: supportsUrl ? { elicitation: { url: {} } } : {} },
  );

  t.after(async () => {
    await client.close();
  });
  await serve(vault, { transport, ...options });
  await client.connect(peer);

  return { client, vault, submit, failClose, calls, relay };
};

const message = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  const [content] = CallToolResultSchema.parse(result).content;
  assert.equal(content?.type, "text");

  return content.text;
};

await test("a private prompt is required before opening a request by default", async (t) => {
  const { client, calls, vault } = await connect(t, { supportsUrl: false });
  const result = await client.callTool(ask);
  assert.equal(result.isError, true);
  assert.match(message(result), /private link prompt/u);
  assert.doesNotMatch(message(result), /https?:|wait_for_secret/u);
  assert.deepEqual(calls, []);
  assert.deepEqual(await vault.list(), []);
});

await test("a trusted client without URL elicitation can opt in to a link in chat", async (t) => {
  const { client, relay } = await connect(t, { supportsUrl: false, allowChatLink: true });
  const response = message(await client.callTool(ask));
  assert.ok(response.includes(relay));
  assert.match(response, /wait_for_secret/u);
});

await test("declining closes the request without giving the agent a link or telling it to wait", async (t) => {
  const { client, vault, calls } = await connect(t);
  client.setRequestHandler(ElicitRequestSchema, () => ({ action: "decline" }));
  const response = message(await client.callTool(ask));
  assert.match(response, /client declined/u);
  assert.doesNotMatch(response, /https?:|wait_for_secret/u);
  assert.deepEqual(calls, ["requests:open", "requests:close"]);
  assert.deepEqual(await vault.list(), []);
});

await test("a relay error closing a link cannot turn a refusal into a retry", async (t) => {
  const { client, vault, relay, failClose } = await connect(t);
  failClose(new Error(`Can't close ${relay}`));
  client.setRequestHandler(ElicitRequestSchema, () => ({ action: "decline" }));
  const response = message(await client.callTool(ask));
  assert.match(response, /declined.*may still be open/u);
  assert.doesNotMatch(response, /https?:|wait_for_secret/u);
  assert.deepEqual(await vault.list(), [{ name: "Example", fields: [], needsClose: true }]);
  const list = message(await client.callTool({ name: "list_secrets" }));
  assert.match(list, /host must retry enclave cancel/u);
  assert.doesNotMatch(list, /pending|https?:/u);
});

await test("dismissing leaves the request private and pending until the person resumes", async (t) => {
  const { client, vault, calls, submit } = await connect(t);
  await vault.save("Example", "email", "alice@example.org");
  let dismissedUrl = "";
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    assert.equal(params.mode, "url");
    assert.match(params.message, /local vault/u);
    dismissedUrl = params.url;

    return { action: "cancel" };
  });
  const response = message(await client.callTool(ask));
  assert.match(response, /prompt was dismissed/u);
  assert.doesNotMatch(response, /https?:|wait_for_secret/u);
  assert.deepEqual(calls, ["requests:open"]);
  const list = message(await client.callTool({ name: "list_secrets" }));
  assert.match(list, /Example.*email.*pending.*password/u);
  assert.doesNotMatch(list, /https?:|alice/u);

  let accepted = "";
  const completed: string[] = [];
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    assert.equal(params.mode, "url");
    assert.equal(params.url, dismissedUrl);
    accepted = params.elicitationId;

    return { action: "accept" };
  });
  client.setNotificationHandler(ElicitationCompleteNotificationSchema, ({ params }) => {
    completed.push(params.elicitationId);
  });
  const resumed = message(await client.callTool(ask));
  assert.match(resumed, /wait_for_secret/u);
  assert.doesNotMatch(resumed, /https?:/u);
  assert.deepEqual(calls, ["requests:open", "requests:watch"]);

  await submit(dismissedUrl, { password: "made-up-value" });

  const saved = message(
    await client.callTool({ name: "wait_for_secret", arguments: ask.arguments }),
  );

  assert.match(saved, /Saved Example: password/u);
  assert.doesNotMatch(saved, /run_with_secrets|made-up-value/u);
  assert.equal(await vault.get("Example", "password"), "made-up-value");
  assert.deepEqual(completed, [accepted]);
});

await test("a failed prompt neither exposes the link nor discards an answer already sent", async (t) => {
  const { client, vault, submit } = await connect(t, { allowChatLink: true });
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    assert.equal(params.mode, "url");
    await submit(params.url, { password: "kept" });

    throw new Error(`Lost connection after opening ${params.url}`);
  });
  const response = await client.callTool(ask);
  assert.equal(response.isError, true);
  assert.match(message(response), /host can check the pending request/u);
  assert.doesNotMatch(message(response), /https?:|wait_for_secret/u);
  await vault.wait("Example");
  assert.equal(await vault.get("Example", "password"), "kept");
});

await test("the default MCP server neither advertises nor accepts commands", async (t) => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).toSorted(), [
    "list_secrets",
    "request_secret",
    "wait_for_secret",
  ]);
  assert.doesNotMatch(client.getInstructions() ?? "", /run_with_secrets/u);

  const response = await client.callTool({
    name: run.name,
    arguments: { ...run.arguments, secrets: {} },
  });

  assert.equal(response.isError, true);
  assert.match(message(response), /not found/u);
});

await test("an opted-in MCP server runs a command and masks the saved value", async (t) => {
  const { client, vault } = await connect(t, { allowRun: true });
  await vault.save("Example", "password", "made-up-value");
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === run.name));
  assert.equal(message(await client.callTool(run)), "[hidden TOKEN]\n[exit code 0]");
});

await test("passkey arming is independent of shell access", async (t) => {
  const { client } = await connect(t, { allowPasskey: true });
  const { tools } = await client.listTools();
  assert.ok(tools.some((tool) => tool.name === "sign_in_with_passkey"));
  assert.ok(!tools.some((tool) => tool.name === run.name));
});

await test("Proton MCP offers only handoff and rejects both local privileges", async (t) => {
  const home = await mkdtemp(path.join(tmpdir(), "enclave-"));
  const inbox = openProton({ home, shareId: `${"s".repeat(86)}==`, relay: "http://127.0.0.1:9" });
  const [peer, transport] = InMemoryTransport.createLinkedPair();

  const client = new Client(
    { name: "test", version: "1" },
    {
      capabilities: { elicitation: { url: {} } },
    },
  );

  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });

  await assert.rejects(serve(inbox, { allowRun: true, transport }), /only supports/u);
  await assert.rejects(serve(inbox, { allowPasskey: true, transport }), /only supports/u);
  await serve(inbox, { transport });
  await client.connect(peer);
  const { tools } = await client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name).toSorted(), [
    "list_secrets",
    "request_secret",
    "wait_for_secret",
  ]);
  assert.match(client.getInstructions() ?? "", /Proton Pass/u);
  const list = message(await client.callTool({ name: "list_secrets" }));
  assert.match(list, /Proton Pass was not searched/u);

  const invalid = await client.callTool({
    ...ask,
    arguments: { ...ask.arguments, fields: ["totp"] },
  });

  assert.equal(invalid.isError, true);
  assert.match(message(invalid), /password, key or token/u);
});

await test("a late rejection or refusal is never reported as still waiting", async (t) => {
  const { client, vault } = await connect(t);
  const wait = { name: "wait_for_secret", arguments: ask.arguments };
  const clock = new AbortController();
  t.mock.method(AbortSignal, "timeout", () => clock.signal);

  const failure = t.mock.method(vault, "wait", () => {
    clock.abort();
    throw new Error("Could not confirm creation");
  });

  const failed = await client.callTool(wait);
  assert.equal(failed.isError, true);
  assert.match(message(failed), /Could not confirm creation/u);
  failure.mock.mockImplementation(() => {
    throw new RequestDeclinedError("The person declined. Stop here.");
  });
  const declined = await client.callTool(wait);
  assert.equal(declined.isError, undefined);
  assert.match(message(declined), /declined/u);
  failure.mock.mockImplementation(() => {
    clock.signal.throwIfAborted();

    throw new Error("The clock should have expired");
  });
  assert.match(message(await client.callTool(wait)), /Still waiting/u);
});

await test("declining in the browser ends MCP pickup without inviting a retry", async (t) => {
  const { client, submit, vault } = await connect(t);
  client.setRequestHandler(ElicitRequestSchema, async ({ params }) => {
    assert.equal(params.mode, "url");
    await submit(params.url, {});

    return { action: "accept" };
  });
  await client.callTool(ask);
  const result = await client.callTool({ name: "wait_for_secret", arguments: ask.arguments });
  assert.equal(result.isError, undefined);
  assert.match(message(result), /declined/u);
  assert.doesNotMatch(message(result), /https?:|wait_for_secret|Saved/u);
  assert.deepEqual(await vault.list(), []);
});
