import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Request, Response } from "express";

Object.assign(process.env, {
  NODE_ENV: "test",
  MONGO_URI: "mongodb://127.0.0.1:27017/admin-users-test",
  MONGO_DB_NAME: "admin-users-test",
  ACCESS_TOKEN_SECRET: "test-access-secret-with-more-than-32-characters",
  REFRESH_TOKEN_SECRET: "test-refresh-secret-with-more-than-32-characters",
  VERIFY_EMAIL_TOKEN_SECRET: "test-verification-secret-with-more-than-32-characters",
  CLOUDINARY_CLOUD_NAME: "test",
  CLOUDINARY_API_KEY: "test",
  CLOUDINARY_API_SECRET: "test",
  RESEND_API_KEY: "re_test_only",
  DOTENV_CONFIG_QUIET: "true",
});

const { User } = await import("../src/models/users/user.model.js");
const { fetchAllUsers } = await import(
  "../src/controllers/admin-controllers/userManagement.js"
);

function mockFindChain(rows: unknown[], calls: Record<string, unknown>) {
  return {
    select(value: string) {
      calls.select = value;
      return this;
    },
    sort(value: unknown) {
      calls.sort = value;
      return this;
    },
    skip(value: number) {
      calls.skip = value;
      return this;
    },
    limit(value: number) {
      calls.limit = value;
      return this;
    },
    lean: async () => rows,
  };
}

function createResponse() {
  const state = { status: 0, body: undefined as any };
  const res = {
    status(code: number) {
      state.status = code;
      return this;
    },
    json(payload: unknown) {
      state.body = payload;
      return this;
    },
  } as unknown as Response;
  return { res, state };
}

function setupUserMocks(
  t: TestContext,
  options: {
    rows?: unknown[];
    aggregateResult?: unknown[];
    filteredCount?: number;
  },
) {
  const calls: Record<string, unknown> = {
    countDocumentsCalls: 0,
    aggregatePipelines: [] as unknown[],
  };

  t.mock.method(User, "find", ((filter: unknown) => {
    calls.findFilter = filter;
    return mockFindChain(options.rows ?? [], calls);
  }) as never);

  t.mock.method(User, "aggregate", (async (pipeline: unknown[]) => {
    (calls.aggregatePipelines as unknown[]).push(pipeline);
    return options.aggregateResult ?? [];
  }) as never);

  t.mock.method(User, "countDocuments", (async (filter: unknown) => {
    calls.countDocumentsCalls = (calls.countDocumentsCalls as number) + 1;
    calls.countFilter = filter;
    return options.filteredCount ?? 0;
  }) as never);

  return calls;
}

test("fetchAllUsers returns paginated users and global aggregate counts without extra countDocuments", async (t) => {
  const pageUsers = Array.from({ length: 50 }, (_, index) => ({
    _id: `user-${index}`,
    isEmailVerified: true,
    isActive: true,
  }));
  const calls = setupUserMocks(t, {
    rows: pageUsers,
    aggregateResult: [
      { total: 544, active: 540, inactive: 4, emailVerified: 544 },
    ],
  });

  const req = { query: { page: "1", limit: "50" } } as unknown as Request;
  const { res, state } = createResponse();

  await fetchAllUsers(req, res);

  assert.equal(state.status, 200);
  assert.equal(state.body.success, true);
  assert.equal(state.body.users.length, 50);
  assert.deepEqual(state.body.counts, {
    total: 544,
    active: 540,
    inactive: 4,
    emailVerified: 544,
  });
  assert.deepEqual(state.body.pagination, {
    page: 1,
    limit: 50,
    total: 544,
    totalPages: 11,
    hasMore: true,
  });
  assert.equal(calls.skip, 0);
  assert.equal(calls.limit, 50);
  assert.equal(calls.countDocumentsCalls, 0);
  assert.equal((calls.aggregatePipelines as unknown[]).length, 1);

  const pipeline = (calls.aggregatePipelines as any[])[0];
  assert.equal(pipeline[0].$group._id, null);
  assert.deepEqual(pipeline[0].$group.emailVerified, {
    $sum: { $cond: [{ $eq: ["$isEmailVerified", true] }, 1, 0] },
  });
});

test("fetchAllUsers defaults counts to zero when users collection is empty", async (t) => {
  setupUserMocks(t, {
    rows: [],
    aggregateResult: [],
  });

  const req = { query: {} } as unknown as Request;
  const { res, state } = createResponse();

  await fetchAllUsers(req, res);

  assert.equal(state.status, 200);
  assert.deepEqual(state.body.counts, {
    total: 0,
    active: 0,
    inactive: 0,
    emailVerified: 0,
  });
  assert.deepEqual(state.body.pagination, {
    page: 1,
    limit: 50,
    total: 0,
    totalPages: 0,
    hasMore: false,
  });
});

test("fetchAllUsers scopes pagination total to filter while keeping global aggregate counts", async (t) => {
  const calls = setupUserMocks(t, {
    rows: [{ _id: "u1", name: "Alice", isEmailVerified: true, isActive: true }],
    aggregateResult: [
      { total: 544, active: 540, inactive: 4, emailVerified: 544 },
    ],
    filteredCount: 3,
  });

  const req = {
    query: { page: "2", limit: "2", query: "alice", isActive: "true" },
  } as unknown as Request;
  const { res, state } = createResponse();

  await fetchAllUsers(req, res);

  assert.equal(state.status, 200);
  assert.equal(calls.countDocumentsCalls, 1);
  assert.equal(calls.skip, 2);
  assert.equal(calls.limit, 2);
  assert.deepEqual(state.body.counts, {
    total: 544,
    active: 540,
    inactive: 4,
    emailVerified: 544,
  });
  assert.deepEqual(state.body.pagination, {
    page: 2,
    limit: 2,
    total: 3,
    totalPages: 2,
    hasMore: false,
  });
});
