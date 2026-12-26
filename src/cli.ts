#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { text } from "node:stream/consumers";

import * as z from "zod";

import { parseSignRequest } from "./passkey.ts";
import { openProton } from "./proton-inbox.ts";
import { formatItem } from "./requests.ts";
import { vault } from "./vault.ts";

const usage = `enclave: ask for a secret by one-time link and keep it out of chat

  enclave ask <name> [field...]          print a link asking for <name> (fields default to password)
  enclave wait <name>                    wait for the answer and save it to the vault
  enclave cancel <name>                  close a pending link and discard any uncollected answer
  enclave list [search]                  saved and pending fields matching a name or site
  enclave mcp [options]                  serve MCP over stdio
  enclave --version                      print the version

With ENCLAVE_PROTON_SHARE set to a Proton Pass share ID, ask for a password, key or token,
optionally with username or email. wait creates a new login in that share.
  enclave ref <name> [field]             print its pass:// reference
  enclave forget <name>                  clear its local reference or write attempt, keeping the login

With the local vault (default):
  enclave run VAR=<name>/<field>... cmd  give a trusted command secrets in its environment
  enclave get <name> <field>             print a saved value, for a pipe or $(...)
  enclave save <name> <field>            save a value piped in, like a token you just made
  enclave passkey <name> [field]         let the browser sign in with a saved passkey, once, in the next 5 minutes
  enclave sign                           sign a passkey request from the browser extension (JSON on stdin)
  enclave import proton [vault...]       copy Proton Pass in through pass-cli: every vault, or the ones named
  enclave rm <name>                      delete a saved item

MCP asks through a private URL prompt. --allow-chat-link lets a trusted agent relay the link
if the client has no prompt. Anyone with the link can answer first.
For trusted local MCP clients only, --allow-run grants shell access and --allow-passkey
allows sign-in. Neither option is available with Proton Pass.

A field named totp holds a 2FA setup key, and get gives its current code. A field named passkey
holds a passkey: enclave signs with it and keeps its key.
ENCLAVE_FROM names who's asking on the page, ENCLAVE_HOME holds the vault (~/.enclave),
and ENCLAVE_RELAY points at a self-hosted relay.`;

const shareId = process.env.ENCLAVE_PROTON_SHARE;

const proton = () => {
  if (shareId === undefined) {
    throw new Error("Set ENCLAVE_PROTON_SHARE to a Proton Pass share ID first.");
  }

  return openProton({ shareId });
};

const inbox = () => (shareId === undefined ? vault : proton());

const help = new Set(["help", "--help", "-h"]);
const VARIABLE_ASSIGNMENT = /^[A-Za-z_]\w*=/u;
const SHELL_SAFE = /^[\w@%+=:,./-]+$/u;
const TRAILING_NEWLINE = /\r?\n$/u;

const quote = (value: string) =>
  SHELL_SAFE.test(value) ? value : `'${value.replaceAll("'", String.raw`'\''`)}'`;

const packageVersion = () => {
  const json = readFileSync(new URL("../package.json", import.meta.url), "utf-8");

  return z.object({ version: z.string() }).parse(JSON.parse(json)).version;
};

type Command = (name: string | undefined, rest: string[]) => Promise<boolean>;

const ask: Command = async (name, rest) => {
  if (name === undefined) {
    return false;
  }

  const request = await inbox().ask(name, rest.length > 0 ? rest : undefined);

  console.log(request.url);
  console.error(
    `The answer will be saved in ${shareId === undefined ? "the local vault" : "Proton Pass"}. Send the full link privately, then run \`enclave wait ${quote(name)}\`.`,
  );

  return true;
};

const wait: Command = async (name) => {
  if (name === undefined) {
    return false;
  }

  const fields = await inbox().wait(name);

  console.log(
    `saved ${name}${shareId === undefined ? "" : " in Proton Pass"}: ${fields.join(", ")}`,
  );

  return true;
};

const cancel: Command = async (name) => {
  if (name === undefined) {
    return false;
  }

  await inbox().cancel(name);
  console.log(`cancelled the request for ${name}`);

  return true;
};

const run: Command = async (name, rest) => {
  if (name === undefined) {
    return false;
  }

  const args = [name, ...rest];
  const split = args.findIndex((arg) => !VARIABLE_ASSIGNMENT.test(arg));

  if (split < 1) {
    throw new Error("usage: enclave run VAR=<name>/<field>... <command...>");
  }

  const secrets = Object.fromEntries(
    args
      .slice(0, split)
      .map((arg) => [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)]),
  );

  process.exitCode = await vault.run(args.slice(split), secrets);

  return true;
};

