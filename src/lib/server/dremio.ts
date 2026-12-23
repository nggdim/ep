import { setTimeout as delay } from "node:timers/promises";
import type { DremioSettings } from "@/lib/connections";
import {
  isDremioPath, MAX_DREMIO_PATH_PARTS, type DremioCatalogItem, type DremioCatalogPage, type DremioColumn, type DremioSearchResult,
} from "@/lib/dremio";
import { fetchApi } from "./api-transport";
import { ConnectionError, readLimited, redact } from "./connections";
import { networkFailure } from "./network-error";

const REQUEST_TIMEOUT_MS = 20000;
export const DREMIO_QUERY_TIMEOUT_MS = 60000;
const POLL_MIN_MS = 150;
const POLL_MAX_MS = 1500;
const CATALOG_PAGE_SIZE = 200;
const SEARCH_LIMIT = 50;
const MAX_PATH_LOOKUPS = 24;
const METADATA_MAX_BYTES = 8 * 1024 * 1024;
const RESULTS_MAX_BYTES = 8 * 1024 * 1024;
const RUNNING = new Set([
  "NOT_SUBMITTED", "STARTING", "RUNNING", "CANCELLATION_REQUESTED", "PLANNING", "PENDING", "METADATA_RETRIEVAL", "QUEUED", "ENGINE_START", "EXECUTION_PLANNING",
]);
// These failures are about access or capacity rather than the SQL, so the model must not try to rewrite the query.
const NOT_A_SQL_ERROR = /\b(RESOURCE|CONNECTION) ERROR|connectivity|(out of|low) memory|cancell?ed|timed out|ExecutionSetupException/i;
const PERMISSION_ERROR = /permission|privilege|not authori[sz]ed|access denied/i;

const ASK_ADMIN = "If this continues, ask an administrator to run Test connection under Dremio in Configuration.";
export const DREMIO_RECONNECT = "Connect to Dremio again with a valid personal access token. The saved one was not accepted; it may have expired or been removed.";

export type DremioRow = Record<string, string | null>;
export type DremioResult = { columns: DremioColumn[]; rows: DremioRow[]; rowCount: number };

type Json = Record<string, unknown>;
const isRecord = (value: unknown): value is Json => Boolean(value) && typeof value === "object" && !Array.isArray(value);

export function quoteDremioPath(path: string[]): string {
  if (!isDremioPath(path)) throw new ConnectionError("Choose a valid Dremio table.");
  return path.map((part) => `"${part.replace(/"/g, "\"\"")}"`).join(".");
}

