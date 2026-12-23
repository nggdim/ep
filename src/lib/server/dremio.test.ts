import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startMockDremio, type MockDremio, type MockDremioOptions } from "../../../scripts/mock-dremio-server";
import { startMockLlm, type MockLlm } from "../../../scripts/mock-llm-server";
import { DELETE, GET as STATUS, POST as CONNECT } from "@/app/api/dremio/session/route";
import { POST as CATALOG } from "@/app/api/dremio/catalog/route";
import { POST as SEARCH } from "@/app/api/dremio/search/route";
import { POST as TABLE } from "@/app/api/dremio/table/route";
import { POST as CHAT } from "@/app/api/hkex/chat/route";
import { GET as CONFIG, PUT as SAVE } from "@/app/api/config/route";
import { POST as TEST } from "@/app/api/config/test/route";
import { POST as COLUMNS } from "@/app/api/config/dremio/table/route";
import type { DremioSettings, ModelChatToolActivity } from "@/lib/connections";
import { dremioPathKey } from "@/lib/dremio";
import { sendModelChat } from "@/lib/model-chat-stream";
import { configuredDremio, parseDremio, saveConnection, saveDremio } from "./connections";
import { DremioClient, parseExactJson } from "./dremio";
import { createDremioLimiter } from "./dremio-access";
import { DREMIO_COOKIE } from "./dremio-session";
import * as access from "./hkex-access";

const admin = "test-dremio-administrator-token-32-chars";
const ordersPath = ["Sales", "Europe & Asia", "orders"];
const customersPath = ["Sales", "Europe & Asia", "customers"];
const weatherPath = ["Samples", "samples.dremio.com", "city weather.csv"];
const ledgerPath = ["Finance", "ledger"];
let dremio: MockDremio;
let llm: MockLlm;
let directory: string;
let behaviour: MockDremioOptions = {};
let plan: unknown;
let settings: DremioSettings;

function request(url: string, body?: unknown, cookie?: string, method = "POST", headers: Record<string, string> = {}) {
  return new Request(`http://localhost${url}`, {
    method, headers: { Origin: "http://localhost", "Content-Type": "application/json", ...(cookie ? { Cookie: cookie } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}
const adminHeaders = { Authorization: `Bearer ${admin}` };
async function connect(token = "mock-analyst") {
  const response = await CONNECT(request("/api/dremio/session", { token }));
  expect(response.status).toBe(200);
  return response.headers.get("set-cookie")!.split(";")[0];
}
const client = (signal = new AbortController().signal, token = "mock-analyst") => new DremioClient(settings, token, signal);

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "dremio-"));
  dremio = await startMockDremio({
    runningPolls: () => behaviour.runningPolls?.() ?? 1, failJob: (sql) => behaviour.failJob?.(sql), intercept: (item) => behaviour.intercept?.(item),
  });
  llm = await startMockLlm({
    reply: ({ body }) => {
      const format = (body as { response_format?: { json_schema?: { name: string } } }).response_format?.json_schema?.name;
      if (format === "sqlResearchPlan") return JSON.stringify(plan);
      return format === "sqlChartChoice" ? JSON.stringify({ charts: [] }) : undefined;
    },
  });
});
beforeEach(async () => {
  behaviour = {};
  dremio.reset(); llm.reset();
  vi.stubEnv("CONFIG_ADMIN_TOKEN", admin);
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
  vi.stubEnv("CONNECTION_CONFIG_PATH", path.join(directory, `${crypto.randomUUID()}.json`));
  vi.spyOn(access, "acquireHkexRequest").mockImplementation(() => () => undefined);
  settings = await saveDremio({
    baseUrl: `${dremio.baseUrl}/api/v3/`, tables: [{
      path: ordersPath, title: "Orders", description: "One row per order.", columns: [{ name: "amount", description: "Order value", unit: "HKD" }],
      notes: ["Exclude test orders."], questions: ["Top regions by order value"],
    }],
  });
});
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(async () => { await dremio.close(); await llm.close(); await rm(directory, { recursive: true, force: true }); });