const get: Command = async (name, [field]) => {
  if (name === undefined || field === undefined) {
    return false;
  }

  process.stdout.write(await vault.get(name, field));

  return true;
};

const save: Command = async (name, [field]) => {
  if (name === undefined || field === undefined) {
    return false;
  }

  const piped = await text(process.stdin);
  const value = piped.replace(TRAILING_NEWLINE, "");

  if (value === "") {
    throw new Error(`nothing came in to save as ${name}'s ${field}`);
  }

  await vault.save(name, field, value);
  console.log(`saved ${name}: ${field}`);

  return true;
};

const passkey: Command = async (name, [field]) => {
  if (name === undefined) {
    return false;
  }

  await vault.passkey(name, field);
  console.log(
    `${name}'s passkey is ready for one sign-in in the next 5 minutes: click the site's passkey sign-in now`,
  );

  return true;
};

const sign: Command = async () => {
  const input = await text(process.stdin);
  const assertion = await vault.sign(parseSignRequest(input));

  process.stdout.write(JSON.stringify(assertion));

  return true;
};

const importFrom: Command = async (name, rest) => {
  if (name !== "proton") {
    return false;
  }

  const { items, removed } = await vault.importProton(rest);

  const count = (field: string) =>
    items.filter((item) => item.fields.some((key) => key.split(" ")[0] === field)).length;

  console.log(
    `imported ${items.length} items: ${count("password")} with a password, ${count("totp")} with 2FA, ${count("passkey")} with a passkey`,
  );

  if (removed.length > 0) {
    console.log(`removed ${removed.length} deleted from Proton: ${removed.join(", ")}`);
  }

  return true;
};

const list: Command = async (name, rest) => {
  const search = [name, ...rest].join(" ").trim();

  for (const item of await inbox().list(search === "" ? undefined : search)) {
    console.log(formatItem(item));
  }

  return true;
};

const rm: Command = async (name) => {
  if (name === undefined) {
    return false;
  }

  await vault.remove(name);

  return true;
};

const ref: Command = async (name, rest) => {
  if (name === undefined || rest.length > 1) {
    return false;
  }

  console.log(await proton().ref(name, rest[0]));

  return true;
};

const forget: Command = async (name, rest) => {
  if (name === undefined || rest.length > 0) {
    return false;
  }

  await proton().forget(name);
  console.log(`cleared the local reference for ${name}. Proton Pass is unchanged.`);

  return true;
};

const mcp: Command = async (option, rest) => {
  const flags = option === undefined ? [] : [option, ...rest];

  const options = new Set(["--allow-run", "--allow-passkey", "--allow-chat-link"]);

  if (!flags.every((flag) => options.has(flag))) {
    return false;
  }

  const { serve } = await import("./mcp.ts");

  await serve(inbox(), {
    allowRun: flags.includes("--allow-run"),
    allowPasskey: flags.includes("--allow-passkey"),
    allowChatLink: flags.includes("--allow-chat-link"),
  });

  return true;
};

const commands = new Map<string, Command>([
  ["ask", ask],
  ["cancel", cancel],
  ["forget", forget],
  ["get", get],
  ["import", importFrom],
  ["list", list],
  ["mcp", mcp],
  ["passkey", passkey],
  ["ref", ref],
  ["rm", rm],
  ["run", run],
  ["save", save],
  ["sign", sign],
  ["wait", wait],
]);

const localOnly = new Set(["get", "import", "passkey", "rm", "run", "save", "sign"]);

const main = async (command: string | undefined, name: string | undefined, rest: string[]) => {
  if (command === undefined || help.has(command) || help.has(name ?? "")) {
    console.log(usage);

    return;
  }

  if (command === "--version") {
    console.log(packageVersion());

    return;
  }

  if (name?.startsWith("-") === true && command !== "mcp") {
    throw new Error(`there's no ${name} option; enclave --help lists what there is`);
  }

  if (shareId !== undefined && localOnly.has(command)) {
    throw new Error(
      `${command} is only available for the local vault. ENCLAVE_PROTON_SHARE is set.`,
    );
  }

  const handled = (await commands.get(command)?.(name, rest)) ?? false;

  if (!handled) {
    console.error(usage);
    process.exitCode = 1;
  }
};

const [command, name, ...rest] = process.argv.slice(2);

try {
  await main(command, name, rest);
} catch (error) {
  console.error(`enclave: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
}
