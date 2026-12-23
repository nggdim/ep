import type { DremioSettings } from "@/lib/connections";
import type { DiagnosticReport, DiagnosticStep } from "@/lib/diagnostics";
import { formatDremioPath } from "@/lib/dremio";
import { fetchApi } from "./api-transport";
import { ConnectionError, readLimited } from "./connections";
import { DremioClient, dremioEndpoint } from "./dremio";
import { networkFailure } from "./network-error";

const REACH_TIMEOUT_MS = 15000;
const TOTAL_TIMEOUT_MS = 80000;
const SLOW_QUERY_MS = 10000;
const TABLE_BATCH = 5;

type Outcome = Omit<DiagnosticStep, "label">;

const isLoopback = (url: URL) => ["localhost", "[::1]"].includes(url.hostname) || /^127\./.test(url.hostname);
const PROXY_VARIABLES = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"];

function networkFix(code: string, url: URL, settings: DremioSettings): string {
  if (isLoopback(url)) return "This address means the machine or container running this app, not your computer. Use an address for Dremio that the container can reach.";
  if (/SELF_SIGNED|UNABLE_TO_VERIFY|UNABLE_TO_GET_ISSUER/.test(code)) {
    return settings.caCertificate
      ? "The private CA certificate entered here did not issue Dremio's certificate. Paste the issuing root certificate, plus any intermediate certificates."
      : "Paste your organisation's CA certificate into Private CA certificate.";
  }
  if (code === "ERR_TLS_CERT_ALTNAME_INVALID") return "Use the host name listed in Dremio's certificate instead of an IP address or alias.";
  if (code === "CERT_HAS_EXPIRED") return "Renew the certificate on the Dremio server.";
  if (code === "ERR_SSL_WRONG_VERSION_NUMBER") return "Dremio is not using HTTPS on this port. Use its HTTPS port, or enable TLS on Dremio.";
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return "Check the spelling, and that the server or container running this app can resolve internal host names.";
  if (code === "ECONNREFUSED") return "Check the port. Dremio's console uses 9047 unless it was changed or sits behind a load balancer.";
  const proxy = PROXY_VARIABLES.some((name) => process.env[name]);
  return `Allow traffic from this app's server to ${url.host} in the firewall or network policy.${settings.trustEnv ? " The server's proxy is in use; add Dremio to NO_PROXY if it is internal." : proxy ? " The server has a proxy configured that Dremio is not using; turn on the proxy option if it is needed." : ""}`;
}

/** Calls the API without a token: a real Dremio server answers 401, which proves the address before a token is involved. */
async function reach(settings: DremioSettings, signal: AbortSignal): Promise<Outcome> {
  const url = new URL(settings.baseUrl);
  const started = Date.now();
  let response: Response;
  let body: string;
  try {
    response = await fetchApi(dremioEndpoint(settings), `${settings.baseUrl}/api/v3/catalog`, {
      headers: { Accept: "application/json" }, redirect: "manual", cache: "no-store", signal: AbortSignal.any([signal, AbortSignal.timeout(REACH_TIMEOUT_MS)]),
    });
    body = response.body ? await readLimited(response, 256 * 1024) : "";
  } catch (error) {
    const { code, hint } = networkFailure(error);
    // The hint's first sentence says what happened; the fix below is specific to Dremio.
    return { status: "failed", detail: `${url.host}: ${hint.split(". ")[0].replace(/\.$/, "")} (${code}).`, fix: networkFix(code, url, settings) };
  }
  const time = `${Date.now() - started} ms`;
  if (response.status >= 300 && response.status < 400) {
    let target = "another address";
    try { const location = new URL(response.headers.get("location") ?? "", url); target = `${location.origin}${location.pathname}`; } catch { /* keep the generic text */ }
    return { status: "failed", detail: `${url.host} redirected to ${target} (HTTP ${response.status}).`, fix: "Enter the final Dremio address. If the redirect goes to a sign-in page, allow this app's server to call Dremio's API without it." };
  }
  if (/^\s*</.test(body)) return { status: "failed", detail: `${url.host} answered with a web page instead of Dremio's API (HTTP ${response.status}).`, fix: "A proxy, sign-in page or different site is answering. Use the address that serves Dremio's console, and let /api/v3 through." };
  if (response.status === 401) return { status: "ok", detail: `Dremio answered at ${url.host} in ${time}.` };
  if (response.status === 404) return { status: "failed", detail: `${url.host} answered, but has no Dremio API at ${url.pathname.replace(/\/$/, "")}/api/v3 (HTTP 404).`, fix: "Use the base address of the Dremio console, without extra path segments. Dremio Cloud addresses are not supported." };
  if (response.status >= 500) return { status: "failed", detail: `${url.host} answered with HTTP ${response.status}.`, fix: "The address works, but Dremio itself is unavailable behind it. Check that Dremio is running." };
  return { status: "warning", detail: `${url.host} answered with HTTP ${response.status}; Dremio normally asks for a token (401).`, fix: "Check that a gateway or firewall is not answering for Dremio." };
}