describe("Dremio settings", () => {
  it("verifies certificates by default, makes a private CA optional and requires HTTPS off the local machine", () => {
    expect(parseDremio({ baseUrl: "https://dremio.example/" })).toEqual({ baseUrl: "https://dremio.example", verifySsl: true, caCertificate: "", tables: [] });
    expect(parseDremio({ baseUrl: "https://dremio.example", verifySsl: false }).verifySsl).toBe(false);
    expect(() => parseDremio({ baseUrl: "http://dremio.example" })).toThrow(/HTTPS/);
    expect(() => parseDremio({ baseUrl: "https://dremio.example", verifySsl: false, caCertificate: "-----BEGIN CERTIFICATE-----" })).toThrow(/verification enabled/);
    expect(() => parseDremio({ baseUrl: "https://dremio.example", tables: [{ path: ["a", ".."], title: "", description: "" }] })).toThrow(/full path/);
  });

  it("keeps Dremio settings when other connections are saved, and prefers a complete environment group", async () => {
    await saveConnection("api", { baseUrl: llm.baseUrl, model: "mock/ok" });
    expect((await configuredDremio())?.tables[0].title).toBe("Orders");
    vi.stubEnv("DREMIO_BASE_URL", "https://environment.example");
    expect(await configuredDremio()).toEqual({ baseUrl: "https://environment.example", verifySsl: true, caCertificate: "", tables: [] });
    await expect(saveDremio(settings)).rejects.toMatchObject({ status: 409 });
  });

  it("lets only administrators save, test and load columns, and never stores the test token", async () => {
    expect((await SAVE(request("/api/config", { kind: "dremio", settings }, undefined, "PUT"))).status).toBe(401);
    expect((await COLUMNS(request("/api/config/dremio/table", { settings, token: "mock-analyst", path: ordersPath }))).status).toBe(401);
    expect((await SAVE(request("/api/config", { kind: "dremio", settings }, undefined, "PUT", adminHeaders))).status).toBe(200);
    expect((await (await CONFIG(request("/api/config", undefined, undefined, "GET", adminHeaders))).json()).dremio).toEqual(settings);
    const tested = await TEST(request("/api/config/test", { kind: "dremio", settings, token: "mock-analyst" }, undefined, "POST", adminHeaders));
    expect((await tested.json()).steps).toContainEqual({ label: "List folders", status: "ok", detail: "The token can see 3 top-level folders." });
    const columns = await COLUMNS(request("/api/config/dremio/table", { settings, token: "mock-analyst", path: ordersPath }, undefined, "POST", adminHeaders));
    expect((await columns.json()).columns).toContainEqual({ name: "amount", type: "DECIMAL" });
    expect(await readFile(process.env.CONNECTION_CONFIG_PATH!, "utf8")).not.toContain("mock-analyst");
  });
});

describe("Dremio session", () => {
  it("remembers an accepted token for exactly six hours in an encrypted cookie scripts cannot read", async () => {
    const response = await CONNECT(request("/api/dremio/session", { token: " mock-analyst\n" }));
    const cookie = response.headers.get("set-cookie")!;
    expect(cookie).toMatch(/Max-Age=21600; HttpOnly; SameSite=Strict$/);
    const body = await response.text();
    expect(cookie + body).not.toContain("mock-analyst");
    expect(JSON.parse(body)).toMatchObject({ connected: true, suggested: [{ path: ordersPath, title: "Orders" }] });
    const pair = cookie.split(";")[0];
    const status = async (at: number) => {
      vi.spyOn(Date, "now").mockReturnValue(at);
      return (await (await STATUS(request("/api/dremio/session", undefined, pair, "GET"))).json()).connected;
    };
    const { expiresAt } = JSON.parse(body);
    expect(await status(expiresAt - 1)).toBe(true);
    expect(await status(expiresAt)).toBe(false);
    // The browser could keep an expired cookie, so the server also refuses to use it.
    expect((await CATALOG(request("/api/dremio/catalog", {}, pair))).status).toBe(401);
  });

  it("marks the cookie Secure for deployed hosts", async () => {
    const response = await CONNECT(new Request("https://research.example/api/dremio/session", { method: "POST", headers: { Origin: "https://research.example", Host: "research.example" }, body: JSON.stringify({ token: "mock-analyst" }) }));
    expect(response.headers.get("set-cookie")).toContain("; Secure");
  });

  it("rejects wrong tokens, tampered cookies, cookies for another server and rotated keys", async () => {
    const refused = await CONNECT(request("/api/dremio/session", { token: "wrong-token" }));
    expect(refused.status).toBe(401);
    expect(refused.headers.get("set-cookie")).toBeNull();
    expect(await refused.text()).not.toContain("wrong-token");
    const cookie = await connect();
    const flipped = cookie.slice(0, -3) + (cookie.at(-3) === "A" ? "B" : "A") + cookie.slice(-2);
    for (const value of [flipped, `${DREMIO_COOKIE}=short`]) expect((await CATALOG(request("/api/dremio/catalog", {}, value))).status).toBe(401);
    vi.stubEnv("CONFIG_ADMIN_TOKEN", `${admin}-rotated`);
    expect((await CATALOG(request("/api/dremio/catalog", {}, cookie))).status).toBe(401);
    vi.stubEnv("CONFIG_ADMIN_TOKEN", admin);
    await saveDremio({ ...settings, baseUrl: "https://other.example" });
    expect((await CATALOG(request("/api/dremio/catalog", {}, cookie))).status).toBe(401);
  });

  it("disconnects by clearing the cookie and refuses cross-site requests", async () => {
    expect((await DELETE(request("/api/dremio/session", undefined, undefined, "DELETE"))).headers.get("set-cookie")).toContain("Max-Age=0");
    const cookie = await connect();
    expect((await CATALOG(request("/api/dremio/catalog", {}, cookie, "POST", { Origin: "https://evil.example" }))).status).toBe(403);
    expect((await CATALOG(request("/api/dremio/catalog", {}, cookie, "POST", { "Sec-Fetch-Site": "cross-site" }))).status).toBe(403);
  });
});

