import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import test from "node:test";

// Opt-in integration test: use a fresh database, never the application's DB.
// Normal `pnpm test` skips this file unless a test connection is provided.
const uri = process.env.PRESENCE_TEST_MONGO_URI;

test("online-account presence with real MongoDB, cookies and HTTP routes", { skip: !uri }, async (t) => {
  const database = `sharda_presence_test_${randomUUID().replaceAll("-", "").slice(0, 16)}`;
  Object.assign(process.env, {
    NODE_ENV: "test", MONGO_URI: uri, MONGO_DB_NAME: database,
    ACCESS_TOKEN_SECRET: "presence-test-access-secret-at-least-32-characters",
    REFRESH_TOKEN_SECRET: "presence-test-refresh-secret-at-least-32-characters",
    VERIFY_EMAIL_TOKEN_SECRET: "presence-test-verify-secret-at-least-32-characters",
    CLOUDINARY_CLOUD_NAME: "test", CLOUDINARY_API_KEY: "test", CLOUDINARY_API_SECRET: "test",
    RESEND_API_KEY: "re_test_only", DOTENV_CONFIG_QUIET: "true",
  });
  const { default: mongoose, Types } = await import("mongoose");
  const { default: express } = await import("express");
  const { default: cookieParser } = await import("cookie-parser");
  const { default: adminRouter } = await import("../src/routes/admin-route/admin.routes.js");
  const { default: socialRouter } = await import("../src/routes/social-route/social.route.js");
  const { default: authRouter } = await import("../src/routes/users-routes/auth.route.js");
  const { User } = await import("../src/models/users/user.model.js");
  const { Session } = await import("../src/models/users/session.model.js");
  const { SitePresence, ensureSiteAnalyticsIndexes } = await import("../src/models/analytics/siteAnalytics.model.js");
  const { generateAccessToken, generateRefreshToken } = await import("../src/utils/generateJwtTokens.js");
  const { hashToken } = await import("../src/utils/hashToken.js");
  const { hashPassword } = await import("../src/utils/hashPassword.js");
  const { default: jwt } = await import("jsonwebtoken");

  await mongoose.connect(uri!, { dbName: database, serverSelectionTimeoutMS: 15000 });
  t.after(async () => {
    assert.equal(mongoose.connection.name, database);
    assert.match(database, /^sharda_presence_test_[a-f0-9]{16}$/);
    try { await mongoose.connection.dropDatabase(); }
    finally { await mongoose.disconnect(); }
  });
  await Promise.all([User.init(), Session.init(), ensureSiteAnalyticsIndexes(0)]);
  const app = express();
  app.use(express.json());
  app.use(cookieParser());
  app.use("/auth", authRouter);
  app.use("/social", socialRouter);
  app.use("/admin", adminRouter);
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const password = "PresenceTestPassword123";
  const passwordHash = await hashPassword(password);
  let sequence = 0;

  async function account(role: "user" | "mod" | "admin" = "user") {
    const username = `presence${++sequence}`;
    const user = await User.create({ name: `Presence Test ${sequence}`, username, email: `${username}@sharda.ac.in`, password: passwordHash, role, isEmailVerified: true, isActive: true });
    const sessionId = new Types.ObjectId().toString();
    const access = generateAccessToken(user.id, role, sessionId);
    const refresh = generateRefreshToken(user.id, sessionId);
    await Session.create({ _id: sessionId, userId: user._id, refreshTokenHash: hashToken(refresh), expiresAt: new Date(Date.now() + 3600_000) });
    return { user, sessionId, refresh, cookie: `accessToken=${access}; refreshToken=${refresh}` };
  }
  const admin = await account("admin");
  async function list(cookie = admin.cookie) {
    const response = await fetch(`${base}/admin/users/online?limit=100`, { headers: { Cookie: cookie } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "no-store");
    return response.json();
  }
  async function pulse(cookie: string, browserId = randomUUID(), strict = false) {
    const response = await fetch(`${base}/social/analytics/pulse${strict ? "/authenticated" : ""}`, {
      method: "POST", headers: { Cookie: cookie, "Content-Type": "application/json" },
      body: JSON.stringify({ browserId, pageViewId: randomUUID() }),
    });
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.deepEqual(Object.keys(body.data).sort(), ["onlineNow", "totalPageViews"]);
    return body;
  }

  await t.test("a real login cookie and heartbeat expose the correct account details only to admins", async () => {
    const student = await account();
    const login = await fetch(`${base}/auth/login`, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ email: student.user.email, password }),
    });
    assert.equal(login.status, 200);
    const cookie = login.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    await pulse(cookie, randomUUID(), true);
    const row = (await list()).users.find((row: any) => row._id === student.user.id);
    assert.ok(row);
    assert.equal(row.email, student.user.email);
    assert.equal(row.name, student.user.name);
    assert.equal(row.username, student.user.username);
    assert.equal(row.role, "user");
    const denied = await fetch(`${base}/admin/users/online`, { headers: { Cookie: cookie } });
    assert.equal(denied.status, 403);
  });

  await t.test("an anonymous or delayed heartbeat cannot erase a live signed-in account", async () => {
    const student = await account();
    const browserId = randomUUID();
    await pulse(student.cookie, browserId);
    await pulse("", browserId);
    assert.ok((await list()).users.some((row: any) => row._id === student.user.id));
  });

  await t.test("an older open tab with an expired access cookie is still identified by its valid login session", async () => {
    const student = await account();
    const expired = jwt.sign({ userId: student.user.id, sid: student.sessionId }, process.env.ACCESS_TOKEN_SECRET!, { expiresIn: -1, algorithm: "HS256" });
    for (const cookie of [`refreshToken=${student.refresh}`, `accessToken=${expired}; refreshToken=${student.refresh}`]) {
      await pulse(cookie);
      assert.ok((await list()).users.some((row: any) => row._id === student.user.id));
    }
  });

  await t.test("multiple browsers and sessions list one account; logout and expiry remove it", async () => {
    const student = await account();
    const secondId = new Types.ObjectId().toString();
    const secondRefresh = generateRefreshToken(student.user.id, secondId);
    await Session.create({ _id: secondId, userId: student.user._id, refreshTokenHash: hashToken(secondRefresh), expiresAt: new Date(Date.now() + 3600_000) });
    const secondCookie = `accessToken=${generateAccessToken(student.user.id, "user", secondId)}; refreshToken=${secondRefresh}`;
    await pulse(student.cookie);
    await pulse(student.cookie);
    await pulse(secondCookie);
    assert.equal((await list()).users.filter((row: any) => row._id === student.user.id).length, 1);
    const logout = await fetch(`${base}/auth/logout`, { method: "POST", headers: { Cookie: student.cookie, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(logout.status, 200);
    assert.equal((await list()).users.filter((row: any) => row._id === student.user.id).length, 1);
    const secondLogout = await fetch(`${base}/auth/logout`, { method: "POST", headers: { Cookie: secondCookie, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(secondLogout.status, 200);
    assert.equal((await list()).users.some((row: any) => row._id === student.user.id), false);

    const idle = await account();
    await pulse(idle.cookie);
    const stale = new Date(Date.now() - 91_000);
    await SitePresence.collection.updateMany({ userId: idle.user._id }, { $set: { lastSeenAt: stale } });
    await Session.collection.updateOne({ _id: new Types.ObjectId(idle.sessionId) }, { $set: { lastWebSeenAt: stale } });
    assert.equal((await list()).users.some((row: any) => row._id === idle.user.id), false);
  });

  await t.test("revoked, expired and forged refresh cookies never establish account presence", async () => {
    const student = await account();
    await Session.deleteOne({ _id: student.sessionId });
    await pulse(`refreshToken=${student.refresh}`);
    assert.equal((await list()).users.some((row: any) => row._id === student.user.id), false);
    const forged = generateRefreshToken(student.user.id, new Types.ObjectId().toString());
    await pulse(`refreshToken=${forged}`);
    assert.equal((await list()).users.some((row: any) => row._id === student.user.id), false);
    const differentToken = await account();
    // Correctly signed and bound to an existing session, but not its token.
    await pulse(`refreshToken=${generateRefreshToken(differentToken.user.id, differentToken.sessionId)}`);
    assert.equal((await list()).users.some((row: any) => row._id === differentToken.user.id), false);
    const expired = await account();
    await Session.updateOne({ _id: expired.sessionId }, { $set: { expiresAt: new Date(Date.now() - 1000) } });
    await pulse(`refreshToken=${expired.refresh}`);
    assert.equal((await list()).users.some((row: any) => row._id === expired.user.id), false);
    const disabled = await account();
    await pulse(disabled.cookie);
    await User.updateOne({ _id: disabled.user._id }, { $set: { isActive: false } });
    assert.equal((await list()).users.some((row: any) => row._id === disabled.user.id), false);
    await pulse(`refreshToken=${disabled.refresh}`);
    assert.equal((await list()).users.some((row: any) => row._id === disabled.user.id), false);
  });

  await t.test("strict heartbeat resumes after a real cookie refresh and rejects the old rotated refresh token", async () => {
    const student = await account();
    const expired = jwt.sign({ userId: student.user.id, sid: student.sessionId }, process.env.ACCESS_TOKEN_SECRET!, { expiresIn: -1, algorithm: "HS256" });
    const expiredCookie = `accessToken=${expired}; refreshToken=${student.refresh}`;
    const rejected = await fetch(`${base}/social/analytics/pulse/authenticated`, {
      method: "POST", headers: { Cookie: expiredCookie, "Content-Type": "application/json" },
      body: JSON.stringify({ browserId: randomUUID(), pageViewId: randomUUID() }),
    });
    assert.equal(rejected.status, 401);
    const refreshed = await fetch(`${base}/auth/refresh-token`, { method: "POST", headers: { Cookie: expiredCookie, "Content-Type": "application/json" }, body: "{}" });
    assert.equal(refreshed.status, 200);
    const cookie = refreshed.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
    await pulse(cookie, randomUUID(), true);
    assert.ok((await list()).users.some((row: any) => row._id === student.user.id));
    await Session.updateOne({ _id: student.sessionId }, { $unset: { lastWebSeenAt: "" } });
    await pulse(`refreshToken=${student.refresh}`);
    assert.equal((await list()).users.some((row: any) => row._id === student.user.id), false);
  });

  await t.test("all seven signed-in accounts appear with exact details while guest browsers add no email rows", async () => {
    const before = new Set((await list()).users.map((row: any) => row._id));
    const students = [];
    for (let i = 0; i < 7; i++) {
      const student = await account(i === 0 ? "mod" : "user");
      students.push(student);
      await pulse(i % 2 ? student.cookie : `refreshToken=${student.refresh}`);
    }
    await pulse(students[0].cookie);
    for (let i = 0; i < 3; i++) await pulse("");
    const result = await list();
    const added = result.users.filter((row: any) => !before.has(row._id));
    assert.equal(added.length, 7);
    for (const student of students) {
      const row = added.find((row: any) => row._id === student.user.id);
      assert.ok(row);
      assert.equal(row.email, student.user.email);
      assert.equal(row.name, student.user.name);
      assert.equal(row.username, student.user.username);
      assert.equal(row.role, student.user.role);
    }
    assert.equal(result.summary.onlineAccounts, result.pagination.total);
    assert.equal(result.summary.onlineBrowsers, await SitePresence.countDocuments({ lastSeenAt: { $gte: new Date(new Date(result.asOf).getTime() - 90_000) } }));
    assert.ok(result.summary.unidentifiedBrowsers >= 3);
    assert.equal(result.summary.identifiedBrowsers + result.summary.unidentifiedBrowsers, result.summary.onlineBrowsers);
    const denied = await fetch(`${base}/admin/users/online`, { headers: { Cookie: students[0].cookie } });
    assert.equal(denied.status, 403);
    const pages = [];
    for (const page of [1, 2]) {
      const response = await fetch(`${base}/admin/users/online?page=${page}&limit=2`, { headers: { Cookie: admin.cookie } });
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.users.length, 2);
      assert.equal(body.pagination.total, result.pagination.total);
      assert.equal(body.pagination.page, page);
      pages.push(...body.users.map((row: any) => row._id));
    }
    assert.equal(new Set(pages).size, 4);
  });

  await t.test("deployment preserves recent legacy presence without reviving logged-out sessions", async () => {
    const student = await account();
    const now = new Date();
    await SitePresence.create({ _id: randomUUID(), userId: student.user._id, sessionId: student.sessionId, lastSeenAt: now, expiresAt: new Date(now.getTime() + 180_000) });
    assert.equal((await list()).users.some((row: any) => row._id === student.user.id), false);
    await ensureSiteAnalyticsIndexes(0);
    assert.ok((await list()).users.some((row: any) => row._id === student.user.id));
    await Session.deleteOne({ _id: student.sessionId });
    await ensureSiteAnalyticsIndexes(0);
    assert.equal((await list()).users.some((row: any) => row._id === student.user.id), false);
    assert.equal(await Session.exists({ _id: student.sessionId }), null);
  });
});