function certificate(settings: DremioSettings): Outcome {
  if (!settings.baseUrl.startsWith("https:")) return { status: "skipped", detail: "HTTP is used, so there is no certificate. This is allowed only for a local address." };
  if (!settings.verifySsl) return { status: "warning", detail: "Certificate checks are turned off, so users' tokens could be intercepted.", fix: "Turn checks on, and paste your CA certificate if Dremio uses a private one." };
  return { status: "ok", detail: settings.caCertificate ? "Dremio's certificate was verified with your private CA certificate." : "Dremio's certificate was verified with the standard certificate authorities." };
}

function failure(error: unknown, fix: string): Outcome {
  if (!(error instanceof ConnectionError)) throw error;
  return { status: "failed", detail: error.detail || error.message, fix };
}

export async function diagnoseDremio(settings: DremioSettings, token: string | undefined, requestSignal: AbortSignal): Promise<DiagnosticReport> {
  const started = Date.now();
  const signal = AbortSignal.any([requestSignal, AbortSignal.timeout(TOTAL_TIMEOUT_MS)]);
  const steps: DiagnosticStep[] = [];
  const add = (label: string, outcome: Outcome) => { steps.push({ label, ...outcome }); return outcome.status !== "failed"; };
  const skip = (labels: string[], detail: string) => labels.forEach((label) => add(label, { status: "skipped", detail }));
  const tableLabel = "Suggested tables";
  const finish = (): DiagnosticReport => ({ title: "Dremio connection check", startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, steps });

  if (!add("Reach Dremio", await reach(settings, signal))) {
    skip(["Certificate", "Accept token", "List folders", "Run a query", "Search tables", tableLabel], "Not checked, because Dremio could not be reached.");
    return finish();
  }
  add("Certificate", certificate(settings));
  if (!token) {
    skip(["Accept token", "List folders", "Run a query", "Search tables", tableLabel], "Enter a personal access token for testing to check this.");
    return finish();
  }
  const client = new DremioClient(settings, token, signal);
  try {
    const { items } = await client.listCatalog();
    add("Accept token", { status: "ok", detail: "Dremio accepted the token." });
    add("List folders", items.length
      ? { status: "ok", detail: `The token can see ${items.length} top-level ${items.length === 1 ? "folder" : "folders"}.` }
      : { status: "warning", detail: "The token works, but its account cannot see any folders.", fix: "In Dremio, give the user or their role access to a space or source." });
  } catch (error) {
    const rejected = error instanceof ConnectionError && error.status === 401;
    add(rejected ? "Accept token" : "List folders", failure(error, rejected
      ? "Create a new token in Dremio under Account Settings. If every token fails, check that personal access tokens are enabled (support key auth.personal-access-tokens.enabled) and that this is Dremio Enterprise."
      : "Check that a gateway in front of Dremio passes the Authorization header and /api/v3 through unchanged."));
    skip(["Run a query", "Search tables", tableLabel], "Not checked, because an earlier step failed.");
    return finish();
  }
  const queryStarted = Date.now();
  try {
    const { rows } = await client.runSql("SELECT 1 AS feedback", { limit: 1, timeoutMs: 40000 });
    const seconds = Math.round((Date.now() - queryStarted) / 1000);
    add("Run a query", rows[0]?.feedback !== "1" ? { status: "failed", detail: "The query ran but returned an unexpected result.", fix: "Check that the Dremio version supports REST API v3." }
      : Date.now() - queryStarted > SLOW_QUERY_MS ? { status: "warning", detail: `A simple query took ${seconds} seconds.`, fix: "The engine may have been starting. Run this again; if it stays slow, check engine and queue settings in Dremio." }
        : { status: "ok", detail: `A simple query finished in ${Date.now() - queryStarted} ms.` });
    try {
      await client.searchTables("a");
      add("Search tables", { status: "ok", detail: "INFORMATION_SCHEMA can be searched." });
    } catch (error) { add("Search tables", failure(error, "Table search will not work, but browsing folders still does. Check access to INFORMATION_SCHEMA.")); }
  } catch (error) {
    add("Run a query", failure(error, "Open the Jobs page in Dremio for the full error, and check that an engine is running and the user may use a queue."));
    skip(["Search tables"], "Not checked, because queries do not run.");
  }
  if (!settings.tables.length) {
    skip([tableLabel], "None are configured. This is optional.");
    return finish();
  }
  const problems: string[] = [];
  for (let start = 0; start < settings.tables.length; start += TABLE_BATCH) {
    await Promise.all(settings.tables.slice(start, start + TABLE_BATCH).map(async (table) => {
      const name = formatDremioPath(table.path);
      try {
        const { columns } = await client.describeTable(table.path);
        const missing = (table.columns ?? []).filter((note) => !columns.some((column) => column.name === note.name)).map((note) => note.name);
        if (missing.length) problems.push(`${name} no longer has: ${missing.join(", ")}`);
      } catch (error) {
        if (!(error instanceof ConnectionError)) throw error;
        problems.push(`${name}: ${error.status === 404 ? "not found, or not visible to this token" : error.status === 403 ? "no access with this token" : error.message}`);
      }
    }));
  }
  add(tableLabel, problems.length
    ? { status: "warning", detail: problems.join("; "), fix: "Correct the path or columns below, or grant access. Paths are case-sensitive in some sources." }
    : { status: "ok", detail: `All ${settings.tables.length} can be read with this token.` });
  return finish();
}
