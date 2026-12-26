import { mkdir, readFile, readdir, rm } from "node:fs/promises";
import path from "node:path";

import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import * as z from "zod";

import { openAnswerJson } from "./answer.ts";
import { decode, encode } from "./base64url.ts";
import { unlessMissing, writeAtomically } from "./files.ts";
import { generateKeyPair } from "./hpke.ts";
import { withVaultLock } from "./lock.ts";
import { parseItem } from "./store.ts";
import type { Item } from "./store.ts";

export interface Request {
  url: string;
  wait: () => Promise<string[]>;
  cancel: () => Promise<void>;
}

const pendingSchema = z.object({
  relay: z.string(),
  token: z.string(),
  privateKey: z.string(),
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

const decrypt = async (name: string, pending: Pending, sealed: ArrayBuffer) => {
  const json = await openAnswerJson(decode(pending.privateKey), name, new Uint8Array(sealed));
  const answer = parseItem(json);

  if (!answer || !pending.fields.every((field) => Object.hasOwn(answer, field))) {
    throw new Error(`the answer for ${name} is incomplete`);
  }

  return Object.fromEntries(pending.fields.map((field) => [field, answer[field] ?? ""]));
};

export const openRequests = (
  home: string,
  relay: string,
  from: string | undefined,
  save: (name: string, fields: Item) => Promise<void>,
) => {
  const dir = path.join(home, "pending");
  const file = (name: string) => path.join(dir, `${encodeURIComponent(name)}.json`);

  const read = async (name: string) => {
    const json = await unlessMissing(readFile(file(name), "utf-8"));

    return json === undefined ? undefined : pendingSchema.parse(JSON.parse(json));
  };

  const pendingFields = async () => {
    const files = (await unlessMissing(readdir(dir))) ?? [];
    const fields = new Map<string, string[]>();

    for (const entry of files) {
      if (entry.endsWith(".json")) {
        const name = decodeURIComponent(entry.slice(0, -5));
        const pending = await read(name);

        if (pending) {
          fields.set(name, pending.fields);
        }
      }
    }

    return fields;
  };

  const requirePending = async (name: string) => {
    const pending = await read(name);

    if (!pending) {
      throw new Error(`nothing asked for ${name}`);
    }

    return pending;
  };

  const finish = async (name: string, pending: Pending, answer?: Item) => {
    await withVaultLock(home, async () => {
      const current = await read(name);

      if (current?.token !== pending.token) {
        throw new Error(`this request for ${name} is no longer pending`);
      }

      if (answer) {
        await save(name, answer);
      }

      await rm(file(name));
    });
  };

  const cancelRequest = async (name: string, pending: Pending) => {
    await finish(name, pending);
    await http(pending.relay).mutation(close, { token: pending.token });
  };

  const waitFor = async (name: string, pending: Pending, signal?: AbortSignal) => {
    const client = new ConvexClient(pending.relay, { logger: false });

    try {
      const sealed = await watchForAnswer(client, pending.token, signal);

      if (!sealed) {
        await finish(name, pending);
        throw new Error(`the link for ${name} expired`);
      }

      const answer = await decrypt(name, pending, sealed);
      signal?.throwIfAborted();
      await finish(name, pending, answer);
      await http(pending.relay)
        .mutation(close, { token: pending.token })
        .catch(() => null);

      return pending.fields;
    } finally {
      await client.close();
    }
  };

  const request = (name: string, pending: Pending, url: string): Request => ({
    url,
    wait: async () => await waitFor(name, pending),
    cancel: async () => {
      await cancelRequest(name, pending);
    },
  });

  const ask = async (name: string, fields = ["password"]): Promise<Request> => {
    if (!name.trim()) {
      throw new Error("give the request a name");
    }

    if (
      fields.length === 0 ||
      fields.some((field) => field.trim() === "") ||
      new Set(fields).size < fields.length
    ) {
      throw new Error("ask for at least one field, each with its own name");
    }

    const previous = await read(name);

    if (previous) {
      const client = http(previous.relay);
      const status = answerSchema.parse(await client.query(watch, { token: previous.token }));

      if (
        status === null ||
        (status.expiresAt !== undefined && (await timeLeft(client, previous.token)) === 0)
      ) {
        await finish(name, previous);
      } else if (
        status.answer === null &&
        previous.url !== undefined &&
        fields.length === previous.fields.length &&
        fields.every((field) => previous.fields.includes(field))
      ) {
        return request(name, previous, previous.url);
      } else {
        throw new Error(
          `${name} already has a request for ${previous.fields.join(", ")}. Use wait to collect it or cancel to discard it.`,
        );
      }
    }

    const token = encode(crypto.getRandomValues(new Uint8Array(32)));
    const { publicKey, privateKey } = await generateKeyPair();
    const base = z.url().parse(await http(relay).mutation(open, { token }));

    const fragment = new URLSearchParams([
      ...(from !== undefined && from !== "" ? [["from", from]] : []),
      ["name", name],
      ...fields.map((field) => ["field", field]),
      ["key", encode(publicKey)],
    ]);

    const url = `${base}#${fragment}`;
    const pending = { relay, token, privateKey: encode(privateKey), fields, url };

    try {
      await withVaultLock(home, async () => {
        if (await read(name)) {
          throw new Error(
            `another request for ${name} is already pending. Use wait to collect it.`,
          );
        }

        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeAtomically(file(name), JSON.stringify(pending));
      });
    } catch (error) {
      await http(relay)
        .mutation(close, { token })
        .catch(() => null);
      throw error;
    }

    return request(name, pending, url);
  };

  const wait = async (name: string, signal?: AbortSignal) =>
    await waitFor(name, await requirePending(name), signal);

  const cancel = async (name: string) => {
    await cancelRequest(name, await requirePending(name));
  };

  return { ask, wait, cancel, pendingFields };
};
