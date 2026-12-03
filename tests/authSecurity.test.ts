import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test, { type TestContext } from "node:test";
import { Types } from "mongoose";
import type { Request, Response } from "express";

// Never use deployment credentials, send real mail or connect to a database.
Object.assign(process.env, {
  NODE_ENV: "test", MONGO_URI: "mongodb://127.0.0.1:27017/auth-test", MONGO_DB_NAME: "auth-test",
  ACCESS_TOKEN_SECRET: "test-access-secret-with-more-than-32-characters",
  REFRESH_TOKEN_SECRET: "test-refresh-secret-with-more-than-32-characters",
  VERIFY_EMAIL_TOKEN_SECRET: "test-verification-secret-with-more-than-32-characters",
  CLOUDINARY_CLOUD_NAME: "test", CLOUDINARY_API_KEY: "test", CLOUDINARY_API_SECRET: "test",
  RESEND_API_KEY: "re_test_only", DOTENV_CONFIG_QUIET: "true",
});

const { User } = await import("../src/models/users/user.model.js");
const { Session } = await import("../src/models/users/session.model.js");
const { loginUser } = await import("../src/controllers/user-controllers/login.js");
const { registerUser } = await import("../src/controllers/user-controllers/register.js");
const { default: verifyEmail } = await import("../src/controllers/user-controllers/verifyEmail.js");
const { refreshAccessToken } = await import("../src/controllers/user-controllers/refreshToken.js");
const { createNewPassword } = await import("../src/controllers/user-controllers/createNewPswd.js");
const { authMiddleware, optionalAuthMiddleware } = await import("../src/middlewares/auth/auth.middleware.js");
const { claimOtpAttempt, sendAndStoreOtp } = await import("../src/utils/Otp.js");
const { hashPassword } = await import("../src/utils/hashPassword.js");
const { generateAccessToken, generateRefreshToken } = await import("../src/utils/generateJwtTokens.js");
const { resend } = await import("../src/config/email.js");
const { OTP_MAX_ATTEMPTS } = await import("../src/config/auth.js");
const { resendOtp } = await import("../src/controllers/user-controllers/resendOtp.js");

const password = "StrongPassword123";
const passwordHash = await hashPassword(password);
const otp = "123456";
const otpHash = createHash("sha256").update(otp).digest("hex");
const sessionId = new Types.ObjectId().toHexString();

function pending(overrides: Record<string, unknown> = {}) {
  return {
    _id: new Types.ObjectId(), email: "person@pg.sharda.ac.in", name: "Test Person",
    username: "testperson", role: "user", password: passwordHash, isActive: true,
    isEmailVerified: false, verificationExpiresAt: new Date(Date.now() + 3600_000),
    emailOtpHash: otpHash, emailOtpExpiry: new Date(Date.now() + 600_000),
    emailOtpPurpose: "email-verification", emailOtpAttempts: 0, ...overrides,
  };
}

function response() {
  const state = { status: 200, body: undefined as any, cookies: [] as string[], cleared: [] as string[] };
  const res = {
    status(value: number) { state.status = value; return this; },
    json(value: unknown) { state.body = value; return this; },
    cookie(name: string) { state.cookies.push(name); return this; },
    clearCookie(name: string) { state.cleared.push(name); return this; },
  } as unknown as Response;
  return { res, state };
}

function request(body: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
  return { body, headers, cookies: {}, ip: "127.0.0.1" } as unknown as Request;
}

function query(value: unknown) {
  return Object.assign(Promise.resolve(value), {
    select() { return this; }, lean() { return Promise.resolve(value); },
  });
}

// An in-memory persistence boundary applies Mongo predicates before each atomic
// update. Controllers, JWTs, password hashing and OTP comparison remain real.
function matches(row: Record<string, any> | null, filter: Record<string, any>): boolean {
  if (!row) return false;
  return Object.entries(filter).every(([key, expected]) => {
    if (key === "$or") return expected.some((branch: Record<string, any>) => matches(row, branch));
    const actual = row[key];
    if (expected && typeof expected === "object" && !(expected instanceof Date) && !(expected instanceof Types.ObjectId)) {
      return Object.entries(expected).every(([op, value]: [string, any]) => {
        if (op === "$gt") return actual > value;
        if (op === "$lt") return actual < value;
        if (op === "$lte") return actual <= value;
        if (op === "$exists") return (actual !== undefined) === value;
        throw new Error(`Unsupported test predicate ${op}`);
      });
    }
    return String(actual) === String(expected);
  });
}

