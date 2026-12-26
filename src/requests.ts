import { hash } from "node:crypto";
import { mkdir, readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";

import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import * as z from "zod";

import { openAnswerJson } from "./answer.ts";
import { decode, encode } from "./base64url.ts";
import { jsonNames, unlessMissing, writeAtomically } from "./files.ts";
import { generateKeyPair } from "./hpke.ts";
import { withRequestLock } from "./lock.ts";
import { parseItem } from "./store.ts";
import type { Item } from "./store.ts";

export const defaultHome = () => process.env.ENCLAVE_HOME ?? path.join(homedir(), ".enclave");

export class RequestDeclinedError extends Error {
  override name = "RequestDeclinedError";
}

export interface RequestOptions {
  home?: string;
  relay?: string;
  from?: string | undefined;
}

export interface ListedItem {
  name: string;
  fields: string[];
  pending?: string[];
  needsClose?: boolean;
  unconfirmed?: boolean;
}

export const formatItem = ({ name, fields, pending, needsClose, unconfirmed }: ListedItem) => {
  const parts = [
    fields.join(", "),
    pending && `(pending: ${pending.join(", ")})`,
    needsClose === true && "(cancelled, host must retry enclave cancel)",
    unconfirmed === true && "(check Proton Pass before retrying)",
  ];

  return `${name}: ${parts.filter(Boolean).join(" ")}`;
};

export interface Request {
  url: string;
  wait: () => Promise<string[]>;
  cancel: () => Promise<void>;
}

const pendingSchema = z.object({
  relay: z.string(),
  token: z.string(),
  privateKey: z.string().nullable(),
  fields: z.array(z.string()),
  url: z.string().optional(),
});

type Pending = z.infer<typeof pendingSchema>;

const answerSchema = z
  .object({ answer: z.instanceof(ArrayBuffer).nullable(), expiresAt: z.number().optional() })
  .nullable();

const open = makeFunctionReference<"mutation", { token: string }, string>("requests:open");

const watch = makeFunctionReference<
  "query",
  { token: string },
  { answer: ArrayBuffer | null; expiresAt?: number } | null
>("requests:watch");

const remaining = makeFunctionReference<"mutation", { token: string }, number>(
  "requests:remaining",
);

const close = makeFunctionReference<"mutation", { token: string }, null>("requests:close");

const http = (relay: string) => new ConvexHttpClient(relay, { logger: false });

const timeLeft = async (client: ConvexClient | ConvexHttpClient, token: string) =>
  z
    .number()
    .nonnegative()
    .parse(await client.mutation(remaining, { token }));

const watchForAnswer = async (client: ConvexClient, token: string, signal?: AbortSignal) => {
  signal?.throwIfAborted();
  const { promise, resolve, reject } = Promise.withResolvers<ArrayBuffer | null>();
  let timer: NodeJS.Timeout | undefined;
  let finished = false;

  const abort = () => {
    reject(signal?.reason);
  };

  const check = async (answer: ArrayBuffer | null) => {
    const left = await timeLeft(client, token);

    if (left === 0) {
      resolve(null);
    } else if (answer) {
      resolve(answer);
    } else if (!finished) {
      clearTimeout(timer);
      timer = setTimeout(() => {
        check(null).catch(reject);
      }, left);
    }
  };

  signal?.addEventListener("abort", abort);

  try {
    client.onUpdate(
      watch,
      { token },
      (value) => {
        const result = answerSchema.safeParse(value);

        if (!result.success) {
          reject(new Error("the relay returned an invalid answer"));
        } else if (result.data === null) {
          resolve(null);
        } else if (result.data.expiresAt !== undefined) {
          clearTimeout(timer);
          check(result.data.answer).catch(reject);
        } else if (result.data.answer !== null) {
          resolve(result.data.answer);
        }
      },
      reject,
    );

    return await promise;
  } finally {
    finished = true;
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
};

const cancelled = (name: string) =>
  new Error(
    `The request for ${name} was cancelled. Have the host retry enclave cancel to close the link.`,
  );

const decrypt = async (name: string, pending: Pending, privateKey: string, sealed: ArrayBuffer) => {
  const json = await openAnswerJson(decode(privateKey), name, new Uint8Array(sealed)).catch(() => {
    throw new Error(
      `Couldn't open the answer for ${name}. Ask the host to check the link and cancel the request if needed.`,
    );
  });

  const answer = parseItem(json);

  if (
    json.trim() === "{}" &&
    pending.url !== undefined &&
    new URLSearchParams(new URL(pending.url).hash.slice(1)).get("v") === "2"
  ) {
    return null;
  }

  if (!answer || !pending.fields.every((field) => Object.hasOwn(answer, field))) {
    throw new Error(`the answer for ${name} is incomplete`);
  }

  return Object.fromEntries(pending.fields.map((field) => [field, answer[field] ?? ""]));
};

interface Inbox extends RequestOptions {
  home: string;
  destination?: "proton";
  prepare?: (name: string, fields: string[]) => Promise<void>;
  beforeDiscard?: (name: string) => Promise<void>;
  save: (name: string, fields: Item, request: string, signal?: AbortSignal) => Promise<void>;
}

export const openRequests = ({
  home,
  relay = process.env.ENCLAVE_RELAY ?? "https://moonlit-lynx-37.convex.cloud",
  from = process.env.ENCLAVE_FROM,
  destination,
  prepare,
  beforeDiscard,
  save,
}: Inbox) => {
  const dir = path.join(home, "pending");
  const file = (name: string) => path.join(dir, `${encodeURIComponent(name)}.json`);

  const read = async (name: string) => {
    const json = await unlessMissing(readFile(file(name), "utf-8"));

    try {
      return json === undefined ? undefined : pendingSchema.parse(JSON.parse(json));
    } catch {
      throw new Error(
        `Couldn't read the pending request for ${name}. Check the file before replacing it.`,
      );
    }
  };

  const requestStates = async () => {
    const states = new Map<string, Pick<ListedItem, "pending" | "needsClose">>();

    for (const name of await jsonNames(dir)) {
      const pending = await read(name).catch(() => null);

      if (pending) {
        states.set(
          name,
          pending.privateKey === null ? { needsClose: true } : { pending: pending.fields },
        );
      }
    }

    return states;
  };

  const requirePending = async (name: string) => {
    const pending = await read(name);

    if (!pending) {
      throw new Error(`nothing asked for ${name}`);
    }

    return pending;
  };

  const finish = async (
    name: string,
    pending: Pending,
    answer?: Item | "cancel",
    signal?: AbortSignal,
  ) => {
    await withRequestLock(home, name, async () => {
      const current = await read(name);

      if (
        current?.token !== pending.token ||
        (current.privateKey === null && answer !== "cancel")
      ) {
        throw new Error(`this request for ${name} is no longer pending`);
      }

      if (answer !== undefined && answer !== "cancel") {
        signal?.throwIfAborted();
        await save(name, answer, hash("sha256", pending.token), signal);
      } else {
        await beforeDiscard?.(name);
      }

      if (answer === "cancel") {
        const { token, relay: target, fields } = pending;

        // WHY: A failed close must be retryable without letting a declined link be shared or collected.
        await writeAtomically(
          file(name),
          JSON.stringify({ token, relay: target, fields, privateKey: null }),
        );
        await http(target).mutation(close, { token });
      }

      await rm(file(name));
    });
  };

  const waitFor = async (name: string, pending: Pending, signal?: AbortSignal) => {
    if (pending.privateKey === null) {
      throw cancelled(name);
    }

    const client = new ConvexClient(pending.relay, { logger: false });

    try {
      const sealed = await watchForAnswer(client, pending.token, signal);

      if (!sealed) {
        await finish(name, pending);
        throw new Error(`the link for ${name} expired`);
      }

      const answer = await decrypt(name, pending, pending.privateKey, sealed);
      await finish(name, pending, answer ?? undefined, signal);
      await http(pending.relay)
        .mutation(close, { token: pending.token })
        .catch(() => null);

      if (!answer) {
        throw new RequestDeclinedError(
          `the person declined the request for ${name}. Stop here and do not ask again.`,
        );
      }

      return pending.fields;
    } finally {
      // WHY: Node 22 can omit the WebSocket close event on a failed connection, even after abort.
      client.close().catch(() => null);
    }
  };

  const request = (name: string, pending: Pending, url: string): Request => ({
    url,
    wait: async () => await waitFor(name, pending),
    cancel: async () => {
      await finish(name, pending, "cancel");
    },
  });

  const openLink = async (name: string, fields: string[]): Promise<Request> => {
    if (!name.trim()) {
      throw new Error("give the request a name");
    }

    if (
      fields.length === 0 ||
      fields.some((field) => field.trim() === "" || field === "__proto__") ||
      new Set(fields).size < fields.length
    ) {
      throw new Error("ask for at least one field, each with its own name");
    }

    const previous = await read(name);

    if (previous) {
      if (previous.privateKey === null) {
        throw cancelled(name);
      }

      const client = http(previous.relay);
      const status = answerSchema.parse(await client.query(watch, { token: previous.token }));

      if (
        status === null ||
        (status.expiresAt !== undefined && (await timeLeft(client, previous.token)) === 0)
      ) {
        await beforeDiscard?.(name);
        await rm(file(name));
      } else if (
        status.answer === null &&
        previous.url !== undefined &&
        fields.length === previous.fields.length &&
        fields.every((field) => previous.fields.includes(field))
      ) {
        return request(name, previous, previous.url);
      } else {
        throw new Error(
          `${name} already has a request for ${previous.fields.join(", ")}. Use wait or wait_for_secret to collect it. The host can run enclave cancel to discard it.`,
        );
      }
    }

    await prepare?.(name, fields);
    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    const { publicKey, privateKey } = await generateKeyPair();
    const base = z.url().parse(await http(relay).mutation(open, { token }));

    const fragment = new URLSearchParams([
      ["v", "2"],
      ...(destination ? [["to", destination]] : []),
      ...(from !== undefined && from !== "" ? [["from", from]] : []),
      ["name", name],
      ...fields.map((field) => ["field", field]),
      ["key", encode(publicKey)],
    ]);

    const url = `${base}#${fragment}`;
    const pending = { relay, token, privateKey: encode(privateKey), fields, url };

    try {
      await mkdir(dir, { recursive: true, mode: 0o700 });
      await writeAtomically(file(name), JSON.stringify(pending));
    } catch (error) {
      await http(relay)
        .mutation(close, { token })
        .catch(() => null);
      throw error;
    }

    return request(name, pending, url);
  };

  const ask = async (name: string, fields = ["password"]) =>
    await withRequestLock(home, name, async () => await openLink(name, fields));

  const wait = async (name: string, signal?: AbortSignal) =>
    await waitFor(name, await requirePending(name), signal);

  const cancel = async (name: string) => {
    await finish(name, await requirePending(name), "cancel");
  };

  return { ask, wait, cancel, requestStates };
};