describe("Dremio browsing", () => {
  it("lists folders before tables without exposing owners, and marks unusable files", async () => {
    const cookie = await connect();
    const root = await (await CATALOG(request("/api/dremio/catalog", {}, cookie))).json();
    expect(root.items.map((item: { name: string }) => item.name)).toEqual(["Finance", "Sales", "Samples"]);
    const response = await CATALOG(request("/api/dremio/catalog", { id: "dremio:/Samples/samples.dremio.com" }, cookie));
    const text = await response.text();
    expect(JSON.parse(text).items).toMatchObject([{ kind: "table", path: weatherPath, view: false }, { kind: "file", name: "readme.txt" }]);
    expect(text).not.toContain("private-owner");
    expect((await CATALOG(request("/api/dremio/catalog", { id: ".." }, cookie))).status).toBe(400);
  });

  it("uses each user's own permissions and never shares cached tables between users", async () => {
    const [analyst, restricted] = [await connect(), await connect("mock-restricted")];
    expect((await TABLE(request("/api/dremio/table", { path: ledgerPath }, analyst))).status).toBe(200);
    expect((await TABLE(request("/api/dremio/table", { path: ledgerPath }, restricted))).status).toBe(403);
    expect((await TABLE(request("/api/dremio/table", { path: ledgerPath, preview: true }, restricted))).status).toBe(403);
    expect((await (await SEARCH(request("/api/dremio/search", { query: "ledger" }, analyst))).json()).results).toHaveLength(1);
    expect((await (await SEARCH(request("/api/dremio/search", { query: "ledger" }, restricted))).json()).results).toEqual([]);
  });

  it("finds a table from search even when its folder name contains dots", async () => {
    const cookie = await connect();
    const { results } = await (await SEARCH(request("/api/dremio/search", { query: "Samples weather" }, cookie))).json();
    expect(results).toEqual([{ schema: "Samples.samples.dremio.com", name: "city weather.csv", view: false }]);
    const table = await (await TABLE(request("/api/dremio/table", { schema: results[0].schema, name: results[0].name }, cookie))).json();
    expect(table.path).toEqual(weatherPath);
  });

  it("previews 50 rows with exact numbers and explicit nulls, adding configured descriptions", async () => {
    const cookie = await connect();
    expect(await (await TABLE(request("/api/dremio/table", { path: ordersPath }, cookie))).json()).toMatchObject({ title: "Orders", questions: ["Top regions by order value"], view: true });
    const preview = await (await TABLE(request("/api/dremio/table", { path: ordersPath, preview: true }, cookie))).json();
    expect(preview.rows).toHaveLength(50);
    expect(preview.truncated).toBe(true);
    const ledger = await (await TABLE(request("/api/dremio/table", { path: ledgerPath, preview: true }, cookie))).json();
    expect(ledger.rows[0]).toEqual({ entry_id: "9007199254740993", balance: "12345678901234567890.12", note: null });
  });

  it("limits requests per user", () => {
    const acquire = createDremioLimiter(3, 2);
    const release = acquire("a");
    acquire("a");
    expect(() => acquire("a")).toThrow(/Too many/);
    acquire("b");
    release();
    acquire("a")();
    expect(() => acquire("a")).toThrow(/Too many/);
  });
});