function fixture(t: TestContext, initial = pending()) {
  const state = {
    row: initial as Record<string, any> | null, sessions: [] as any[], mail: [] as any[],
    deletedSessions: [] as any[], rotations: 0, revokedUsers: [] as any[],
  };
  t.mock.method(User, "findOne", ((filter: any) => query(matches(state.row, filter) ? { ...state.row } : null)) as never);
  t.mock.method(User, "findById", (() => query(state.row && { ...state.row })) as never);
  t.mock.method(User, "updateOne", (async (filter: any, update: any) => {
    if (!matches(state.row, filter)) return { modifiedCount: 0 };
    const row = state.row!;
    Object.assign(row, update.$set);
    for (const [key, value] of Object.entries(update.$inc ?? {})) row[key] = (row[key] ?? 0) + Number(value);
    for (const key of Object.keys(update.$unset ?? {})) delete row[key];
    return { modifiedCount: 1 };
  }) as never);
  t.mock.method(User, "deleteOne", (async (filter: any) => {
    if (matches(state.row, filter)) state.row = null;
    return { deletedCount: state.row ? 0 : 1 };
  }) as never);
  t.mock.method(Session, "create", (async (session: any) => {
    state.sessions.push(session); return session;
  }) as never);
  t.mock.method(Session, "findOne", (() => query({ _id: sessionId, id: sessionId })) as never);
  t.mock.method(Session, "deleteOne", (async (filter: any) => {
    state.deletedSessions.push(filter); return { deletedCount: 1 };
  }) as never);
  t.mock.method(Session, "deleteMany", (async (filter: any) => {
    state.revokedUsers.push(filter); return { deletedCount: 1 };
  }) as never);
  t.mock.method(Session, "findOneAndUpdate", (() => {
    state.rotations++; return query({ _id: sessionId });
  }) as never);
  t.mock.method(resend.emails, "send", (async (message: any) => {
    state.mail.push(message); return { data: { id: "test-mail" }, error: null };
  }) as never);
  t.mock.method(console, "log", () => {});
  return state;
}

test("registration creates an unverified reservation without issuing a session", async (t) => {
  const state = fixture(t);
  state.row = null;
  t.mock.method(User, "deleteMany", (async () => ({ deletedCount: 0 })) as never);
  let saved: any;
  t.mock.method(User.prototype, "save", (async function (this: any) {
    saved = this; state.row = this.toObject(); return this;
  }) as never);
  const { res, state: output } = response();
  await registerUser(request({ email: "person@pg.sharda.ac.in", name: "Test Person", username: "testperson", password }), res);
  assert.equal(output.status, 201);
  assert.equal(saved.isEmailVerified, false);
  assert.ok(saved.verificationExpiresAt > new Date());
  assert.equal(output.body.data.user.isEmailVerified, false);
  assert.equal(state.sessions.length, 0);
  assert.deepEqual(output.cookies, []);
  assert.equal(state.mail.length, 1);
  assert.equal(state.row!.emailOtpAttempts, 0);
});

test("correct credentials cannot sign in until the email is verified", async (t) => {
  const state = fixture(t);
  const { res, state: output } = response();
  await loginUser(request({ email: state.row!.email, password }), res);
  assert.equal(output.status, 403);
  assert.equal(output.body.code, "EMAIL_NOT_VERIFIED");
  assert.equal(state.sessions.length, 0);
  assert.deepEqual(output.cookies, []);
  assert.equal(output.body.data.tokens, undefined);
});

test("expired pending registrations cannot log in and are removed", async (t) => {
  const state = fixture(t, pending({ verificationExpiresAt: new Date(0) }));
  const { res, state: output } = response();
  await loginUser(request({ email: state.row!.email, password }), res);
  assert.equal(output.status, 410);
  assert.equal(output.body.code, "REGISTRATION_EXPIRED");
  assert.equal(state.row, null);
  assert.equal(state.sessions.length, 0);
});

test("a valid OTP verifies atomically, clears OTP secrets and then creates a session", async (t) => {
  const state = fixture(t);
  const { res, state: output } = response();
  await verifyEmail(request({ email: state.row!.email, otp }), res);
  assert.equal(output.status, 200);
  assert.equal(state.row!.isEmailVerified, true);
  for (const key of ["emailOtpHash", "emailOtpExpiry", "emailOtpPurpose", "emailOtpAttempts", "verificationExpiresAt"]) {
    assert.equal(state.row![key], undefined, key);
    assert.equal(output.body.data.user[key], undefined, key);
  }
  assert.equal(state.sessions.length, 1);
  assert.deepEqual(output.cookies, ["accessToken", "refreshToken"]);
  assert.equal(output.body.data.user.isEmailVerified, true);
});

test("concurrent submissions of the same OTP establish at most one session", async (t) => {
  const state = fixture(t);
  const first = response();
  const second = response();
  await Promise.all([first, second].map(({ res }) => verifyEmail(request({ email: state.row!.email, otp }), res)));
  assert.equal(state.sessions.length, 1);
  assert.deepEqual([first.state.status, second.state.status].sort(), [200, 400]);
});

