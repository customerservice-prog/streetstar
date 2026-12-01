// Shared by the database and client without importing server-only dependencies.
export const VIDEOS_PER_PAGE = 10;
export const MAX_VIDEO_PAGE = 100000;

export function normalizeVideoPage(value: unknown): number {
  if (typeof value === "string") {
    if (!/^\d+$/.test(value)) return 1;
    value = Number(value);
  }
  return typeof value === "number" && Number.isSafeInteger(value)
    ? Math.min(MAX_VIDEO_PAGE, Math.max(1, value))
    : 1;
}

export function videoPageNumbers(page: number, pageCount: number): number[] {
  const first = Math.max(1, Math.min(pageCount - 4, page - 2));
  return Array.from({ length: Math.min(pageCount, 5) }, (_, i) => first + i);
}
