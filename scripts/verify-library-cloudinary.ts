import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import cloudinary from "../src/config/cloudinary.js";
import { libraryResources } from "../src/data/libraryResources.js";
import { fetchLibraryPart } from "../src/controllers/resource/libraryFile.controller.js";
import { libraryPartRanges } from "../src/services/resource/libraryFiles.js";

const entries = Object.entries(libraryResources);
assert.ok(entries.length > 0, "Run library:upload first");
const sample = entries[0][1].parts[0];
const unsigned = cloudinary.url(sample.publicId, { resource_type: "raw", type: "authenticated", secure: true });
const denied = await fetch(unsigned, { signal: AbortSignal.timeout(30_000) });
await denied.body?.cancel();
assert.ok([401, 403, 404].includes(denied.status), "Unsigned asset URL must not expose a protected PDF");
console.log("PASS unsigned Cloudinary URL is blocked");
const root = resolve("../notesandpyqsharda-frontend/private-resources");
for (const [src, resource] of [entries[0], entries.find(([, item]) => item.parts.length > 1)!]) {
  assert.ok(resource, "Expected a multi-part PDF");
  const local = await readFile(resolve(root, src.slice(1)));
  const start = resource.parts.length > 1 ? resource.parts[0].bytes - 16 : 0;
  const end = Math.min(start + 31, resource.bytes - 1);
  const result = [];
  for (const item of libraryPartRanges(resource, start, end)) {
    result.push(await fetchLibraryPart(item.part, item.start, item.end));
  }
  assert.deepEqual(Buffer.concat(result), local.subarray(start, end + 1));
  console.log(`PASS original byte range ${resource.parts.length > 1 ? "across storage parts" : "from a single part"}`);
}
console.log(JSON.stringify({ files: entries.length, bytes: entries.reduce((sum, [, item]) => sum + item.bytes, 0), cloudinaryParts: entries.reduce((sum, [, item]) => sum + item.parts.length, 0) }));
