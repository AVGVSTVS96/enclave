import { spawn } from "node:child_process";
import { createPrivateKey } from "node:crypto";
import { once } from "node:events";
import { text as readText } from "node:stream/consumers";
import { pipeline } from "node:stream/promises";

import { decode as unpack } from "@msgpack/msgpack";
import * as z from "zod";

import type { Item } from "./store.ts";

const bytes = z.array(z.number());
const text = z.string().min(1);

const lines = z
  .array(z.unknown())
  .transform((values) => values.flatMap((value) => text.safeParse(value).data ?? []).join("\n"));

const section = z.record(z.string(), z.unknown());
const passkeys = z.array(z.object({ content: bytes }));

const protonItem = z.object({
  title: z.string(),
  content: z.record(z.string(), z.unknown()),
  note: z.string().nullish(),
  extra_fields: z
    .array(z.object({ name: z.string(), content: z.record(z.string(), z.unknown()) }))
    .nullish(),
});

const vaultList = z.object({ vaults: z.array(z.object({ name: z.string() })) });

const itemList = z.object({
  items: z.array(z.object({ id: z.string(), share_id: z.string(), content: protonItem })),
});

const sealedPasskey = z.object({ v: z.number(), c: bytes });

const passkeyData = z.object({
  rid: z.string(),
  cid: bytes,
  uhd: bytes.optional(),
  un: z.string().optional(),
  key: z.object({
    kty: z.object({ c: z.enum(["EC2", "OKP"]) }),
    par: z.array(z.tuple([z.object({ c: z.number() }), z.object({ c: z.unknown() })])),
  }),
});

const passkeySchema = z.object({
  rpId: z.string(),
  credentialId: z.string(),
  userHandle: z.string(),
  userName: z.string(),
  privateKey: z.string(),
});

export const parsePasskey = (json: string) => passkeySchema.parse(JSON.parse(json));

export type Passkey = ReturnType<typeof parsePasskey>;

const renamed = new Map([["totp_uri", "totp"]]);

const passCli = async (args: string[], input = "") => {
  const child = spawn(process.env.ENCLAVE_PASS_CLI ?? "pass-cli", args, {
    env: {
      ...process.env,
      PROTON_PASS_AGENT_REASON:
        process.env.PROTON_PASS_AGENT_REASON ?? `Enclave ${args.slice(0, 2).join(" ")}`,
    },
    stdio: ["pipe", "pipe", "ignore"],
    timeout: 60_000,
  });

  const [stdout] = await Promise.all([
    readText(child.stdout),
    pipeline([input], child.stdin),
    once(child, "close"),
  ]);

  if (child.exitCode !== 0) {
    throw new Error("pass-cli failed");
  }

  return stdout;
};

const pass = async <T>(args: string[], schema: z.ZodType<T>): Promise<T> => {
  try {
    return schema.parse(JSON.parse(await passCli(args)));
  } catch {
    // WHY: stderr and parse errors can contain vault contents.
    throw new Error(
      `pass-cli ${args.slice(0, 2).join(" ")} failed. Check access with pass-cli info.`,
    );
  }
};

export const protonVaults = async () => {
  const listed = await pass(["vault", "list", "--output=json"], vaultList);

  return listed.vaults.map((vault) => vault.name);
};

export const readProton = async (vault: string) => {
  const { items } = await pass(
    [
      "item",
      "list",
      `--vault-name=${vault}`,
      "--filter-state=active",
      "--output=json",
      "--show-secrets",
    ],
    itemList,
  );

  return items.map((item) => ({ id: `${item.share_id}/${item.id}`, vault, content: item.content }));
};

// https://github.com/protonpass/pass-cli/blob/2.4.1/pass/src/utils.rs#L45-L47
const PROTON_ID = /^[\w-]{86}==$/u;

export const isProtonId = (value: string) => PROTON_ID.test(value);

export const findLogins = async (shareId: string, name: string) => {
  const login = z.object({
    id: z.string().refine(isProtonId),
    share_id: z.literal(shareId),
    title: z.string(),
    state: z.literal("Active"),
    item_type: z.literal("login"),
  });

  const { items } = await pass(
    [
      "item",
      "list",
      `--share-id=${shareId}`,
      "--filter-type=login",
      "--filter-state=active",
      "--output=json",
    ],
    z.object({ items: z.array(login) }),
  );

  return items.filter((item) => item.title === name).map((item) => item.id);
};

