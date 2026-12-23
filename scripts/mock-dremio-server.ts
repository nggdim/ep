import { createServer, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";

/**
 * A small Dremio REST v3 server for trying Dremio Research without a real Dremio. SQL runs in in-memory SQLite, so
 * results are real, but only common SQL works; it does not reproduce Dremio's full dialect.
 *
 *   npm run mock:dremio -- --port 9047
 * then set the Dremio URL to http://127.0.0.1:9047 and connect with the token `mock-analyst` or `mock-restricted`.
 */
export const MOCK_TOKENS = { "mock-analyst": "Sees every folder.", "mock-restricted": "Cannot open Finance or see its tables." } as const;

type Column = { name: string; type: string };
type Table = { path: string[]; view?: boolean; columns: Column[]; rows: (string | number | null)[][] };

const regions = ["Hong Kong", "Singapore", "Tokyo", "Sydney"];
const segments = ["Retail", "Wholesale", "Online"];
const orders = Array.from({ length: 120 }, (_, index) => [
  1000 + index, 1 + (index * 7) % 12,
  `${2025 + Math.floor(index / 72)}-${String(1 + Math.floor((index % 72) / 6)).padStart(2, "0")}-${String(1 + (index * 5) % 28).padStart(2, "0")}`,
  regions[index % 4], segments[index % 3], 1 + (index * 3) % 9, Number((120 + (index * 37.35) % 900).toFixed(2)),
]);
export const MOCK_TABLES: Table[] = [
  {
    path: ["Sales", "Europe & Asia", "orders"], view: true, rows: orders,
    columns: [
      { name: "order_id", type: "BIGINT" }, { name: "customer_id", type: "INTEGER" }, { name: "order_date", type: "DATE" }, { name: "region", type: "VARCHAR" },
      { name: "segment", type: "VARCHAR" }, { name: "quantity", type: "INTEGER" }, { name: "amount", type: "DECIMAL" },
    ],
  },
  {
    path: ["Sales", "Europe & Asia", "customers"], view: true,
    columns: [{ name: "customer_id", type: "INTEGER" }, { name: "customer_name", type: "VARCHAR" }, { name: "country", type: "VARCHAR" }],
    rows: Array.from({ length: 12 }, (_, index) => [index + 1, `Customer ${index + 1}`, regions[index % 4]]),
  },
  {
    path: ["Samples", "samples.dremio.com", "city weather.csv"],
    columns: [{ name: "station", type: "VARCHAR" }, { name: "day", type: "DATE" }, { name: "high_temp", type: "DOUBLE" }],
    rows: Array.from({ length: 80 }, (_, index) => [`ST${index % 5}`, `2026-0${1 + index % 6}-1${index % 9}`, 15 + index % 17]),
  },
  {
    path: ["Finance", "ledger"],
    columns: [{ name: "entry_id", type: "BIGINT" }, { name: "balance", type: "DECIMAL" }, { name: "note", type: "VARCHAR" }],
    rows: [["9007199254740993", "12345678901234567890.12", null], ["2", "1.10", "small"]],
  },
];

export type MockDremioRequest = { method: string; path: string; query: URLSearchParams; authorization?: string; body?: { sql?: string } };
export type MockDremio = { baseUrl: string; requests: MockDremioRequest[]; cancelled: string[]; reset(): void; close(): Promise<void> };
export type MockDremioOptions = {
  port?: number;
  /** Status polls that report RUNNING before a job finishes. Infinity keeps jobs running until they are cancelled. */
  runningPolls?: () => number;
  /** Replaces the job outcome with a failure message. */
  failJob?: (sql: string) => string | undefined;
  /** Overrides any response. */
  intercept?: (request: MockDremioRequest) => { status: number; body: string } | undefined;
};

const NUMERIC_TYPES = ["BIGINT", "DECIMAL", "INTEGER", "DOUBLE"];
const quoted = (path: string[]) => path.map((part) => `"${part.replace(/"/g, "\"\"")}"`).join(".");
const failure = (errorMessage: string) => ({ errorMessage, moreInfo: "" });

function send(response: ServerResponse, status: number, body?: unknown) {
  response.writeHead(status, { "Content-Type": "application/json" });
  response.end(body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body));
}

