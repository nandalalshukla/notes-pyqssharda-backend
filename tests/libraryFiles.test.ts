import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events";
import express from "express";
import { findLibraryResource, libraryPartRanges, parseLibraryRange, type LibraryResource } from "../src/services/resource/libraryFiles.js";

Object.assign(process.env, {
  NODE_ENV: "test", MONGO_URI: "mongodb://127.0.0.1/test", MONGO_DB_NAME: "test",
  ACCESS_TOKEN_SECRET: "test-access-secret-with-more-than-32-characters",
  REFRESH_TOKEN_SECRET: "test-refresh-secret-with-more-than-32-characters",
  VERIFY_EMAIL_TOKEN_SECRET: "test-verification-secret-with-more-than-32-characters",
  CLOUDINARY_CLOUD_NAME: "test", CLOUDINARY_API_KEY: "test", CLOUDINARY_API_SECRET: "test", DOTENV_CONFIG_QUIET: "true",
});
const { createLibraryFileHandler } = await import("../src/controllers/resource/libraryFile.controller.js");
const { default: resourcesRouter } = await import("../src/routes/users-routes/resources.route.js");
const sample: LibraryResource = {
  filename: "100% #1 & C++ — हिन्दी.pdf", bytes: 16, sha256: "test",
  parts: [{ publicId: "first.pdf", bytes: 8 }, { publicId: "second.pdf", bytes: 8 }],
};

test("single byte ranges, suffixes and cross-part offsets retain original PDF positions", () => {
  assert.deepEqual(parseLibraryRange(undefined, 16), { start: 0, end: 15, partial: false });
  assert.deepEqual(parseLibraryRange("bytes=6-10", 16), { start: 6, end: 10, partial: true });
  assert.deepEqual(parseLibraryRange("bytes=-3", 16), { start: 13, end: 15, partial: true });
  assert.deepEqual(parseLibraryRange("bytes=10-", 16), { start: 10, end: 15, partial: true });
  assert.deepEqual(libraryPartRanges(sample, 6, 10).map((x) => [x.part.publicId, x.start, x.end]), [["first.pdf", 6, 7], ["second.pdf", 0, 2]]);
  for (const range of ["bytes=16-", "bytes=8-2", "bytes=-0", "bytes=0-1,4-5", "bytes=9007199254740992-", "nonsense"]) {
    assert.equal(parseLibraryRange(range, 16), null);
  }
  assert.equal(parseLibraryRange(undefined, 0), null);
});

test("only registered notes/syllabus paths can be fetched, with no traversal or URL input", () => {
  for (const src of ["/Notes/../secret.pdf", "/Notes/./secret.pdf", "/Notes/%2e%2e/secret.pdf", "/Notes/..\\secret.pdf", "/Syllabus/nope.pdf", "https://example.com/file.pdf", "/Notes/__proto__.pdf"]) {
    assert.equal(findLibraryResource("notes", src), null);
  }
  assert.equal(findLibraryResource("notes", ["/Notes/file.pdf"]), null);
  assert.equal(findLibraryResource("pyqs", "/Notes/file.pdf"), null);
});

test("backend streams the original PDF and cross-part ranges with private headers and Unicode names", async () => {
  const contents = [Buffer.from("%PDF-1.7"), Buffer.from("rest pdf")];
  const app = express();
  app.get("/file", createLibraryFileHandler({
    lookup: () => sample,
    getPart: async (part, start, end) => contents[part.publicId === "first.pdf" ? 0 : 1].subarray(start, end + 1),
  }));
  app.get("/missing", createLibraryFileHandler({ lookup: () => null, getPart: async () => { assert.fail("No storage request"); } }));
  app.get("/outage", createLibraryFileHandler({ lookup: () => sample, getPart: async () => { throw new Error("Do not expose signed URLs"); } }));
  app.use("/resources", resourcesRouter);
  app.use((error: { statusCode?: number }, _req: express.Request, res: express.Response, _next: express.NextFunction) => res.status(error.statusCode || 500).end());
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const full = await fetch(base + "/file?download=1");
    assert.equal(full.status, 200);
    assert.equal(full.headers.get("content-type"), "application/pdf");
    assert.equal(full.headers.get("cache-control"), "private, no-store");
    assert.equal(full.headers.get("content-length"), "16");
    assert.ok(full.headers.get("content-disposition")!.startsWith("attachment;"));
    assert.equal(decodeURIComponent(full.headers.get("content-disposition")!.split("filename*=UTF-8''")[1]), sample.filename);
    assert.equal(await full.text(), "%PDF-1.7rest pdf");
    const partial = await fetch(base + "/file", { headers: { Range: "bytes=6-10" } });
    assert.equal(partial.status, 206);
    assert.equal(partial.headers.get("content-range"), "bytes 6-10/16");
    assert.equal(await partial.text(), ".7res");
    const invalid = await fetch(base + "/file", { headers: { Range: "bytes=100-" } });
    assert.equal(invalid.status, 416);
    assert.equal(invalid.headers.get("content-range"), "bytes */16");
    assert.equal((await fetch(base + "/missing")).status, 404);
    assert.equal((await fetch(base + "/outage")).status, 503);
    const unauthorized = await fetch(base + "/resources/library-file?type=notes&src=/Notes/test.pdf");
    assert.equal(unauthorized.status, 401);
    assert.equal(unauthorized.headers.get("cache-control"), "private, no-store");
  } finally { server.closeAllConnections(); await new Promise<void>((done) => server.close(() => done())); }
});
