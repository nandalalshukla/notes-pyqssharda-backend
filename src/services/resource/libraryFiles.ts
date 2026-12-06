import { libraryResources } from "../../data/libraryResources.js";

export interface LibraryPart { publicId: string; bytes: number }
export interface LibraryResource {
  filename: string;
  bytes: number;
  sha256: string;
  parts: LibraryPart[];
}

export function findLibraryResource(type: unknown, src: unknown): LibraryResource | null {
  const root = type === "notes" ? "/Notes/" : type === "syllabus" ? "/Syllabus/" : null;
  if (!root || typeof src !== "string" || !src.startsWith(root) || !src.endsWith(".pdf") ||
      src.includes("\\") || src.split("/").slice(1).some((part) => !part || part === "." || part === "..")) return null;
  return Object.prototype.hasOwnProperty.call(libraryResources, src) ? libraryResources[src] : null;
}

/** One HTTP byte range, including suffix/open-ended ranges; null means unsatisfiable. */
export function parseLibraryRange(header: string | undefined, size: number) {
  if (size <= 0) return null;
  if (!header) return { start: 0, end: size - 1, partial: false };
  const match = /^bytes=(\d*)-(\d*)$/.exec(header);
  if (!match || (!match[1] && !match[2])) return null;
  const first = Number(match[1]);
  const last = Number(match[2]);
  if ((match[1] && !Number.isSafeInteger(first)) || (match[2] && !Number.isSafeInteger(last))) return null;
  const start = match[1] ? first : Math.max(0, size - last);
  const end = match[1] && match[2] ? Math.min(last, size - 1) : size - 1;
  if (start >= size || end < start || (!match[1] && last === 0)) return null;
  return { start, end, partial: true };
}

export function libraryPartRanges(resource: LibraryResource, start: number, end: number) {
  let offset = 0;
  return resource.parts.flatMap((part) => {
    const first = offset;
    offset += part.bytes;
    if (start >= offset || end < first) return [];
    return [{ part, start: Math.max(0, start - first), end: Math.min(part.bytes - 1, end - first) }];
  });
}
