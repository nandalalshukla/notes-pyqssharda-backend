import assert from "node:assert/strict";
import test from "node:test";
import { User } from "../src/models/users/user.model.js";
import { registerSchema, shardaEmailSchema } from "../src/validators/users-zod/register.zod.js";
import { loginSchema } from "../src/validators/users-zod/login.zod.js";
import { forgotPasswordSchema, createNewPasswordSchema } from "../src/validators/users-zod/forgotPswd.zod.js";
import { verifyEmailSchema, resendOtpSchema } from "../src/validators/users-zod/verifyEmail.zod.js";
import { validateMiddleware } from "../src/middlewares/auth/validate.middleware.js";
import type { Request, Response } from "express";

const allowed = [
  "staff@sharda.ac.in", "student@ug.sharda.ac.in", "student@pg.sharda.ac.in",
  "researcher@research.sharda.ac.in", "staff@faculty.sharda.ac.in",
  "person@dept.research.sharda.ac.in", "first.last+notes@pg.sharda.ac.in",
  "person@1.sharda.ac.in", "person@post-grad.sharda.ac.in",
  `person@${"a".repeat(63)}.sharda.ac.in`,
  "  Person@PG.SHARDA.AC.IN  ",
];
const denied = [
  "person@gmail.com", "person@fakesharda.ac.in", "person@notsharda.ac.in",
  "person@sharda.ac.in.evil.com", "person@ug.sharda.ac.in.evil.com",
  "person@sharda-ac.in", "person@sharda.ac.inn", "person@.sharda.ac.in",
  "person@pg..sharda.ac.in", "person@-pg.sharda.ac.in", "person@pg-.sharda.ac.in",
  "person@pg_sharda.ac.in", "person@sharda.ac.in.", "person@@sharda.ac.in",
  "@sharda.ac.in", "person.sharda.ac.in", "person@", "", "sharda.ac.in",
  "person@sharda.ac.in\r\nBcc:other@example.com", "person @sharda.ac.in",
  `person@${"a".repeat(64)}.sharda.ac.in`,
  `person@${("a".repeat(60) + ".").repeat(4)}sharda.ac.in`,
];
const password = "StrongPassword123";
const payload = { name: "Test Person", username: "testperson", password, confirmPassword: password,
  otp: "123456", newPassword: password, confirmNewPassword: password };
const schemas = [registerSchema, loginSchema, forgotPasswordSchema, createNewPasswordSchema, verifyEmailSchema, resendOtpSchema];

test("all auth schemas and the database accept the root and any valid Sharda subdomain", () => {
  for (const email of allowed) {
    const expected = email.trim().toLowerCase();
    assert.equal(shardaEmailSchema.parse(email), expected);
    for (const schema of schemas) {
      assert.equal(schema.parse({ ...payload, email }).email, expected);
    }
    const user = new User({ ...payload, email });
    assert.equal(user.validateSync(), undefined, email);
    assert.equal(user.email, expected);
    assert.equal(user.isEmailVerified, false);
  }
});

test("all auth schemas and the database reject lookalikes, external domains and malformed addresses", () => {
  for (const email of denied) {
    assert.equal(shardaEmailSchema.safeParse(email).success, false, email);
    for (const schema of schemas) {
      assert.equal(schema.safeParse({ ...payload, email }).success, false, email);
    }
    assert.ok(new User({ ...payload, email }).validateSync()?.errors.email, email);
  }
});

test("the API passes normalized validated data to controllers and rejects domain bypasses", () => {
  const req = { body: { email: " Person@PG.SHARDA.AC.IN ", password, isEmailVerified: true } } as Request;
  let nextCalls = 0;
  validateMiddleware(loginSchema)(req, {} as Response, () => { nextCalls++; });
  assert.equal(nextCalls, 1);
  assert.deepEqual(req.body, { email: "person@pg.sharda.ac.in", password });
  let status = 0;
  const res = { status(code: number) { status = code; return this; }, json() { return this; } } as Response;
  req.body.email = "person@sharda.ac.in.evil.com";
  validateMiddleware(loginSchema)(req, res, () => { nextCalls++; });
  assert.equal(status, 400);
  assert.equal(nextCalls, 1);
});
