import { HOUR, MINUTE, RateLimiter } from "@convex-dev/rate-limiter";
import { v } from "convex/values";

import { encode } from "../src/base64url.ts";
import { components, internal } from "./_generated/api";
import { internalMutation, internalQuery, mutation, query } from "./_generated/server";
import type { QueryCtx } from "./_generated/server";

const lifetime = 24 * HOUR;

const rateLimiter = new RateLimiter(components.rateLimiter, {
  open: { kind: "token bucket", rate: 60, period: MINUTE },
});

const same = (a: ArrayBuffer, b: ArrayBuffer) => {
  const [x, y] = [new Uint8Array(a), new Uint8Array(b)];

  return x.length === y.length && x.every((byte, index) => byte === y[index]);
};

const find = async (ctx: QueryCtx, slug: string) =>
  await ctx.db
    .query("requests")
    .withIndex("slug", (q) => q.eq("slug", slug))
    .unique();

const expiresAt = (request: { _creationTime: number }) => request._creationTime + lifetime;

const slugOf = async (token: string) => {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(token));

  return encode(new Uint8Array(hash, 0, 16));
};

export const open = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    await rateLimiter.limit(ctx, "open", { throws: true });
    const slug = await slugOf(token);
    const request = await ctx.db.insert("requests", { slug });
    await ctx.scheduler.runAfter(lifetime, internal.requests.expire, { request });

    return `${process.env.CONVEX_SITE_URL}/${slug}`;
  },
});

export const watch = query({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const request = await find(ctx, await slugOf(token));

    return request && { answer: request.answer ?? null, expiresAt: expiresAt(request) };
  },
});

// WHY: Queries can stay cached past expiry. Only the relay clock can invalidate a pending key.
export const remaining = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const request = await find(ctx, await slugOf(token));

    if (!request) {
      return 0;
    }

    const left = expiresAt(request) - Date.now();

    if (left <= 0) {
      await ctx.db.delete("requests", request._id);

      return 0;
    }

    return left;
  },
});

export const close = mutation({
  args: { token: v.string() },
  handler: async (ctx, { token }) => {
    const request = await find(ctx, await slugOf(token));

    if (request) {
      await ctx.db.delete("requests", request._id);
    }
  },
});

export const openUntil = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, { slug }) => {
    const request = await find(ctx, slug);

    return request && request.answer === undefined ? expiresAt(request) : null;
  },
});

export const fill = internalMutation({
  args: { slug: v.string(), answer: v.bytes() },
  handler: async (ctx, { slug, answer }) => {
    const request = await find(ctx, slug);

    if (!request || expiresAt(request) <= Date.now()) {
      return false;
    }

    if (request.answer) {
      return same(request.answer, answer);
    }

    await ctx.db.patch("requests", request._id, { answer });

    return true;
  },
});

export const expire = internalMutation({
  args: { request: v.id("requests") },
  handler: async (ctx, { request }) => {
    if (await ctx.db.get("requests", request)) {
      await ctx.db.delete("requests", request);
    }
  },
});