test("invalid, expired, missing, wrong-purpose and inactive verification attempts never issue sessions", async (t) => {
  const state = fixture(t);
  for (const overrides of [
    { emailOtpExpiry: new Date(0) }, { emailOtpHash: undefined },
    { emailOtpPurpose: "password-reset" }, { isActive: false }, {},
  ]) {
    state.row = pending(overrides);
    const { res, state: output } = response();
    await verifyEmail(request({ email: state.row.email, otp: "654321" }), res);
    assert.equal(output.status, 400);
    assert.equal(output.body.message, "Invalid or expired OTP");
    assert.equal(state.row!.isEmailVerified, false);
    assert.deepEqual(output.cookies, []);
  }
  assert.equal(state.sessions.length, 0);
});

test("five wrong guesses exhaust a code even when the next guess is correct", async (t) => {
  const state = fixture(t);
  for (let attempt = 0; attempt < OTP_MAX_ATTEMPTS; attempt++) {
    const { res, state: output } = response();
    await verifyEmail(request({ email: state.row!.email, otp: "654321" }), res);
    assert.equal(output.status, 400);
  }
  const { res, state: output } = response();
  await verifyEmail(request({ email: state.row!.email, otp }), res);
  assert.equal(output.status, 400);
  assert.equal(state.row!.emailOtpAttempts, OTP_MAX_ATTEMPTS);
  assert.equal(state.row!.isEmailVerified, false);
  assert.equal(state.sessions.length, 0);
});

test("parallel guesses cannot exceed the database-backed attempt budget", async (t) => {
  const state = fixture(t);
  // Includes legacy OTP records without an attempt counter.
  delete state.row!.emailOtpAttempts;
  const results = await Promise.all(Array.from({ length: 20 }, () => claimOtpAttempt(state.row!._id, otpHash, "email-verification")));
  assert.equal(results.filter(Boolean).length, OTP_MAX_ATTEMPTS);
  assert.equal(state.row!.emailOtpAttempts, OTP_MAX_ATTEMPTS);
});

test("resend has a per-account cooldown, replaces the old code and resets attempts", async (t) => {
  const oldHash = createHash("sha256").update("legacy-code").digest("hex");
  const state = fixture(t, pending({ emailOtpAttempts: OTP_MAX_ATTEMPTS, emailOtpHash: oldHash }));
  await sendAndStoreOtp(state.row!.email, "email-verification");
  const firstHash = state.row!.emailOtpHash;
  assert.equal(state.row!.emailOtpAttempts, 0);
  assert.equal(state.mail.length, 1);
  assert.equal(await claimOtpAttempt(state.row!._id, oldHash, "email-verification"), false);
  await Promise.all(Array.from({ length: 8 }, () => sendAndStoreOtp(state.row!.email, "email-verification")));
  assert.equal(state.mail.length, 1);
  assert.equal(state.row!.emailOtpHash, firstHash);
});

test("delivery failure releases the code and cooldown so a resend can recover", async (t) => {
  const state = fixture(t);
  t.mock.method(console, "error", () => {});
  const send = t.mock.method(resend.emails, "send", (async () => ({ data: null, error: { message: "test provider failure" } })) as never);
  await assert.rejects(sendAndStoreOtp(state.row!.email, "email-verification"), /Failed to send OTP/);
  assert.equal(state.row!.emailOtpHash, undefined);
  assert.equal(state.row!.emailOtpSentAt, undefined);
  send.mock.mockImplementation((async () => ({ data: { id: "recovered" }, error: null })) as never);
  await sendAndStoreOtp(state.row!.email, "email-verification");
  assert.ok(state.row!.emailOtpHash);
});

test("resend does not disclose missing, verified or unavailable accounts", async (t) => {
  const state = fixture(t);
  const messages: unknown[] = [];
  for (const row of [null, pending({ isEmailVerified: true }), pending({ verificationExpiresAt: new Date(0) }), pending()]) {
    state.row = row;
    const { res, state: output } = response();
    await resendOtp(request({ email: "person@pg.sharda.ac.in" }), res);
    assert.equal(output.status, 200);
    messages.push(output.body);
  }
  for (const message of messages) assert.deepEqual(message, messages[0]);
});

test("an unverified account cannot refresh a valid old session", async (t) => {
  const state = fixture(t);
  const token = generateRefreshToken(state.row!._id.toString(), sessionId);
  const req = request();
  req.cookies = { refreshToken: token };
  const { res, state: output } = response();
  await refreshAccessToken(req, res);
  assert.equal(output.status, 401);
  assert.equal(state.deletedSessions.length, 1);
  assert.equal(state.rotations, 0);
  assert.deepEqual(output.cookies, []);
  assert.deepEqual(output.cleared, ["accessToken", "refreshToken"]);
});

