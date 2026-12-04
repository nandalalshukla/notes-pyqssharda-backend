import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import test, { type TestContext } from "node:test";
import express from "express";
import mongoose, { Types } from "mongoose";

// Exercise the real routers with database boundaries mocked. Never connect
// to deployment services or read their credentials.
Object.assign(process.env, {
  NODE_ENV: "test", MONGO_URI: "mongodb://127.0.0.1:27017/analytics-test", MONGO_DB_NAME: "analytics-test",
  ACCESS_TOKEN_SECRET: "test-access-secret-with-more-than-32-characters",
  REFRESH_TOKEN_SECRET: "test-refresh-secret-with-more-than-32-characters",
  VERIFY_EMAIL_TOKEN_SECRET: "test-verification-secret-with-more-than-32-characters",
  CLOUDINARY_CLOUD_NAME: "test", CLOUDINARY_API_KEY: "test", CLOUDINARY_API_SECRET: "test",
  RESEND_API_KEY: "re_test_only", DOTENV_CONFIG_QUIET: "true",
});

const { default: adminRouter } = await import("../src/routes/admin-route/admin.routes.js");
const { default: socialRouter } = await import("../src/routes/social-route/social.route.js");
const { SitePresence, SitePageView, SiteMetrics } = await import("../src/models/analytics/siteAnalytics.model.js");
const { User } = await import("../src/models/users/user.model.js");
const { Session } = await import("../src/models/users/session.model.js");
const { generateAccessToken } = await import("../src/utils/generateJwtTokens.js");

function query(value: unknown) {
  return { select() { return this; }, lean: async () => value };
}

