import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, type RequestListener, type Server } from "node:http";
import { createServer as createTlsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startMockDremio, type MockDremio, type MockDremioOptions } from "../../../scripts/mock-dremio-server";
import { GET, PUT } from "@/app/api/config/route";
import { POST as TEST } from "@/app/api/config/test/route";
import type { DremioSettings } from "@/lib/connections";
import { formatDiagnosticReport, type DiagnosticReport, type DiagnosticStep } from "@/lib/diagnostics";
import { diagnoseDremio } from "./dremio-diagnostics";
import { normalizeEnvironment } from "./environment";
import { networkFailure } from "./network-error";

const admin = "diagnostics-administrator-token-32-chars";
let directory: string;
let dremio: MockDremio;
let tls: Server;
let certificate: string;
let behaviour: MockDremioOptions = {};
const servers: Server[] = [];

const settings = (change: Partial<DremioSettings> = {}): DremioSettings => ({ baseUrl: dremio.baseUrl, verifySsl: true, caCertificate: "", tables: [], ...change });
const check = async (change: Partial<DremioSettings> = {}, token: string | undefined = "mock-analyst") => diagnoseDremio(settings(change), token, new AbortController().signal);
const step = (report: DiagnosticReport, label: string): DiagnosticStep => report.steps.find((item) => item.label === label)!;
const port = (server: { address(): unknown }) => (server.address() as AddressInfo).port;
async function site(listener: RequestListener) {
  const server = createServer(listener);
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${port(server)}`;
}
function request(method: string, body?: unknown, headers: Record<string, string> = {}) {
  return new Request("http://localhost/api/config", { method, headers: { Authorization: `Bearer ${admin}`, ...headers }, ...(body ? { body: JSON.stringify(body) } : {}) });
}
const deployment = async (headers: Record<string, string> = { Origin: "http://localhost" }) => (await TEST(request("POST", { kind: "deployment" }, headers))).json() as Promise<DiagnosticReport>;

beforeAll(async () => {
  directory = await mkdtemp(path.join(tmpdir(), "diagnostics-"));
  await promisify(execFile)("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", path.join(directory, "key.pem"),
    "-out", path.join(directory, "cert.pem"), "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
  certificate = await readFile(path.join(directory, "cert.pem"), "utf8");
  tls = createTlsServer({ key: await readFile(path.join(directory, "key.pem")), cert: certificate }, (_request, response) => {
    response.writeHead(401, { "Content-Type": "application/json" });
    response.end('{"errorMessage":"HTTP 401 Unauthorized"}');
  });
  await new Promise<void>((resolve) => tls.listen(0, "127.0.0.1", resolve));
  dremio = await startMockDremio({ failJob: (sql) => behaviour.failJob?.(sql), intercept: (item) => behaviour.intercept?.(item) });
});
beforeEach(() => {
  behaviour = {};
  vi.stubEnv("CONFIG_ADMIN_TOKEN", admin);
  vi.stubEnv("AI_GATEWAY_API_KEY", "");
  vi.stubEnv("CONNECTION_CONFIG_PATH", path.join(directory, `${crypto.randomUUID()}.json`));
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllEnvs(); });
afterAll(async () => {
  await dremio.close();
  for (const server of [tls, ...servers]) await new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); });
  await rm(directory, { recursive: true, force: true });
});

describe("Dremio connection check", () => {
  it("passes every step and names configured tables or columns that are wrong", async () => {
    const orders = { path: ["Sales", "Europe & Asia", "orders"], title: "", description: "", columns: [{ name: "gone", description: "x" }] };
    const report = await check({ tables: [orders, { path: ["Sales", "missing"], title: "", description: "" }] });
    expect(report.steps.map((item) => item.status)).toEqual(["ok", "skipped", "ok", "ok", "ok", "ok", "warning"]);
    expect(step(report, "Suggested tables").detail).toContain('Sales."Europe & Asia".orders no longer has: gone');
    expect(step(report, "Suggested tables").detail).toContain("Sales.missing: not found");
  });

  it("checks the address alone when no token is given", async () => {
    const report = await check({}, "");
    expect(step(report, "Reach Dremio").status).toBe("ok");
    expect(step(report, "Accept token")).toMatchObject({ status: "skipped", detail: expect.stringContaining("Enter a personal access token") });
  });

  it("explains certificate problems and accepts the right private CA", async () => {
    const baseUrl = `https://127.0.0.1:${port(tls)}`;
    const untrusted = step(await check({ baseUrl }), "Reach Dremio");
    expect(untrusted).toMatchObject({ status: "failed", detail: expect.stringContaining("DEPTH_ZERO_SELF_SIGNED_CERT") });
    const trusted = await check({ baseUrl, caCertificate: certificate });
    expect(step(trusted, "Reach Dremio").status).toBe("ok");
    expect(step(trusted, "Certificate").detail).toContain("your private CA");
    expect(step(await check({ baseUrl, verifySsl: false }), "Certificate").status).toBe("warning");
    expect(step(await check({ baseUrl: `https://127.0.0.1:${new URL(dremio.baseUrl).port}` }), "Reach Dremio").detail).toContain("ERR_SSL_WRONG_VERSION_NUMBER");
  });

  it("gives a specific fix for the wrong host, a closed port, a sign-in page, a redirect and a wrong path", async () => {
    const reach = async (baseUrl: string) => step(await check({ baseUrl }), "Reach Dremio");
    expect(await reach("https://no-such-host.invalid")).toMatchObject({ status: "failed", detail: expect.stringMatching(/ENOTFOUND|EAI_AGAIN/), fix: expect.stringContaining("internal host names") });
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, "127.0.0.1", resolve));
    const closedPort = port(closed);
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    expect(await reach(`http://localhost:${closedPort}`)).toMatchObject({ detail: expect.stringContaining("ECONNREFUSED"), fix: expect.stringContaining("machine or container running this app") });
    expect((await reach(await site((_, response) => { response.writeHead(200, { "Content-Type": "text/html" }); response.end("<html>Sign in</html>"); }))).detail).toContain("a web page instead of Dremio's API");
    expect((await reach(await site((_, response) => { response.writeHead(302, { Location: "https://sso.example/login?token=secret" }); response.end(); }))).detail).toContain("redirected to https://sso.example/login (HTTP 302)");
    expect((await reach(await site((_, response) => { response.writeHead(404); response.end("{}"); }))).detail).toContain("no Dremio API");
    expect((await reach(await site((_, response) => { response.writeHead(503); response.end(); }))).fix).toContain("Dremio itself is unavailable");
  });

  it("separates a rejected token from queries that fail, showing Dremio's own reason without the token", async () => {
    const rejected = await check({}, "expired-token");
    expect(step(rejected, "Accept token")).toMatchObject({ status: "failed", detail: expect.stringContaining("HTTP 401"), fix: expect.stringContaining("auth.personal-access-tokens.enabled") });
    expect(step(rejected, "Run a query").status).toBe("skipped");
    behaviour.failJob = () => "RESOURCE ERROR: No executors are available for mock-analyst";
    const failed = await check();
    expect(step(failed, "Accept token").status).toBe("ok");
    expect(step(failed, "Run a query").detail).toBe("RESOURCE ERROR: No executors are available for [redacted]");
    for (const report of [rejected, failed]) expect(formatDiagnosticReport(report)).not.toMatch(/mock-analyst|expired-token/);
  });
});

