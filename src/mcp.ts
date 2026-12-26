import { randomUUID } from "node:crypto";
import { PassThrough } from "node:stream";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import * as z from "zod";

import packageJson from "../package.json" with { type: "json" };
import type { ProtonInbox } from "./proton-inbox.ts";
import { formatItem, RequestDeclinedError } from "./requests.ts";
import type { Vault } from "./vault.ts";

const instructions =
  "Try the approved action first. Check list_secrets before asking. Resume an accepted request with wait_for_secret. Ask for a missing secret with request_secret, never in chat. Stop on decline or dismissal. Only the host can cancel a link.";

const reply = (text: string) => ({ content: [{ type: "text" as const, text }] });

export const serve = async (
  vault: Vault | ProtonInbox,
  {
    allowRun = false,
    allowPasskey = false,
    allowChatLink = false,
    transport = new StdioServerTransport(),
  }: {
    allowRun?: boolean;
    allowPasskey?: boolean;
    allowChatLink?: boolean;
    transport?: Transport;
  } = {},
) => {
  const proton = "ref" in vault;

  if (proton && (allowRun || allowPasskey)) {
    throw new Error("Proton Pass only supports request, wait and list over MCP.");
  }

  const server = new McpServer(
    { name: "enclave", version: packageJson.version },
    {
      instructions: [
        instructions,
        proton
          ? "New logins go to Proton Pass. Only this inbox is listed. Ask the host to connect existing logins."
          : "The local vault stores replies on this host.",
        allowRun && "run_with_secrets runs a local command with saved secrets.",
        allowPasskey && "Use sign_in_with_passkey for one sign-in with a saved passkey.",
      ]
        .filter(Boolean)
        .join(" "),
    },
  );

  const elicitations = new Map<string, string>();

  server.registerTool(
    "request_secret",
    {
      title: "Ask for a secret",
      description: proton
        ? "Ask by one-time link to create a new login in the configured Proton Pass vault."
        : "Ask for a password, API key, 2FA key or other secret by one-time link.",
      inputSchema: {
        name: z
          .string()
          .describe(
            'What the secret is for. The person sees it as the title, like "Netflix" or "OpenAI API key"',
          ),
        fields: z
          .array(z.string())
          .optional()
          .describe(
            proton
              ? "One of password, key or token, optionally with username or email. Defaults to password."
              : 'What to ask for, like ["email", "password"]. Defaults to ["password"]. A field named "totp" asks for a 2FA setup key.',
          ),
      },
      annotations: { openWorldHint: true },
    },
    async ({ name, fields }, { signal }) => {
      const privateLink = server.server.getClientCapabilities()?.elicitation?.url;

      if (!privateLink && !allowChatLink) {
        throw new Error(
          "This client has no private link prompt. Ask the host to deliver the link directly. Never ask for the secret in chat.",
        );
      }

      signal.throwIfAborted();
      const request = await vault.ask(name, fields);

      if (!privateLink) {
        return reply(
          `Send the person this link exactly as it is: ${request.url}\nIt works once and expires 24 hours after creation. Then call wait_for_secret with name "${name}".`,
        );
      }

      const elicitationId = randomUUID();
      const destination = proton ? "Proton Pass" : "the host’s local vault";
      const message = `Enter ${fields?.join(", ") ?? "password"} for ${name}. The host will save your answer in ${destination} for later use.`;

      const result = await server.server
        .elicitInput({ mode: "url", elicitationId, url: request.url, message }, { signal })
        .catch(() => null);

      if (!result) {
        // WHY: Delivery can fail after the person has already answered.
        throw new Error(
          "The client couldn’t confirm the private link. Stop here. The host can check the pending request or cancel it.",
        );
      }

      if (result.action === "decline") {
        const declined = "The person declined the request. Stop here and do not ask again.";
        elicitations.delete(name);

        try {
          await request.cancel();
        } catch {
          return reply(`${declined} The link may still be open.`);
        }

        return reply(declined);
      }

      if (result.action !== "accept") {
        return reply("The person dismissed the request. Stop here unless they ask to resume.");
      }

      elicitations.set(name, elicitationId);

      return reply(
        `The person has a private link for ${name}. Call wait_for_secret with name "${name}".`,
      );
    },
  );

  server.registerTool(
    "wait_for_secret",
    {
      title: "Wait for a secret",
      description:
        "Collect and save the answer to request_secret. Returns field names only. If still waiting after 45 seconds, resume with the same name. Requests expire 24 hours after creation.",
      inputSchema: { name: z.string().describe("The name given to request_secret") },
    },
    async ({ name }, { signal }) => {
      const patience = AbortSignal.timeout(45_000);
      const elicitationId = elicitations.get(name);
      let message: string;

      try {
        const fields = await vault.wait(name, AbortSignal.any([signal, patience]));

        message = `Saved ${name}: ${fields.join(", ")}.`;
      } catch (error) {
        if (patience.aborted && error === patience.reason) {
          return reply(
            `Still waiting for ${name}. Resume with wait_for_secret when the person is ready.`,
          );
        }

        if (!(error instanceof RequestDeclinedError)) {
          throw error;
        }

        ({ message } = error);
      }

      if (elicitationId !== undefined && elicitations.get(name) === elicitationId) {
        elicitations.delete(name);
        await server.server
          .createElicitationCompletionNotifier(elicitationId)()
          .catch(() => null);
      }

      return reply(message);
    },
  );

  if (allowRun && "run" in vault) {
    server.registerTool(
      "run_with_secrets",
      {
        title: "Run a command with secrets",
        description:
          'Run an arbitrary local command with saved secrets in its environment. Only use trusted commands. Output masks exact values, but commands can still disclose secrets. A "totp" field gives its current 2FA code.',
        inputSchema: {
          command: z
            .array(z.string())
            .min(1)
            .describe(
              'The program and its arguments. Use ["sh", "-c", "…"] for shell syntax, and refer to secrets as $VAR inside it.',
            ),
          secrets: z
            .record(z.string(), z.string())
            .describe(
              'Environment variables to set, each from "<name>/<field>", like {"STRIPE_KEY": "Stripe/key"}',
            ),
        },
        annotations: { destructiveHint: true, openWorldHint: true },
      },
      async ({ command, secrets }) => {
        const output: string[] = [];

        const collect = new PassThrough().on("data", (chunk: Buffer) => {
          output.push(String(chunk));
        });

        const code = await vault.run(command, secrets, {
          stdin: "ignore",
          stdout: collect,
          stderr: collect,
        });

        return reply([output.join("").trimEnd(), `[exit code ${code}]`].filter(Boolean).join("\n"));
      },
    );
  }

  if (allowPasskey && "passkey" in vault) {
    server.registerTool(
      "sign_in_with_passkey",
      {
        title: "Sign in with a passkey",
        description:
          "Let the browser sign in once with a saved passkey, in the next 5 minutes. Call it, then click the site's passkey sign-in: enclave's browser extension asks the vault to sign, and the passkey's key stays in the vault.",
        inputSchema: {
          name: z.string().describe("The saved item with the passkey"),
          field: z.string().optional().describe('The field holding it. Defaults to "passkey".'),
        },
        annotations: { openWorldHint: true },
      },
      async ({ name, field }) => {
        await vault.passkey(name, field);

        return reply(
          `${name}'s passkey is ready for 5 minutes. Click the site's passkey sign-in now.`,
        );
      },
    );
  }

  server.registerTool(
    "list_secrets",
    {
      title: "List saved secrets and pending requests",
      description: proton
        ? "List pending requests and local receipts for this inbox. This does not search Proton Pass or verify that a login still exists."
        : "List saved and pending fields by name, without values or links.",
      inputSchema: {
        search: z
          .string()
          .optional()
          .describe(proton ? "A name to match" : 'A name or website to match, like "github"'),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ search }) => {
      const items = await vault.list(search);

      if (items.length > 0) {
        return reply(items.map(formatItem).join("\n"));
      }

      if (proton) {
        return reply(
          "No matching requests or receipts in this inbox. Proton Pass was not searched.",
        );
      }

      return reply(
        search === undefined || search === ""
          ? "No saved or pending items here."
          : `Nothing matches ${search}.`,
      );
    },
  );

  await server.connect(transport);
};
