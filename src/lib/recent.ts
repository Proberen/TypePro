export interface RecentDocument {
  id: string;
  openedAt: string;
}

const STORAGE_KEY = "typepro.recent.v1";
let cached: RecentDocument[] | null = null;

export function readRecentDocuments(): RecentDocument[] {
  if (cached) return cached;
  try {
    const value: unknown = JSON.parse(localStorage.getItem(STORAGE_KEY) || "[]");
    if (!Array.isArray(value)) return (cached = []);
    const seen = new Set<string>();
    cached = value
      .filter((e): e is RecentDocument => e && typeof e.id === "string" && e.id.length > 0 && typeof e.openedAt === "string" && Number.isFinite(Date.parse(e.openedAt)))
      .sort((a, b) => Date.parse(b.openedAt) - Date.parse(a.openedAt))
      .filter((e) => (seen.has(e.id) ? false : (seen.add(e.id), true)))
      .slice(0, 100);
    return cached;
  } catch {
    return (cached = []);
  }
}

export function recordRecentDocument(id: string): void {
  if (!id) return;
  const recent = [{ id, openedAt: new Date().toISOString() }, ...readRecentDocuments().filter((e) => e.id !== id)].slice(0, 100);
  cached = recent;
  try { localStorage.setItem(STORAGE_KEY, JSON.stringify(recent)); } catch { /* local preference */ }
}
