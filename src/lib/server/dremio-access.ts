import type { DremioSettings } from "@/lib/connections";
import { checkRequestOrigin, configurationError, ConnectionError, loadSavedDremio, readConfigurationBody } from "./connections";
import { DremioClient } from "./dremio";
import { requireDremioSession, type DremioSession } from "./dremio-session";

const WINDOW_MS = 60000;
const MAX_KEYS = 1000;

/** Fixed-window limit per key, with a cap on simultaneous requests. */
export function createDremioLimiter(perMinute: number, concurrent: number) {
  const entries = new Map<string, { windowStart: number; started: number; active: number }>();
  return (key: string): (() => void) => {
    const now = Date.now();
    let entry = entries.get(key);
    if (!entry) {
      if (entries.size >= MAX_KEYS) for (const [name, item] of entries) if (!item.active && now - item.windowStart >= WINDOW_MS) entries.delete(name);
      if (entries.size >= MAX_KEYS) throw new ConnectionError("Dremio browsing is busy. Please try again in a minute.", 429);
      entry = { windowStart: now, started: 0, active: 0 };
      entries.set(key, entry);
    }
    if (now - entry.windowStart >= WINDOW_MS) { entry.windowStart = now; entry.started = 0; }
    if (entry.active >= concurrent || entry.started >= perMinute) throw new ConnectionError("Too many Dremio requests at once. Please wait a moment and try again.", 429);
    entry.active++;
    entry.started++;
    const current = entry;
    return () => { current.active--; };
  };
}

// Catalog reads are light metadata requests; searches and previews each run a Dremio job.
const limits = { connect: createDremioLimiter(20, 5), catalog: createDremioLimiter(240, 8), query: createDremioLimiter(30, 3) };
export type DremioLimit = keyof typeof limits;

export function checkDremioOrigin(request: Request) {
  checkRequestOrigin(request);
  if (request.headers.get("sec-fetch-site") === "cross-site") throw new ConnectionError("Cross-site Dremio requests are not allowed.", 403);
}

export function acquireDremio(limit: DremioLimit, key: string) {
  return limits[limit](key);
}

export function dremioJson(body: unknown, headers: Record<string, string> = {}) {
  return Response.json(body, { headers: { "Cache-Control": "no-store", ...headers } });
}

/** Shared handling for signed-in Dremio routes: origin, session, limits and safe errors. */
export async function withDremio(request: Request, limitFor: (body: Record<string, unknown>) => DremioLimit, handle: (context: {
  body: Record<string, unknown>; client: DremioClient; settings: DremioSettings; session: DremioSession;
}) => Promise<unknown>): Promise<Response> {
  let release: (() => void) | undefined;
  try {
    checkDremioOrigin(request);
    const settings = await loadSavedDremio();
    const session = requireDremioSession(request, settings);
    const body = await readConfigurationBody(request);
    release = acquireDremio(limitFor(body), session.owner);
    return dremioJson(await handle({ body, settings, session, client: new DremioClient(settings, session.token, request.signal) }));
  } catch (error) { return configurationError(error); } finally { release?.(); }
}