async function fixture(t: TestContext, role = "admin", validSession = true) {
  const userId = new Types.ObjectId().toHexString();
  const sessionId = new Types.ObjectId().toHexString();
  t.mock.method(User, "findById", (() => query({ role, isActive: true, isEmailVerified: true })) as never);
  t.mock.method(Session, "findOne", (() => query(validSession ? { _id: sessionId } : null)) as never);
  const app = express();
  app.use(express.json());
  app.use("/admin", adminRouter);
  app.use("/social", socialRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address() as { port: number };
  const headers = { Authorization: `Bearer ${generateAccessToken(userId, role, sessionId)}` };
  return { base: `http://127.0.0.1:${address.port}`, headers, userId, sessionId };
}

function mockPulse(t: TestContext) {
  const writes: unknown[][] = [];
  t.mock.method(SitePresence, "updateOne", (async (...args: unknown[]) => {
    writes.push(args); return {};
  }) as never);
  t.mock.method(SitePresence, "countDocuments", (async () => 3) as never);
  t.mock.method(SitePageView, "updateOne", (async () => ({ upsertedCount: 0 })) as never);
  t.mock.method(SiteMetrics, "findById", (() => query({ totalPageViews: 100 })) as never);
  t.mock.method(mongoose, "startSession", (async () => ({
    withTransaction: async (run: () => Promise<void>) => run(), endSession: async () => {},
  })) as never);
  return writes;
}

test("online emails are accessible only to admins, including when tokens have been revoked", async (t) => {
  let reads = 0;
  t.mock.method(SitePresence, "aggregate", (async () => { reads++; return []; }) as never);
  for (const role of ["user", "mod", "admin"]) {
    const h = await fixture(t, role, role !== "admin");
    const response = await fetch(`${h.base}/admin/users/online`, { headers: h.headers });
    assert.equal(response.status, role === "admin" ? 401 : 403);
    assert.equal(JSON.stringify(await response.json()).includes("email"), false);
  }
  const h = await fixture(t);
  const anonymous = await fetch(`${h.base}/admin/users/online`);
  assert.equal(anonymous.status, 401);
  assert.equal(reads, 0);
});

test("admin listing uses recent presence, live sessions, eligible accounts and distinct users with bounded pages", async (t) => {
  const h = await fixture(t);
  let pipeline: any[] = [];
  const user = { _id: h.userId, name: "Test Student", email: "student@sharda.ac.in", lastSeenAt: new Date() };
  t.mock.method(SitePresence, "aggregate", (async (stages: any[]) => {
    pipeline = stages;
    return [{ users: [user], totals: [{ count: 101 }] }];
  }) as never);
  const response = await fetch(`${h.base}/admin/users/online?page=2&limit=500`, { headers: h.headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.users[0].email, user.email);
  assert.deepEqual(body.pagination, { page: 2, limit: 100, total: 101, totalPages: 2, hasMore: false });
  const cutoff = pipeline[0].$match.lastSeenAt.$gte;
  assert.equal(new Date(body.asOf).getTime() - cutoff.getTime(), 90_000);
  const lookup = pipeline.find((stage) => stage.$lookup?.from === Session.collection.name).$lookup;
  const predicates = lookup.pipeline[0].$match.$expr.$and;
  assert.ok(predicates.some((p: any) => p.$eq?.[0] === "$_id" && p.$eq[1] === "$$sessionId"));
  assert.ok(predicates.some((p: any) => p.$eq?.[0] === "$userId" && p.$eq[1] === "$$userId"));
  assert.ok(predicates.some((p: any) => p.$gt?.[0] === "$expiresAt" && p.$gt[1].toISOString() === body.asOf));
  const sessionFilter = pipeline.findIndex((stage) => stage.$match?.["session.0"]);
  const grouping = pipeline.findIndex((stage) => stage.$group?._id === "$userId");
  assert.ok(sessionFilter > 0 && grouping > sessionFilter);
  const accountLookup = pipeline.find((stage) => stage.$lookup?.from === User.collection.name).$lookup;
  assert.deepEqual(accountLookup.pipeline[0].$match, { isActive: true, isEmailVerified: true });

  // Empty/default and malformed pagination work with Express 5's query getter.
  t.mock.method(SitePresence, "aggregate", (async () => [{ users: [], totals: [] }]) as never);
  for (const suffix of ["", "?page=NaN&limit=-5"]) {
    const empty = await fetch(`${h.base}/admin/users/online${suffix}`, { headers: h.headers });
    const output = await empty.json();
    assert.equal(empty.status, 200);
    assert.deepEqual(output.users, []);
    assert.deepEqual(output.pagination, { page: 1, limit: 25, total: 0, totalPages: 0, hasMore: false });
  }
});

test("authenticated heartbeats use verified identity and never expose it in public metrics", async (t) => {
  const h = await fixture(t, "user");
  const writes = mockPulse(t);
  const body = { browserId: randomUUID(), pageViewId: randomUUID() };
  const response = await fetch(`${h.base}/social/analytics/pulse/authenticated`, {
    method: "POST", headers: { ...h.headers, "Content-Type": "application/json" }, body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true, data: { totalPageViews: 100, onlineNow: 3 } });
  const [filter, update] = writes[0] as any[];
  assert.equal(filter._id, createHash("sha256").update(body.browserId).digest("hex"));
  assert.equal(update.$set.userId, h.userId);
  assert.equal(update.$set.sessionId, h.sessionId);

  // A browser cannot claim someone else's email or account ID.
  const spoofed = await fetch(`${h.base}/social/analytics/pulse`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, userId: new Types.ObjectId().toHexString(), email: "other@sharda.ac.in" }),
  });
  assert.equal(spoofed.status, 400);
  assert.equal(writes.length, 1);
});

test("guest heartbeats clear old identity; signed-in pulse requires valid authentication", async (t) => {
  const h = await fixture(t, "user", false);
  const writes = mockPulse(t);
  const options = {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ browserId: randomUUID(), pageViewId: randomUUID() }),
  };
  const response = await fetch(`${h.base}/social/analytics/pulse`, options);
  assert.equal(response.status, 200);
  const update = writes[0][1] as any;
  assert.deepEqual(update.$unset, { userId: "", sessionId: "" });
  assert.equal(update.$set.userId, undefined);
  for (const headers of [options.headers, { ...options.headers, ...h.headers }]) {
    const denied = await fetch(`${h.base}/social/analytics/pulse/authenticated`, { ...options, headers });
    assert.equal(denied.status, 401);
  }
  assert.equal(writes.length, 1);
});