describe("Dremio client", () => {
  it("keeps exact number text and expands short scientific notation", () => {
    expect(parseExactJson('{"a":12345678901234567890.123,"b":1.25E7,"c":[1],"d":true}')).toEqual({ a: "12345678901234567890.123", b: "12500000", c: ["1"], d: true });
  });

  it("cancels the Dremio job when the user stops or the time limit passes", async () => {
    behaviour.runningPolls = () => Infinity;
    const controller = new AbortController();
    const pending = client(controller.signal).runSql("SELECT 1 AS x", { limit: 1 });
    await vi.waitFor(() => expect(dremio.requests.some((item) => item.path.includes("/job/"))).toBe(true));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ status: 499 });
    await expect(client().runSql("SELECT 1 AS x", { limit: 1, timeoutMs: 300 })).rejects.toMatchObject({ status: 504 });
    expect(dremio.cancelled).toHaveLength(2);
  });

  it("offers only the query's own mistakes for correction and hides other failures", async () => {
    const failure = async (message: string) => {
      behaviour.failJob = () => message;
      return client().runSql("SELECT 1 AS x", { limit: 1, exposeQueryErrors: true }).catch((error: Error & { status: number }) => error);
    };
    expect(await failure("VALIDATION ERROR: Column 'permission_id' not found in any table\nat line 1")).toMatchObject({ status: 400, message: "Query failed: VALIDATION ERROR: Column 'permission_id' not found in any table" });
    expect(await failure("PERMISSION ERROR: Access denied on secret_table")).toMatchObject({ status: 403, message: expect.not.stringContaining("secret_table") });
    expect(await failure("ExecutionSetupException: nodes lost connectivity [host-1.internal]")).toMatchObject({ status: 502, message: expect.not.stringContaining("internal") });
    expect(await failure("VALIDATION ERROR: bad token mock-analyst")).toMatchObject({ message: expect.not.stringContaining("mock-analyst") });
  });

  it("explains rejected tokens, non-Dremio servers and unreachable servers", async () => {
    await expect(client(undefined, "expired-token").listCatalog()).rejects.toMatchObject({ status: 401, message: expect.stringMatching(/^Connect to Dremio /) });
    behaviour.intercept = () => ({ status: 200, body: "<html>Sign in</html>" });
    await expect(client().listCatalog()).rejects.toThrow(/did not return JSON/);
    const quiet = vi.spyOn(console, "error").mockImplementation(() => undefined);
    settings = { ...settings, baseUrl: "http://127.0.0.1:9" };
    await expect(client().listCatalog()).rejects.toMatchObject({ status: 502 });
    expect(JSON.stringify(quiet.mock.calls)).not.toContain("mock-analyst");
  });
});

