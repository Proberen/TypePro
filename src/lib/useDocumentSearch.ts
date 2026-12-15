import { useLayoutEffect, useRef, useState } from "react";
import type { SearchHit, SearchResult } from "./types";

type Search = (query: string, limit: number) => Promise<SearchResult>;
type Open = (hits: SearchHit[]) => void;
interface Results { hits: SearchHit[]; pending: boolean; error?: string }

// One request per query. Enter skips the debounce but never opens the previous list.
export function searchRequest(load: () => Promise<SearchResult>, show: (result: Results) => void, delay: number) {
  let active = true, started = false;
  let open: Open | undefined;
  const timer = setTimeout(run, delay);
  async function run() {
    if (started || !active) return;
    started = true;
    clearTimeout(timer);
    let results: SearchHit[];
    try {
      ({ results } = await load());
    } catch (e) {
      if (active) show({ hits: [], pending: false, error: e instanceof Error ? e.message : String(e) });
      return;
    }
    if (!active) return;
    show({ hits: results, pending: false });
    open?.(results);
  }
  return {
    submit(fn: Open) { open = fn; void run(); },
    cancelSubmit() { open = undefined; },
    dispose() { active = false; clearTimeout(timer); },
  };
}

export function useDocumentSearch(query: string | null, limit: number, search: Search) {
  const [result, setResult] = useState<Results>({ hits: [], pending: false });
  const request = useRef<ReturnType<typeof searchRequest> | null>(null);
  useLayoutEffect(() => {
    setResult({ hits: [], pending: query !== null });
    if (query === null) return;
    const current = searchRequest(() => search(query, limit), setResult, query ? 80 : 0);
    request.current = current;
    return () => { current.dispose(); request.current = null; };
  }, [query, limit, search]);
  return {
    ...result,
    submit(open: Open) {
      if (result.pending) request.current?.submit(open);
      else if (!result.error) open(result.hits);
    },
    cancelSubmit() { request.current?.cancelSubmit(); },
  };
}