describe("deployment check", () => {
  const find = async (label: string, headers?: Record<string, string>) => step(await deployment(headers), label);

  it("requires an administrator", async () => {
    expect((await TEST(new Request("http://localhost/api/config/test", { method: "POST", body: '{"kind":"deployment"}' }))).status).toBe(401);
  });

  it("detects plain HTTP, and explains a proxy that changes the host", async () => {
    expect(await find("Address and HTTPS", { Origin: "http://research.internal:3000", Host: "research.internal:3000" })).toMatchObject({ status: "failed", fix: expect.stringContaining("HTTPS") });
    expect((await find("Address and HTTPS", { Origin: "https://research.example", Host: "research.example" })).status).toBe("ok");
    const response = await TEST(request("POST", { kind: "deployment" }, { Origin: "https://research.example", Host: "10.0.0.4:3000" }));
    expect((await response.json()).error).toMatch(/browser used research\.example, but the app received Host 10\.0\.0\.4:3000.*original Host header/);
  });

  // Root ignores file permissions, so this cannot be reproduced when tests run as root.
  it.skipIf(process.getuid?.() === 0)("reports a settings folder it cannot write to, and saving names the same cause", async () => {
    const folder = path.join(directory, "read-only");
    await mkdir(folder);
    await chmod(folder, 0o555);
    vi.stubEnv("CONNECTION_CONFIG_PATH", path.join(folder, "connections.json"));
    expect(await find("Settings storage")).toMatchObject({ status: "failed", detail: expect.stringContaining("EACCES"), fix: expect.stringContaining("fsGroup") });
    const response = await PUT(request("PUT", { kind: "dremio", settings: { baseUrl: "https://dremio.example" } }));
    const { error } = await response.json();
    expect(error).toContain("could not save its settings file (EACCES)");
    expect(error).not.toContain(directory);
  });

  it("reports a damaged settings file without locking the administrator out", async () => {
    await writeFile(process.env.CONNECTION_CONFIG_PATH!, "{broken");
    expect((await find("Settings storage")).detail).toContain("not valid JSON");
    const response = await GET(request("GET"));
    expect(response.status).toBe(200);
    expect((await response.json()).loadError).toContain("not valid JSON");
  });

  it("names a wrong environment variable and still opens the page", async () => {
    vi.stubEnv("DREMIO_VERIFY_SSL", "yes");
    vi.stubEnv("DREMIO_BASE_URL", "https://dremio.example");
    expect(await find("Environment variables")).toMatchObject({ status: "failed", detail: expect.stringContaining("DREMIO_VERIFY_SSL must be true or false") });
    expect((await (await GET(request("GET"))).json()).dremioError).toContain("DREMIO_VERIFY_SSL");
  });
});