function sqlText(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

/** Parses result JSON keeping every number as its exact source text, because BIGINT and DECIMAL can exceed double precision. */
export function parseExactJson(input: string): unknown {
  return JSON.parse(input, (_key, value: unknown, context?: { source?: string }) => {
    if (typeof value !== "number") return value;
    const source = context?.source ?? String(value);
    // Doubles arrive as e.g. 1.25E7; short ones expand without losing digits.
    return /e/i.test(source) && source.replace(/e.*$/i, "").replace(/\D/g, "").length <= 17 ? String(value) : source;
  });
}

function cellText(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return typeof value === "object" ? JSON.stringify(value) : String(value);
}

function itemFrom(value: unknown): DremioCatalogItem | null {
  if (!isRecord(value) || typeof value.id !== "string" || !isDremioPath(value.path)) return null;
  const base = { id: value.id, path: [...value.path], name: value.path.at(-1)! };
  if (value.type === "CONTAINER") return { ...base, kind: "folder" };
  if (value.type === "DATASET") return { ...base, kind: "table", view: value.datasetType === "VIRTUAL" };
  if (value.type === "FILE") return { ...base, kind: "file" };
  return null;
}

function catalogItems(value: unknown): DremioCatalogItem[] {
  const order = { folder: 0, table: 1, file: 2 };
  return (Array.isArray(value) ? value : []).map(itemFrom).filter((item) => item !== null)
    .sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
}

export function dremioEndpoint(settings: Pick<DremioSettings, "baseUrl" | "verifySsl" | "caCertificate" | "trustEnv">) {
  return { baseUrl: settings.baseUrl, verifySsl: settings.verifySsl, trustEnv: settings.trustEnv, caCertificate: settings.caCertificate || undefined };
}

/** Read-only Dremio REST v3 client. Every request runs as the user who owns the personal access token. */
export class DremioClient {
  constructor(private settings: Pick<DremioSettings, "baseUrl" | "verifySsl" | "caCertificate" | "trustEnv">, private token: string, private signal: AbortSignal) {}

  attachSignal(signal: AbortSignal) {
    this.signal = AbortSignal.any([this.signal, signal]);
  }

  private async request(method: "GET" | "POST", path: string, body?: unknown, maxBytes = METADATA_MAX_BYTES, signal = this.signal) {
    let response: Response;
    let text: string;
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      response = await fetchApi(
        dremioEndpoint(this.settings),
        `${this.settings.baseUrl}/api/v3${path}`,
        {
          method, redirect: "error", cache: "no-store", signal: AbortSignal.any([signal, timeout]),
          headers: { Authorization: `Bearer ${this.token}`, Accept: "application/json", ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
      );
      text = response.body ? await readLimited(response, maxBytes) : "";
    } catch (error) {
      if (error instanceof ConnectionError) throw new ConnectionError("Dremio returned more data than can be shown. Choose fewer columns or rows.", 413);
      if (signal.aborted) throw new ConnectionError("The Dremio request was cancelled.", 499);
      const { code, hint } = timeout.aborted ? { code: "TIMEOUT", hint: networkFailure(new DOMException("", "TimeoutError")).hint } : networkFailure(error);
      console.error("Dremio request failed", { code, host: new URL(this.settings.baseUrl).host });
      throw new ConnectionError(`Could not reach Dremio (${code}). ${ASK_ADMIN}`, timeout.aborted ? 504 : 502, hint);
    }
    return { status: response.status, text };
  }

  private fail(status: number, text = ""): never {
    const detail = `Dremio returned HTTP ${status}. ${this.upstreamMessage(text)}`.trim();
    if (status !== 401 && status !== 404) console.error("Dremio request was refused", { status, host: new URL(this.settings.baseUrl).host });
    if (status === 401) throw new ConnectionError(DREMIO_RECONNECT, 401, detail);
    if (status === 403) throw new ConnectionError("Your Dremio account does not have access to this item.", 403, detail);
    if (status === 404) throw new ConnectionError("This item was not found in Dremio, or your account cannot see it.", 404, detail);
    if (status === 429) throw new ConnectionError("Dremio is busy right now. Please wait a moment and try again.", 429, detail);
    throw new ConnectionError(`Dremio returned HTTP ${status}. ${ASK_ADMIN}`, 502, detail);
  }

  /** Dremio's own explanation, or what answered instead of Dremio. */
  private upstreamMessage(text: string): string {
    try {
      const value: unknown = JSON.parse(text);
      if (isRecord(value)) return redact([value.errorMessage, value.moreInfo].filter((item) => typeof item === "string" && item).join(" "), [this.token]).slice(0, 500);
    } catch { /* not a Dremio error */ }
    return /^\s*</.test(text) ? "The reply was a web page, so a proxy or login page probably answered instead of Dremio." : "";
  }

  private json(text: string, parse: (value: string) => unknown = JSON.parse): Json {
    let value: unknown;
    try { value = parse(text); } catch { throw new ConnectionError(`Dremio did not return JSON. ${ASK_ADMIN}`, 502, this.upstreamMessage(text) || "The reply was not JSON. Check that the URL points to Dremio itself."); }
    if (!isRecord(value)) throw new ConnectionError("Dremio returned an unexpected response.", 502);
    return value;
  }

  private async get(path: string): Promise<Json> {
    const { status, text } = await this.request("GET", path);
    if (status !== 200) this.fail(status, text);
    return this.json(text);
  }

  async listCatalog(id?: string, pageToken?: string): Promise<DremioCatalogPage> {
    if (id === undefined) {
      const root = await this.get("/catalog");
      if (!Array.isArray(root.data)) throw new ConnectionError("Dremio returned an unexpected catalog. Check that the URL points to the Dremio server.", 502);
      return { items: catalogItems(root.data) };
    }
    if (!id || id.length > 4000 || /^\.+$/.test(id) || /[\u0000-\u001f]/.test(id)) throw new ConnectionError("Choose a valid Dremio folder.");
    const path = `/catalog/${encodeURIComponent(id)}`;
    const query = new URLSearchParams({ maxChildren: String(CATALOG_PAGE_SIZE), ...(pageToken ? { pageToken } : {}) });
    let { status, text } = await this.request("GET", `${path}?${query}`);
    // File-system sources do not support paging.
    if (status === 400 && !pageToken) ({ status, text } = await this.request("GET", path));
    if (status !== 200) this.fail(status, text);
    const folder = this.json(text);
    return {
      items: catalogItems(folder.children),
      ...(typeof folder.nextPageToken === "string" && folder.nextPageToken ? { nextPageToken: folder.nextPageToken } : {}),
    };
  }

  private async lookup(path: string[]): Promise<Json | null> {
    const { status, text } = await this.request("GET", `/catalog/by-path/${path.map(encodeURIComponent).join("/")}`);
    if (status === 404 || status === 400) return null;
    if (status !== 200) this.fail(status, text);
    return this.json(text);
  }

  /** A table's exact path and columns, read from the catalog without running a query. */
  async describeTable(path: string[]): Promise<{ path: string[]; columns: DremioColumn[]; view: boolean }> {
    if (!isDremioPath(path)) throw new ConnectionError("Choose a valid Dremio table.");
    const entity = await this.lookup(path);
    if (!entity) this.fail(404);
    if (entity.entityType !== "dataset" || !isDremioPath(entity.path)) throw new ConnectionError("This Dremio item is not a table or view.", 400);
    const columns = (Array.isArray(entity.fields) ? entity.fields : []).flatMap((field): DremioColumn[] =>
      isRecord(field) && typeof field.name === "string" && isRecord(field.type) && typeof field.type.name === "string"
        ? [{ name: field.name, type: field.type.name }] : []);
    if (!columns.length) throw new ConnectionError("Dremio has no column information for this table yet. Open it once in Dremio, then try again.", 409);
    return { path: [...entity.path], columns, view: entity.type === "VIRTUAL_DATASET" };
  }

  /** Resolves a dotted schema, whose folder names may themselves contain dots, to an exact path. */
  async resolvePath(schema: string, name: string): Promise<string[]> {
    const pieces = schema.split(".");
    if (!schema || pieces.length > MAX_DREMIO_PATH_PARTS * 2) throw new ConnectionError("Choose a valid Dremio table.");
    if (pieces.length === 1) return [schema, name];
    let lookups = 0;
    const walk = async (prefix: string[], start: number): Promise<string[] | null> => {
      if (start === pieces.length) return await this.lookup([...prefix, name]) ? [...prefix, name] : null;
      for (let end = start + 1; end <= pieces.length; end++) {
        const next = [...prefix, pieces.slice(start, end).join(".")];
        if (!isDremioPath(next)) continue;
        if (++lookups > MAX_PATH_LOOKUPS) throw new ConnectionError("Could not locate this table from search. Browse to it in the folder list instead.", 404);
        if (!await this.lookup(next)) continue;
        const found = await walk(next, end);
        if (found) return found;
      }
      return null;
    };
    const path = await walk([], 0);
    if (!path) this.fail(404);
    return path;
  }

  async searchTables(query: string): Promise<{ results: DremioSearchResult[]; truncated: boolean }> {
    const terms = query.trim().toLowerCase().split(/\s+/).filter(Boolean).slice(0, 5);
    if (!terms.length || query.length > 100 || /[\u0000-\u001f\\]/.test(query)) throw new ConnectionError("Search with 1 to 100 characters of a table or folder name.");
    const matches = terms.map((term) => `POSITION(${sqlText(term)} IN LOWER(CONCAT(TABLE_SCHEMA, '.', TABLE_NAME))) > 0`);
    const { rows } = await this.runSql(`SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM INFORMATION_SCHEMA."TABLES"
WHERE TABLE_TYPE <> 'SYSTEM_TABLE' AND ${matches.join(" AND ")}
ORDER BY TABLE_NAME, TABLE_SCHEMA LIMIT ${SEARCH_LIMIT + 1}`, { limit: SEARCH_LIMIT + 1 });
    return {
      results: rows.slice(0, SEARCH_LIMIT).map((row) => ({ schema: row.TABLE_SCHEMA ?? "", name: row.TABLE_NAME ?? "", view: row.TABLE_TYPE === "VIEW" })),
      truncated: rows.length > SEARCH_LIMIT,
    };
  }

  /** Submits SQL, waits for the job and reads the first rows. The job is cancelled if this request stops early. */
  async runSql(sql: string, options: { limit: number; exposeQueryErrors?: boolean; timeoutMs?: number }): Promise<DremioResult> {
    const timeoutMs = options.timeoutMs ?? DREMIO_QUERY_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([this.signal, timeout]);
    let jobId: string | undefined;
    const queryError = (message: unknown): never => {
      const detail = redact(String(message ?? ""), [this.token]).split("\n").map((line) => line.trim()).find(Boolean)?.slice(0, 300) ?? "";
      // Quoted names come from the query itself and must not affect the classification.
      const kind = detail.replace(/'[^']*'|"[^"]*"/g, "");
      if (PERMISSION_ERROR.test(kind)) throw new ConnectionError("Your Dremio account does not have permission to read this data.", 403, detail);
      if (options.exposeQueryErrors && detail && !NOT_A_SQL_ERROR.test(kind)) throw new ConnectionError(`Query failed: ${detail}`, 400);
      // The job id lets an administrator find the full error on Dremio's Jobs page.
      const job = jobId ? ` (Dremio job ${jobId})` : "";
      console.error("Dremio query failed", { job: jobId ?? "not created" });
      throw new ConnectionError(`Dremio could not run this query${job}. Try again, or choose a different table.`, 502, detail);
    };
    let settled = false;
    try {
      const submitted = await this.request("POST", "/sql", { sql }, METADATA_MAX_BYTES, signal);
      if (submitted.status === 400) queryError(this.json(submitted.text).errorMessage);
      if (submitted.status !== 200) this.fail(submitted.status, submitted.text);
      const id = this.json(submitted.text).id;
      if (typeof id !== "string" || !/^[A-Za-z0-9-]{1,100}$/.test(id)) throw new ConnectionError("Dremio did not return a query job.", 502);
      jobId = id;
      let wait = POLL_MIN_MS;
      let rowCount = 0;
      while (true) {
        const polled = await this.request("GET", `/job/${id}`, undefined, METADATA_MAX_BYTES, signal);
        if (polled.status !== 200) this.fail(polled.status, polled.text);
        const job = this.json(polled.text);
        if (job.jobState === "COMPLETED") { rowCount = Number(job.rowCount) || 0; settled = true; break; }
        if (job.jobState === "FAILED") { settled = true; queryError(job.errorMessage); }
        if (job.jobState === "CANCELED") { settled = true; throw new ConnectionError(`Dremio cancelled this query (job ${id}).`, 502, redact(String(job.cancellationReason ?? ""), [this.token]).slice(0, 500)); }
        if (!RUNNING.has(String(job.jobState))) throw new ConnectionError("Dremio returned an unexpected query state.", 502);
        await delay(wait, undefined, { signal });
        wait = Math.min(POLL_MAX_MS, wait * 1.5);
      }
      const page = await this.request("GET", `/job/${id}/results?offset=0&limit=${Math.min(500, options.limit)}`, undefined, RESULTS_MAX_BYTES, signal);
      if (page.status !== 200) this.fail(page.status, page.text);
      const body = this.json(page.text, parseExactJson);
      const columns = (Array.isArray(body.schema) ? body.schema : []).flatMap((field): DremioColumn[] =>
        isRecord(field) && typeof field.name === "string" ? [{ name: field.name, type: isRecord(field.type) ? String(field.type.name ?? "") : "" }] : []);
      const rows = (Array.isArray(body.rows) ? body.rows : []).filter(isRecord).map((row) => {
        // The REST API can omit null fields, so every schema column is filled in.
        const names = columns.length ? columns.map((column) => column.name) : Object.keys(row);
        return Object.fromEntries(names.map((name) => [name, cellText(row[name])]));
      });
      return { columns, rows, rowCount: Math.max(rowCount, rows.length) };
    } catch (error) {
      if (this.signal.aborted) throw new ConnectionError("The Dremio request was cancelled.", 499);
      if (timeout.aborted) throw new ConnectionError(`The Dremio query timed out after ${timeoutMs / 1000} seconds. Ask a more focused question or try again.`, 504,
        jobId ? `Dremio job ${jobId} was still running. The engine may be starting, busy or stopped.` : "Dremio did not accept the query in time.");
      throw error;
    } finally {
      if (jobId && !settled) {
        // The caller's signal may already be aborted, so the cancel request uses its own.
        await this.request("POST", `/job/${jobId}/cancel`, undefined, METADATA_MAX_BYTES, AbortSignal.timeout(5000))
          .catch(() => { console.error("Dremio job cancellation could not be confirmed."); });
      }
    }
  }
}
