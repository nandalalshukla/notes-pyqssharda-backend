import type { Request, Response } from "express";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import cloudinary from "../../config/cloudinary.js";
import { findLibraryResource, libraryPartRanges, parseLibraryRange, type LibraryPart } from "../../services/resource/libraryFiles.js";
import { ServiceUnavailableError } from "../../utils/errors/AppError.js";

export async function fetchLibraryPart(part: LibraryPart, start: number, end: number, signal?: AbortSignal) {
  // Signed delivery URLs remain internal to the authenticated backend endpoint.
  const url = cloudinary.url(part.publicId, {
    resource_type: "raw", type: "authenticated", sign_url: true, secure: true,
  });
  const upstream = await fetch(url, {
    headers: { Range: `bytes=${start}-${end}` },
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(60_000)]) : AbortSignal.timeout(60_000),
  });
  if (!upstream.ok) throw new Error(`File store returned ${upstream.status}`);
  const bytes = Buffer.from(await upstream.arrayBuffer());
  if (upstream.status === 206) {
    if (upstream.headers.get("content-range") !== `bytes ${start}-${end}/${part.bytes}` || bytes.length !== end - start + 1) {
      throw new Error("Invalid partial file response");
    }
    return bytes;
  }
  if (bytes.length !== part.bytes) throw new Error("Incomplete file response");
  return bytes.subarray(start, end + 1);
}

export function createLibraryFileHandler(dependencies = {
  lookup: findLibraryResource,
  getPart: fetchLibraryPart,
}) {
  return async (req: Request, res: Response) => {
    res.set({ "Cache-Control": "private, no-store", Vary: "Cookie, Authorization", "X-Content-Type-Options": "nosniff" });
    const resource = dependencies.lookup(req.query.type, req.query.src);
    if (!resource) { res.status(404).end(); return; }
    const range = parseLibraryRange(req.headers.range, resource.bytes);
    if (!range) { res.status(416).set("Content-Range", `bytes */${resource.bytes}`).end(); return; }
    const wanted = libraryPartRanges(resource, range.start, range.end);
    const abort = new AbortController();
    res.on("close", () => abort.abort());
    try {
      // Read the first part before sending headers so storage failures return a proper 503.
      const first = req.method === "HEAD" ? null : await dependencies.getPart(wanted[0].part, wanted[0].start, wanted[0].end, abort.signal);
      const safe = resource.filename.replace(/[\u0000-\u001f\u007f"\\]/g, "_");
      const fallback = safe.replace(/[^\x20-\x7e]/g, "_");
      const encoded = encodeURIComponent(safe).replace(/['()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
      res.status(range.partial ? 206 : 200).set({
        "Content-Type": "application/pdf",
        "Content-Length": String(range.end - range.start + 1),
        "Content-Disposition": `${req.query.download === "1" ? "attachment" : "inline"}; filename="${fallback}"; filename*=UTF-8''${encoded}`,
        "Accept-Ranges": "bytes",
        ...(range.partial ? { "Content-Range": `bytes ${range.start}-${range.end}/${resource.bytes}` } : {}),
      });
      if (req.method === "HEAD") { res.end(); return; }
      async function* body() {
        yield first!;
        for (const item of wanted.slice(1)) {
          yield await dependencies.getPart(item.part, item.start, item.end, abort.signal);
        }
      }
      await pipeline(Readable.from(body()), res);
    } catch {
      if (res.headersSent) { res.destroy(); return; }
      throw new ServiceUnavailableError("The library file store is temporarily unavailable.");
    }
  };
}

export const libraryFile = createLibraryFileHandler();