export async function startMockDremio(options: MockDremioOptions = {}): Promise<MockDremio> {
  const database = new DatabaseSync(":memory:");
  database.function("date_trunc", (unit, value) => unit === "year" ? `${String(value).slice(0, 4)}-01-01` : unit === "month" ? `${String(value).slice(0, 7)}-01` : String(value));
  database.exec("CREATE TABLE info (TABLE_SCHEMA TEXT, TABLE_NAME TEXT, TABLE_TYPE TEXT, finance INTEGER)");
  MOCK_TABLES.forEach((table, index) => {
    // Ledger values exceed double precision, so SQLite keeps them as text.
    const affinity = (column: Column) => NUMERIC_TYPES.includes(column.type) && table.path[0] !== "Finance" ? "NUMERIC" : "TEXT";
    database.exec(`CREATE TABLE t${index} (${table.columns.map((column) => `"${column.name}" ${affinity(column)}`).join(", ")})`);
    const insert = database.prepare(`INSERT INTO t${index} VALUES (${table.columns.map(() => "?").join(", ")})`);
    for (const row of table.rows) insert.run(...row);
    database.prepare("INSERT INTO info VALUES (?, ?, ?, ?)")
      .run(table.path.slice(0, -1).join("."), table.path.at(-1)!, table.view ? "VIEW" : "TABLE", table.path[0] === "Finance" ? 1 : 0);
  });
  const requests: MockDremioRequest[] = [];
  const cancelled: string[] = [];
  const jobs = new Map<string, { sql: string; restricted: boolean; polls: number; cancelled?: boolean }>();
  let nextJob = 1;

  function run(sql: string, restricted: boolean): { schema: Column[]; rows: string[] } {
    if (!/^[\s(]*(select|with)\b/i.test(sql)) throw new Error("PARSE ERROR: only SELECT works in the mock server");
    let text = sql.replace(/INFORMATION_SCHEMA\."TABLES"/g, restricted ? "(SELECT * FROM info WHERE finance = 0)" : "info")
      .replace(/POSITION\(('(?:[^']|'')*') IN (LOWER\(CONCAT\([^)]*\)\))\)/g, "INSTR($2, $1)");
    MOCK_TABLES.forEach((table, index) => {
      if (!text.includes(quoted(table.path))) return;
      if (restricted && table.path[0] === "Finance") throw new Error("PERMISSION ERROR: Access denied reading dataset");
      text = text.replaceAll(quoted(table.path), `t${index}`);
    });
    const statement = database.prepare(text);
    const types = new Map(MOCK_TABLES.flatMap((table) => table.columns).map((column) => [column.name, column.type]));
    const rows = statement.all() as Record<string, string | number | null>[];
    const schema = statement.columns().map((column) => ({ name: column.name, type: types.get(column.column ?? "") ?? "VARCHAR" }));
    const numeric = new Set(schema.filter((column) => NUMERIC_TYPES.includes(column.type)).map((column) => column.name));
    // Exact numbers are written unquoted even when they exceed double precision; null fields are omitted.
    return {
      schema,
      rows: rows.map((row) => `{${Object.entries(row).filter(([, value]) => value !== null)
        .map(([key, value]) => `${JSON.stringify(key)}:${numeric.has(key) ? value : JSON.stringify(value)}`).join(",")}}`),
    };
  }

  function catalogChildren(prefix: string[]) {
    const children = new Map<string, unknown>();
    MOCK_TABLES.forEach((table, index) => {
      if (table.path.length <= prefix.length || prefix.some((part, position) => table.path[position] !== part)) return;
      const path = table.path.slice(0, prefix.length + 1);
      children.set(JSON.stringify(path), path.length === table.path.length
        ? { id: `table-${index}`, path, type: "DATASET", datasetType: table.view ? "VIRTUAL" : "PROMOTED" }
        : { id: `dremio:/${path.join("/")}`, path, type: "CONTAINER", containerType: prefix.length ? "FOLDER" : "SPACE" });
    });
    if (prefix.length === 2 && prefix[0] === "Samples") children.set("file", { id: "dremio:/Samples/samples.dremio.com/readme.txt", path: [...prefix, "readme.txt"], type: "FILE" });
    return [...children.values()];
  }

  function catalog(response: ServerResponse, route: string, restricted: boolean) {
    const byPath = route.startsWith("/catalog/by-path/");
    const parts = byPath
      ? route.slice("/catalog/by-path/".length).split("/").map(decodeURIComponent)
      : decodeURIComponent(route.slice("/catalog/".length)).replace(/^dremio:\//, "").split("/");
    if (restricted && parts[0] === "Finance") return send(response, 403, failure("Access denied"));
    const table = MOCK_TABLES.find((item) => JSON.stringify(item.path) === JSON.stringify(parts));
    if (table) {
      return send(response, 200, {
        entityType: "dataset", type: table.view ? "VIRTUAL_DATASET" : "PHYSICAL_DATASET", path: table.path, owner: { ownerId: "private-owner" },
        fields: table.columns.map((column) => ({ name: column.name, type: { name: column.type } })),
      });
    }
    const children = catalogChildren(parts);
    if (!children.length) return send(response, 404, failure("Not found"));
    send(response, 200, { entityType: "folder", path: parts, children, owner: { ownerId: "private-owner" } });
  }

  function job(response: ServerResponse, method: string | undefined, id: string, action: string | undefined, query: URLSearchParams) {
    const current = jobs.get(id);
    if (!current) return send(response, 404, failure("Job not found"));
    if (method === "POST" && action === "cancel") { current.cancelled = true; cancelled.push(id); return send(response, 204); }
    if (current.cancelled) return send(response, 200, { jobState: "CANCELED", rowCount: 0, errorMessage: "" });
    if (!action && current.polls-- > 0) return send(response, 200, { jobState: "RUNNING", rowCount: 0, errorMessage: "" });
    try {
      const forced = options.failJob?.(current.sql);
      if (forced) throw new Error(forced);
      const { schema, rows } = run(current.sql, current.restricted);
      if (!action) return send(response, 200, { jobState: "COMPLETED", rowCount: rows.length, errorMessage: "" });
      const offset = Number(query.get("offset") ?? 0);
      const page = rows.slice(offset, offset + Math.min(500, Number(query.get("limit") ?? 100)));
      const fields = schema.map((column) => ({ name: column.name, type: { name: column.type } }));
      send(response, 200, `{"rowCount":${rows.length},"schema":${JSON.stringify(fields)},"rows":[${page.join(",")}]}`);
    } catch (error) {
      send(response, 200, { jobState: "FAILED", rowCount: 0, errorMessage: error instanceof Error ? error.message : "Query failed" });
    }
  }

  const server: Server = createServer((request, response) => {
    void (async () => {
      let raw = "";
      for await (const chunk of request) raw += chunk;
      const url = new URL(request.url ?? "/", "http://mock.local");
      const token = request.headers.authorization?.replace(/^Bearer /, "") ?? "";
      const recorded: MockDremioRequest = {
        method: request.method ?? "GET", path: url.pathname, query: url.searchParams, authorization: request.headers.authorization, ...(raw ? { body: JSON.parse(raw) } : {}),
      };
      requests.push(recorded);
      const override = options.intercept?.(recorded);
      if (override) return send(response, override.status, override.body);
      if (!Object.hasOwn(MOCK_TOKENS, token)) return send(response, 401, failure("HTTP 401 Unauthorized"));
      const restricted = token === "mock-restricted";
      const route = url.pathname.replace(/^\/api\/v3/, "");
      if (request.method === "GET" && route === "/catalog") return send(response, 200, { data: catalogChildren([]) });
      if (request.method === "GET" && route.startsWith("/catalog/")) return catalog(response, route, restricted);
      if (request.method === "POST" && route === "/sql") {
        const id = `job-${nextJob++}`;
        jobs.set(id, { sql: recorded.body?.sql ?? "", restricted, polls: options.runningPolls?.() ?? 1 });
        return send(response, 200, { id });
      }
      const [, kind, id, action] = route.split("/");
      if (kind === "job") return job(response, request.method, id, action, url.searchParams);
      send(response, 404, failure("Unknown route"));
    })().catch(() => { if (!response.headersSent) send(response, 500, failure("Mock server error")); else response.destroy(); });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", resolve);
  });
  return {
    baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, cancelled,
    reset: () => { requests.length = 0; cancelled.length = 0; jobs.clear(); },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => { database.close(); resolve(); }); }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const index = process.argv.indexOf("--port");
  const mock = await startMockDremio({ port: index >= 0 ? Number(process.argv[index + 1]) : 9047 });
  console.log(`Mock Dremio listening. Dremio URL: ${mock.baseUrl}`);
  for (const [token, description] of Object.entries(MOCK_TOKENS)) console.log(`  ${token.padEnd(16)} ${description}`);
}
