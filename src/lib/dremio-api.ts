import type { DremioCatalogPage, DremioPreview, DremioSearchResult, DremioSessionStatus, DremioTableInfo } from "./dremio";

export class DremioApiError extends Error {
  constructor(message: string, public status: number) { super(message); }
}

async function call<T>(path: string, method: "GET" | "POST" | "DELETE", body?: unknown, signal?: AbortSignal): Promise<T> {
  let response: Response;
  try {
    response = await fetch(`/api/dremio/${path}`, {
      method, cache: "no-store", signal,
      ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw new DremioApiError("Could not reach the server. Check your connection and try again.", 0);
  }
  const result: unknown = await response.json().catch(() => null);
  if (!response.ok || result === null) {
    const message = result && typeof result === "object" && "error" in result && typeof result.error === "string" ? result.error : `The request failed (HTTP ${response.status}).`;
    throw new DremioApiError(message, response.status);
  }
  return result as T;
}

export type DremioTableRef = { path: string[] } | { schema: string; name: string };

export const dremioApi = {
  status: (signal?: AbortSignal) => call<DremioSessionStatus>("session", "GET", undefined, signal),
  connect: (token: string) => call<DremioSessionStatus>("session", "POST", { token }),
  disconnect: () => call<DremioSessionStatus>("session", "DELETE"),
  catalog: (id?: string, pageToken?: string) => call<DremioCatalogPage>("catalog", "POST", { ...(id ? { id } : {}), ...(pageToken ? { pageToken } : {}) }),
  search: (query: string, signal?: AbortSignal) => call<{ results: DremioSearchResult[]; truncated: boolean }>("search", "POST", { query }, signal),
  table: (table: DremioTableRef, signal?: AbortSignal) => call<DremioTableInfo>("table", "POST", table, signal),
  preview: (path: string[], signal?: AbortSignal) => call<DremioPreview>("table", "POST", { path, preview: true }, signal),
};
