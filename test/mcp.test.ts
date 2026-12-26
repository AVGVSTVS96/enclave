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
import * as z from "zod";

import { serve } from "../src/mcp.ts";
import { openVault } from "../src/vault.ts";

const relay = "https://relay.example";
const url = `${relay}/request`;

const answers = {
  "requests:open": url,
  "requests:watch": { answer: null },
  "requests:close": null,
};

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
  { supportsUrl = true, ...options }: { supportsUrl?: boolean; allowRun?: boolean } = {},
) => {
  const home = await mkdtemp(path.join(tmpdir(), "enclave-"));
  const vault = openVault({ home, relay, from: "Test" });
  const calls: string[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(input, init);
    assert.equal(new URL(request.url).origin, relay);

    const call = z
      .object({ path: z.enum(["requests:open", "requests:watch", "requests:close"]) })
      .parse(await request.json());

    calls.push(call.path);

    return Response.json({ status: "success", value: answers[call.path] });
  });

  const [peer, transport] = InMemoryTransport.createLinkedPair();

  const client = new Client(
    { name: "test", version: "1" },
    { capabilities: supportsUrl ? { elicitation: { url: {} } } : {} },
  );

  t.after(async () => {
    await client.close();
    await rm(home, { recursive: true, force: true });
  });
  await serve(vault, { transport, ...options });
  await client.connect(peer);

  return { client, vault, calls };
};

const message = (result: Awaited<ReturnType<Client["callTool"]>>) => {
  const [content] = CallToolResultSchema.parse(result).content;
  assert.equal(content?.type, "text");

  return content.text;
};

await test("a client without URL elicitation gets the one-time link to send", async (t) => {
  const { client } = await connect(t, { supportsUrl: false });
  const response = message(await client.callTool(ask));
  assert.ok(response.includes(url));
  assert.match(response, /wait_for_secret/u);
});

await test("declining closes the request without giving the agent a link or telling it to wait", async (t) => {
  const { client, vault, calls } = await connect(t);
  client.setRequestHandler(ElicitRequestSchema, () => ({ action: "decline" }));
  const response = message(await client.callTool(ask));
  assert.match(response, /declined/u);
  assert.doesNotMatch(response, /https:|wait_for_secret/u);
  assert.deepEqual(calls, ["requests:open", "requests:close"]);
  assert.deepEqual(await vault.list(), []);
});

await test("a relay error closing a link cannot turn a refusal into a retry", async (t) => {
  const { client, vault } = await connect(t);
  client.setRequestHandler(ElicitRequestSchema, () => {
    t.mock.method(globalThis, "fetch", () => {
      throw new Error(`Can't close ${url}`);
    });

    return { action: "decline" };
  });
  const response = message(await client.callTool(ask));
  assert.match(response, /declined.*may still be open/u);
  assert.doesNotMatch(response, /https:|wait_for_secret/u);
  assert.deepEqual(await vault.list(), []);
});

await test("dismissing leaves the request private and pending until the person resumes", async (t) => {
  const { client, vault, calls } = await connect(t);
  await vault.save("Example", "email", "alice@example.org");
  let dismissedUrl = "";
  client.setRequestHandler(ElicitRequestSchema, ({ params }) => {
    assert.equal(params.mode, "url");
    dismissedUrl = params.url;

    return { action: "cancel" };
  });
  const response = message(await client.callTool(ask));
  assert.match(response, /dismissed/u);
  assert.doesNotMatch(response, /https:|wait_for_secret/u);
  assert.deepEqual(calls, ["requests:open"]);
  const list = message(await client.callTool({ name: "list_secrets" }));
  assert.match(list, /Example.*email.*pending.*password/u);
  assert.doesNotMatch(list, /https:|alice/u);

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
  assert.doesNotMatch(resumed, /https:/u);
  assert.deepEqual(calls, ["requests:open", "requests:watch"]);

  t.mock.method(vault, "wait", async () => {
    await vault.save("Example", "password", "made-up-value");

    return ["password"];
  });

  const saved = message(
    await client.callTool({ name: "wait_for_secret", arguments: ask.arguments }),
  );

  assert.match(saved, /Saved Example: password/u);
  assert.doesNotMatch(saved, /run_with_secrets/u);
  assert.deepEqual(completed, [accepted]);
});

await test("a failed elicitation does not relay the private link through an error", async (t) => {
  const { client } = await connect(t);
  client.setRequestHandler(ElicitRequestSchema, () => {
    throw new Error(`Can't open ${url}`);
  });
  const response = await client.callTool(ask);
  assert.equal(response.isError, true);
  assert.doesNotMatch(message(response), /https:|wait_for_secret/u);
});

await test("the default MCP server neither advertises nor accepts commands", async (t) => {
  const { client } = await connect(t);
  const { tools } = await client.listTools();
  assert.ok(!tools.some((tool) => tool.name === run.name));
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