export const createLogin = async (shareId: string, name: string, login: Item) => {
  try {
    const output = await passCli(
      ["item", "create", "login", `--share-id=${shareId}`, "--from-template", "-"],
      JSON.stringify({ title: name, ...login, urls: [] }),
    );

    const id = output.trim();

    if (isProtonId(id)) {
      return id;
    }
  } catch {
    // WHY: Creation can succeed before pass-cli reports the new ID.
  }

  throw new Error(
    `Couldn't confirm creation of ${name} in Proton Pass. Check for editor access and run wait to look for the login.`,
  );
};

export const matchesLogin = async (shareId: string, id: string, name: string, expected: Item) => {
  const { item } = await pass(
    ["item", "view", `--share-id=${shareId}`, `--item-id=${id}`, "--output=json"],
    z.object({
      item: z.object({
        id: z.literal(id),
        share_id: z.literal(shareId),
        state: z.literal("Active"),
        content: z.object({
          title: z.literal(name),
          content: z.object({
            Login: z.object({
              password: z.string(),
              username: z.string().nullish(),
              email: z.string().nullish(),
            }),
          }),
        }),
      }),
    }),
  );

  const { password, username, email } = item.content.content.Login;

  return (
    password === expected.password &&
    (username ?? "") === (expected.username ?? "") &&
    (email ?? "") === (expected.email ?? "")
  );
};

export type ProtonEntry = Awaited<ReturnType<typeof readProton>>[number];

export type ProtonItem = ProtonEntry["content"];

export const readPasskey = (content: number[]): Passkey => {
  const outer = sealedPasskey.parse(unpack(Uint8Array.from(content)));

  if (outer.v !== 1) {
    throw new Error(`unknown Proton passkey format ${outer.v}`);
  }

  const passkey = passkeyData.parse(unpack(Uint8Array.from(outer.c)));
  const parameters = new Map(passkey.key.par.map(([label, value]) => [label.c, value.c]));

  const parameter = (label: number) =>
    Buffer.from(bytes.parse(parameters.get(label))).toString("base64url");

  const jwk =
    passkey.key.kty.c === "EC2"
      ? { kty: "EC", crv: "P-256", x: parameter(-2), y: parameter(-3), d: parameter(-4) }
      : { kty: "OKP", crv: "Ed25519", x: parameter(-2), d: parameter(-4) };

  return {
    rpId: passkey.rid,
    credentialId: Buffer.from(passkey.cid).toString("base64"),
    userHandle: Buffer.from(passkey.uhd ?? []).toString("base64"),
    userName: passkey.un ?? "",
    privateKey: createPrivateKey({ key: jwk, format: "jwk" })
      .export({ type: "pkcs8", format: "der" })
      .toString("base64"),
  };
};

export const toItem = ({ content, note, extra_fields }: ProtonItem): Item => {
  const item: Item = {};

  const add = (field: string, value: string | undefined) => {
    if (value === undefined || value === "") {
      return;
    }

    let name = field;

    for (let n = 2; name in item; n += 1) {
      name = `${field} ${n}`;
    }

    item[name] = value;
  };

  for (const fields of Object.values(content)) {
    for (const [field, value] of Object.entries(section.safeParse(fields).data ?? {})) {
      if (field === "passkeys") {
        for (const passkey of passkeys.parse(value)) {
          add("passkey", JSON.stringify(readPasskey(passkey.content)));
        }
      } else {
        add(renamed.get(field) ?? field, z.union([text, lines]).safeParse(value).data);
      }
    }
  }

  for (const extra of extra_fields ?? []) {
    const [kind, value] = Object.entries(extra.content)[0] ?? [];

    add(kind === "Totp" ? "totp" : extra.name.toLowerCase(), text.safeParse(value).data);
  }

  add("note", note ?? undefined);

  return item;
};

export const toItems = function* toItems<Entry extends ProtonItem>(
  proton: Iterable<Entry>,
  items = new Map<string, Item | true>(),
) {
  for (const entry of proton) {
    const item = toItem(entry);

    if (Object.keys(item).length === 0) {
      continue;
    }

    const who = item.email ?? item.username;
    const title = entry.title.trim() || "Untitled";
    let name = title;

    if (items.has(name) && who !== undefined && who !== "") {
      name = `${title} (${who})`;
    }

    for (let n = 2; items.has(name); n += 1) {
      name = `${title} (${n})`;
    }

    items.set(name, item);
    yield [name, item, entry] as const;
  }
};