describe("Dremio research", () => {
  const link = { left: { table: dremioPathKey(ordersPath), column: "customer_id" }, right: { table: dremioPathKey(customersPath), column: "customer_id" } };
  async function research(cookie: string, dremioSelection: unknown) {
    const realFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, "fetch").mockImplementation(async (url, init) => url === "/api/hkex/chat"
      ? CHAT(request("/api/hkex/chat", { ...JSON.parse(init!.body as string), dremio: dremioSelection }, cookie)) : realFetch(url, init));
    let tools: ModelChatToolActivity[] = [];
    try {
      const result = await sendModelChat(undefined, [{ role: "user", content: "Which region sells the most?" }], new AbortController().signal, vi.fn(), vi.fn(), {
        api: "/api/hkex/chat", useCaseId: "dremio", onTools: (items) => { tools = items; },
      });
      return { result, tools };
    } finally { spy.mockRestore(); }
  }
  beforeEach(async () => {
    await saveConnection("api", { baseUrl: llm.baseUrl, model: "mock/ok" });
    plan = { clarification: null, sqlQueries: [{ title: "Amount by region", sql: "SELECT region, SUM(amount) AS total_amount FROM orders_tbl GROUP BY region ORDER BY total_amount DESC LIMIT 10" }] };
  });

  it("answers from the selected table with real totals, without PostgreSQL or the token reaching the model", async () => {
    const { result, tools } = await research(await connect(), { tables: [ordersPath] });
    const expected = await client().runSql('SELECT region, SUM(amount) AS total FROM "Sales"."Europe & Asia"."orders" GROUP BY region ORDER BY total DESC', { limit: 10 });
    expect(result.message.content).toContain(`| ${expected.rows[0].region} | ${expected.rows[0].total} |`);
    expect(result.message.content).toContain('Tables: `Sales."Europe & Asia".orders`');
    expect(tools.find((item) => item.tool === "querySql")?.sql).toContain('FROM "Sales"."Europe & Asia"."orders" AS orders_tbl');
    const sent = JSON.stringify(llm.requests);
    expect(sent).toContain("Exclude test orders.");
    expect(sent).toContain("HKD");
    expect(sent).not.toMatch(/mock-analyst|insightful_hkex|customers_tbl/);
  });

  it("joins only confirmed links and otherwise reports the query as not completed", async () => {
    plan = { clarification: null, sqlQueries: [{ title: "By customer", sql: "SELECT c.customer_name, SUM(o.amount) AS total FROM orders_tbl o JOIN customers_tbl c ON o.customer_id = c.customer_id GROUP BY c.customer_name ORDER BY total DESC" }] };
    const cookie = await connect();
    expect((await research(cookie, { tables: [ordersPath, customersPath], links: [link] })).result.message.content).toContain("Results: **12**");
    expect((await research(cookie, { tables: [ordersPath, customersPath], links: [] })).result.message.content).toContain("could not be completed");
  });

  it("refuses research without a connection, a selection, access or valid links before calling the model", async () => {
    const ask = (cookie: string | undefined, selection: unknown) => CHAT(request("/api/hkex/chat", { useCaseId: "dremio", messages: [{ role: "user", content: "Hi" }], dremio: selection }, cookie));
    expect((await ask(undefined, { tables: [ordersPath] })).status).toBe(401);
    const cookie = await connect();
    expect((await ask(cookie, undefined)).status).toBe(400);
    expect((await ask(cookie, { tables: [["Sales", ".."]] })).status).toBe(400);
    expect((await ask(cookie, { tables: Array.from({ length: 6 }, (_, index) => ["a", String(index)]) })).status).toBe(400);
    expect((await ask(cookie, { tables: [ordersPath, customersPath], links: [{ ...link, left: { ...link.left, column: "missing" } }] })).status).toBe(400);
    expect((await ask(await connect("mock-restricted"), { tables: [ledgerPath] })).status).toBe(403);
    expect(llm.requests.filter((item) => item.path.endsWith("/chat/completions"))).toEqual([]);
  });

  it("asks the user to reconnect when Dremio rejects the token mid-question, and states denied access plainly", async () => {
    const cookie = await connect();
    await research(cookie, { tables: [ordersPath] });
    // Column details are cached now, so only the query itself reaches Dremio.
    behaviour.intercept = (item) => item.path.endsWith("/sql") ? { status: 401, body: "{}" } : undefined;
    await expect(research(cookie, { tables: [ordersPath] })).rejects.toThrow(/^Connect to Dremio again/);
    behaviour.intercept = undefined;
    behaviour.failJob = () => "PERMISSION ERROR: Access denied";
    expect((await research(cookie, { tables: [ordersPath] })).result.message.content).toContain("does not have permission to read this data");
  });

  it("explains results only for the user who read them", async () => {
    const cookie = await connect();
    const { tools } = await research(cookie, { tables: [ordersPath] });
    const explanationId = tools.find((item) => item.explanationId)!.explanationId;
    const explain = (value?: string) => CHAT(request("/api/hkex/chat", { explanationId }, value));
    expect((await explain()).status).toBe(410);
    expect((await explain(await connect("mock-restricted"))).status).toBe(410);
    expect((await explain(await connect())).status).toBe(200);
  });
});
