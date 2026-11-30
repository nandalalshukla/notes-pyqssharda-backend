import assert from "node:assert/strict";
import test from "node:test";
import { Types } from "mongoose";
import { serializeAuthUser } from "../src/utils/serializeAuthUser.js";

test("auth responses expose the canonical _id while preserving the legacy id alias", () => {
  const _id = new Types.ObjectId();
  const serialized = JSON.parse(JSON.stringify(serializeAuthUser({ _id, username: "student" })));
  assert.equal(serialized._id, _id.toHexString());
  assert.equal(serialized.id, serialized._id);
  assert.equal(serialized.username, "student");
  assert.equal("password" in serialized, false);
});