test("protected and optional auth require a verified user even with a valid session", async (t) => {
  const state = fixture(t);
  for (const verified of [false, true]) {
    state.row!.isEmailVerified = verified;
    const token = generateAccessToken(state.row!._id.toString(), "user", sessionId);
    const req = request({}, { authorization: `Bearer ${token}` });
    const { res, state: output } = response();
    let nextCalls = 0;
    await authMiddleware(req, res, () => { nextCalls++; });
    assert.equal(nextCalls, verified ? 1 : 0);
    assert.equal(Boolean(req.user), verified);
    if (!verified) assert.equal(output.status, 401);
    const optionalReq = request({}, { authorization: `Bearer ${token}` });
    await new Promise<void>((resolve, reject) => optionalAuthMiddleware(optionalReq, res, (error) => error ? reject(error) : resolve()));
    assert.equal(Boolean(optionalReq.user), verified);
  }
});

test("verified accounts can log in and refresh without losing access", async (t) => {
  const state = fixture(t, pending({ isEmailVerified: true }));
  const login = response();
  await loginUser(request({ email: state.row!.email, password }), login.res);
  assert.equal(login.state.status, 200);
  assert.equal(login.state.body.data.user.isEmailVerified, true);
  assert.equal(state.sessions.length, 1);
  const req = request();
  req.cookies = { refreshToken: generateRefreshToken(state.row!._id.toString(), sessionId) };
  const refresh = response();
  await refreshAccessToken(req, refresh.res);
  assert.equal(refresh.state.status, 200);
  assert.equal(state.rotations, 1);
  assert.deepEqual(refresh.state.cookies, ["accessToken", "refreshToken"]);
});

test("password-reset codes cannot verify email and verification codes cannot reset passwords", async (t) => {
  const state = fixture(t);
  const output = response();
  await createNewPassword(request({ email: state.row!.email, otp, newPassword: password }), output.res);
  assert.equal(output.state.status, 400);
  state.row = pending({ isEmailVerified: true });
  const wrongPurpose = response();
  await createNewPassword(request({ email: state.row!.email, otp, newPassword: password }), wrongPurpose.res);
  assert.equal(wrongPurpose.state.status, 400);
  assert.equal(state.row!.password, passwordHash);
});

test("a resend, expiry or deactivation during verification cannot establish a session", async (t) => {
  const state = fixture(t);
  const update = User.updateOne;
  let mutation: (row: Record<string, any>) => void = () => {};
  t.mock.method(User, "updateOne", (async (filter: any, changes: any) => {
    const result = await update(filter, changes);
    if (changes.$inc) mutation(state.row!);
    return result;
  }) as never);
  for (const mutate of [
    (row: Record<string, any>) => { row.emailOtpHash = "replacement-code"; },
    (row: Record<string, any>) => { row.emailOtpExpiry = new Date(0); },
    (row: Record<string, any>) => { row.isActive = false; },
  ]) {
    mutation = mutate;
    state.row = pending();
    const output = response();
    await verifyEmail(request({ email: state.row.email, otp }), output.res);
    assert.equal(output.state.status, 400);
    assert.equal(state.row!.isEmailVerified, false);
  }
  assert.equal(state.sessions.length, 0);
});

test("successful verification is one-time and expired registrations cannot be revived", async (t) => {
  const state = fixture(t);
  await verifyEmail(request({ email: state.row!.email, otp }), response().res);
  const replay = response();
  await verifyEmail(request({ email: state.row!.email, otp }), replay.res);
  assert.equal(replay.state.status, 400);
  assert.equal(state.sessions.length, 1);
  state.row = pending({ verificationExpiresAt: new Date(0) });
  const expired = response();
  await verifyEmail(request({ email: state.row.email, otp }), expired.res);
  assert.equal(expired.state.status, 410);
  assert.equal(state.row, null);
  assert.equal(state.sessions.length, 1);
});

test("password recovery enforces the attempt budget and revokes sessions only after a valid reset", async (t) => {
  const state = fixture(t, pending({ isEmailVerified: true, emailOtpPurpose: "password-reset", emailOtpAttempts: OTP_MAX_ATTEMPTS }));
  const blocked = response();
  await createNewPassword(request({ email: state.row!.email, otp, newPassword: "NewPassword456" }), blocked.res);
  assert.equal(blocked.state.status, 400);
  assert.equal(state.revokedUsers.length, 0);
  state.row!.emailOtpAttempts = 0;
  const success = response();
  await createNewPassword(request({ email: state.row!.email, otp, newPassword: "NewPassword456" }), success.res);
  assert.equal(success.state.status, 200);
  assert.notEqual(state.row!.password, passwordHash);
  assert.equal(state.row!.emailOtpHash, undefined);
  assert.equal(state.row!.emailOtpAttempts, undefined);
  assert.equal(state.revokedUsers.length, 1);
});