describe("environment values", () => {
  it("gives quoted values from docker --env-file the same meaning as in .env files", () => {
    const environment: Record<string, string | undefined> = {
      CONFIG_ADMIN_TOKEN: `"${admin}"`, DB_HOST: '""', LLM_EXTRA_BODY: `'{"a":"b"}'`, DREMIO_CA_CERTIFICATE: '"-----BEGIN CERTIFICATE-----\\nabc\\n-----END CERTIFICATE-----"',
      DB_PASSWORD: '"part of it"', LLM_MODEL: "plain", OTHER: '"untouched"',
    };
    expect(normalizeEnvironment(environment).sort()).toEqual(["CONFIG_ADMIN_TOKEN", "DB_HOST", "DREMIO_CA_CERTIFICATE", "LLM_EXTRA_BODY"]);
    expect(environment).toEqual({
      CONFIG_ADMIN_TOKEN: admin, DB_HOST: "", LLM_EXTRA_BODY: '{"a":"b"}', DREMIO_CA_CERTIFICATE: "-----BEGIN CERTIFICATE-----\nabc\n-----END CERTIFICATE-----",
      DB_PASSWORD: '"part of it"', LLM_MODEL: "plain", OTHER: '"untouched"',
    });
    expect(normalizeEnvironment(environment)).toEqual([]);
  });
});

describe("network failures", () => {
  it("finds the cause inside wrapped and combined errors without exposing messages", () => {
    const wrapped = new TypeError("fetch failed", { cause: new AggregateError([Object.assign(new Error("connect 10.0.0.9"), { code: "ECONNREFUSED" })]) });
    expect(networkFailure(wrapped)).toMatchObject({ code: "ECONNREFUSED", hint: expect.not.stringContaining("10.0.0.9") });
    expect(networkFailure(new Error("secret"))).toMatchObject({ code: "UNKNOWN", hint: expect.not.stringContaining("secret") });
  });
});
