import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { TestContext } from "node:test";

import { ConvexClient, ConvexHttpClient } from "convex/browser";
import { getFunctionName } from "convex/server";
import type { FunctionReference } from "convex/server";

import { sealAnswer } from "../src/answer.ts";
import { decode } from "../src/base64url.ts";

export const mockRelay = async (t: TestContext) => {
  const home = await mkdtemp(path.join(tmpdir(), "enclave-"));
  t.after(async () => {
    await rm(home, { recursive: true, force: true });
  });

  const relay = "http://127.0.0.1:9";
  const closed = new Set<string>();
  const calls: string[] = [];
  let closeError: Error | undefined;
  let answer: ArrayBuffer | null = null;
  let opened = 0;
  let expiresAt: number | undefined;
  let currentTime = 0;

  const status = (token: string) => (closed.has(token) ? null : { answer, expiresAt });

  const mutation = async (fn: FunctionReference<"mutation">, { token }: { token: string }) => {
    calls.push(getFunctionName(fn));
    await Promise.resolve();

    if (getFunctionName(fn) === "requests:remaining") {
      return Math.max(0, (expiresAt ?? 0) - (currentTime || Date.now()));
    }

    if (getFunctionName(fn) === "requests:close") {
      if (closeError) {
        throw closeError;
      }

      closed.add(token);

      return null;
    }

    opened += 1;
    answer = null;

    return `${relay}/${opened}`;
  };

  t.mock.method(ConvexHttpClient.prototype, "mutation", mutation);
  t.mock.method(ConvexClient.prototype, "mutation", mutation);
  t.mock.method(
    ConvexHttpClient.prototype,
    "query",
    (fn: FunctionReference<"query">, { token }: { token: string }) => {
      calls.push(getFunctionName(fn));

      return status(token);
    },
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

  const expireAt = (time: number, now = 0) => {
    expiresAt = time;
    currentTime = now;
  };

  const failClose = (error?: Error) => {
    closeError = error;
  };

  return { home, relay, submit, closed, expireAt, failClose, calls };
};
