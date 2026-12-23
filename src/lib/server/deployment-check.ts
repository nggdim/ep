import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DiagnosticReport, DiagnosticStep } from "@/lib/diagnostics";
import { configPath, configuredDatabase, configuredDremio, ConnectionError, loadBootstrapConnections } from "./connections";
import { ENVIRONMENT_GROUPS, quotedEnvironment } from "./environment";

type Outcome = Omit<DiagnosticStep, "label">;
const PROXY_VARIABLES = ["HTTPS_PROXY", "HTTP_PROXY", "NO_PROXY"];

function address(request: Request): Outcome {
  const origin = request.headers.get("origin");
  const host = request.headers.get("host") ?? new URL(request.url).host;
  if (!origin) return { status: "warning", detail: `The app received Host ${host}, but the browser did not send its own address.` };
  const url = new URL(origin);
  const loopback = ["localhost", "[::1]"].includes(url.hostname) || /^127\./.test(url.hostname);
  if (url.protocol !== "https:" && !loopback) {
    return {
      status: "failed", detail: `This page was opened over HTTP at ${url.host}. Browsers will not keep the secure Dremio connection cookie, so users cannot connect.`,
      fix: "Serve the app over HTTPS, usually by adding a certificate to the load balancer or reverse proxy.",
    };
  }
  return { status: "ok", detail: `The browser and the app agree on the address ${url.host}${url.protocol === "https:" ? " over HTTPS" : " (local)"}.` };
}

async function inContainer(): Promise<boolean> {
  if (process.env.KUBERNETES_SERVICE_HOST) return true;
  return access("/.dockerenv", constants.F_OK).then(() => true, () => false);
}

/** Whether the folder is on its own mount rather than the container's disposable file system. */
async function isMounted(folder: string): Promise<boolean | undefined> {
  try {
    const mounts = (await readFile("/proc/self/mountinfo", "utf8")).split("\n").map((line) => line.split(" ")[4]?.replace(/\\040/g, " ")).filter(Boolean);
    return mounts.some((mount) => mount !== "/" && (folder === mount || folder.startsWith(`${mount}/`)));
  } catch { return undefined; }
}

async function settingsFile(): Promise<Outcome> {
  const file = path.resolve(/* turbopackIgnore: true */ configPath());
  const folder = path.dirname(file);
  const user = typeof process.getuid === "function" ? `uid ${process.getuid()}` : "the app's user";
  const probe = path.join(folder, `.write-check-${randomUUID()}`);
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(probe, "", { flag: "wx", mode: 0o600 });
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? String(error.code) : "unknown";
    return {
      status: "failed", detail: `The app (${user}) cannot write to ${folder} (${code}). Connections cannot be saved from this page.`,
      fix: code === "EROFS" ? `Mount a writable volume at ${folder}, or set the connections as environment variables.`
        : code === "ENOSPC" ? "Free up disk space on the server."
          : `Give ${user} ownership of ${folder}. On Kubernetes, set securityContext.fsGroup; on Docker, change the owner of the mounted folder.`,
    };
  } finally { await rm(probe, { force: true }).catch(() => undefined); }
  try { await loadBootstrapConnections(); } catch (error) {
    if (!(error instanceof ConnectionError)) throw error;
    return { status: "failed", detail: `${file} could not be used: ${error.message}`, fix: "Correct or delete the file, then save the connections again." };
  }
  const exists = await stat(file).then(() => true, () => false);
  if (await inContainer() && await isMounted(folder) === false) {
    return {
      status: "warning", detail: `Settings are stored in ${file}, inside the container. They will be lost when the container is replaced.`,
      fix: `Mount a persistent volume at ${folder}, or set the connections as environment variables.`,
    };
  }
  return { status: "ok", detail: `${file} is writable${exists ? " and readable" : "; nothing has been saved yet"}.` };
}

async function environmentCheck(): Promise<Outcome> {
  const quoted = quotedEnvironment();
  if (quoted.length) {
    return { status: "warning", detail: `These variables still begin and end with quotation marks: ${quoted.join(", ")}.`, fix: "Remove the quotes, unless they are really part of the value. Docker's --env-file keeps them." };
  }
  const names = { LLM: "model (LLM_*)", DB: "PostgreSQL (DB_*)", DREMIO: "Dremio (DREMIO_*)" };
  const active = Object.entries(ENVIRONMENT_GROUPS).filter(([, keys]) => keys.some((key) => process.env[key]?.trim())).map(([group]) => names[group as keyof typeof names]);
  const proxies = PROXY_VARIABLES.filter((name) => process.env[name] || process.env[name.toLowerCase()]);
  for (const check of [configuredDatabase, configuredDremio]) {
    try { await check(); } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      // An unreadable settings file is reported by its own step.
      if (error.status === 503 || active.length) return { status: "failed", detail: error.message, fix: "Correct the variable in the deployment, then restart the app. Leave a whole group blank to use saved settings instead." };
    }
  }
  return {
    status: "ok",
    detail: `${active.length ? `Set by environment variables: ${active.join(", ")}.` : "No connections are set by environment variables."}${proxies.length ? ` Proxy variables present: ${proxies.join(", ")}; each connection uses them only when its proxy option is on.` : ""}`,
  };
}

/** Checks the hosting setup itself. Run by a signed-in administrator, so server paths may be shown. */
export async function checkDeployment(request: Request): Promise<DiagnosticReport> {
  const started = Date.now();
  const steps: DiagnosticStep[] = [
    { label: "Address and HTTPS", ...address(request) },
    { label: "Environment variables", ...await environmentCheck() },
    { label: "Settings storage", ...await settingsFile() },
    { label: "Runtime", status: "ok", detail: `Node.js ${process.version} on ${process.platform}/${process.arch}${await inContainer() ? ", in a container" : ""}. Server time ${new Date().toISOString()}.` },
  ];
  return { title: "Deployment check", startedAt: new Date(started).toISOString(), durationMs: Date.now() - started, steps };
}
