import { createHash, randomUUID, timingSafeEqual } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "pg";
import { APICallError, createUIMessageStream, createUIMessageStreamResponse, generateText, simulateStreamingMiddleware, streamText, wrapLanguageModel, type LanguageModelMiddleware, type ModelMessage, type UIMessage, type LanguageModel, type TextStreamPart, type ToolSet } from "ai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { z } from "zod";
import {
  DEFAULT_CONNECTIONS, isVercelAiGateway, type ApiEndpointSettings, type ApiSettings, type Connections, type ConnectionTestResult,
  isReasoningEffort, modelReasoningEfforts, type ModelCatalog, type ReasoningEffort,
  type DatabaseSettings, type DremioSettings, type DremioTable, type PublicConnections,
  MAX_CHAT_MESSAGES, MAX_CHAT_MESSAGE_CHARS, MAX_CHAT_TOTAL_CHARS, type ModelChatMessage, type ModelChatMetadata, type ModelChatToolActivity,
  HKEX_SERVER_TIMEOUT_MS, isOutputTokenLimit, MAX_OUTPUT_TOKENS, MIN_OUTPUT_TOKENS, OUTPUT_TOKEN_STEPS, outputTokenLimit, type OutputTokenLimits,
  isMaxTokensParam, isStructuredOutputMode, MAX_TOKENS_PARAMS, STRUCTURED_OUTPUT_MODES, type ProviderOverrides, type RequestHeaders,
} from "@/lib/connections";
import { isDremioPath } from "@/lib/dremio";
import { CONNECTION_PROBE_PROMPT, MAX_TEST_IMAGE_BYTES, modelTestBody, TEST_IMAGE_TYPES, type ModelTestRequest } from "@/lib/model-tester";
import {
  applyProviderOverrides, BLOCKED_HEADER_NAMES, BODY_KEY_PATTERN, extractJsonText, HEADER_NAME_PATTERN, MAX_DROP_PARAMS,
  MAX_EXTRA_BODY_CHARS, MAX_REQUEST_HEADERS, PROTECTED_BODY_KEYS, providerHeaders,
} from "@/lib/provider-request";
import { fetchApi } from "./api-transport";
import { ENVIRONMENT_GROUPS } from "./environment";
import { networkFailure } from "./network-error";

export class ConnectionError extends Error {
  /** `detail` holds redacted technical facts for administrators; public responses must not include it. */
  constructor(message: string, public status = 400, public detail?: string) { super(message); }
}

export function authorizeConfiguration(request: Request) {
  const expected = process.env.CONFIG_ADMIN_TOKEN;
  if (!expected || expected.length < 32) {
    throw new ConnectionError("Set CONFIG_ADMIN_TOKEN to at least 32 characters on the server before configuring connections.", 503);
  }
  const actual = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
  const a = Buffer.from(actual);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !timingSafeEqual(a, b)) throw new ConnectionError("Invalid administrator token. It must match CONFIG_ADMIN_TOKEN in the running deployment. If you changed that value, restart or redeploy the app.", 401);
  checkRequestOrigin(request);
}

export function checkRequestOrigin(request: Request) {
  const origin = request.headers.get("origin");
  if (origin) {
    let originHost: string;
    try { originHost = new URL(origin).host; } catch {
      throw new ConnectionError("Invalid request origin.", 403);
    }
    // Next.js can normalize request.url to localhost even when the browser uses an IP.
    const host = request.headers.get("host") ?? new URL(request.url).host;
    if (originHost !== host) {
      throw new ConnectionError(`Cross-origin requests are not allowed. The browser used ${originHost.slice(0, 200)}, but the app received Host ${host.slice(0, 200)}. If you opened the correct address, configure the reverse proxy to pass on the original Host header.`, 403);
    }
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new ConnectionError("Settings must be a JSON object.");
  return value as Record<string, unknown>;
}

function text(value: unknown, label: string, max = 2048): string {
  if (typeof value !== "string" || value.length > max || value.includes("\0")) {
    throw new ConnectionError(`${label} must be text of at most ${max} characters.`);
  }
  return value;
}

function secret(value: unknown, previous: string | undefined, label: string) {
  return value === undefined ? previous ?? "" : text(value, label, 16384);
}

export function parseApiEndpoint(value: unknown, previous = DEFAULT_CONNECTIONS.api): ApiEndpointSettings {
  const input = object(value);
  const baseUrl = text(input.baseUrl, "Base URL").trim().replace(/\/+$/, "");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new ConnectionError("Enter a valid API base URL."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConnectionError("API base URL must use HTTP(S), without credentials, a query string or a fragment.");
  }
  const sameEndpoint = baseUrl === previous.baseUrl;
  const apiKey = secret(input.apiKey, sameEndpoint ? previous.apiKey : undefined, "API key");
  if (/[\r\n]/.test(apiKey)) throw new ConnectionError("API key cannot contain line breaks.");
  const requestHeaders = parseRequestHeaders(input.requestHeaders, sameEndpoint ? previous.requestHeaders : undefined);
  if ((apiKey || requestHeaders) && url.protocol !== "https:") {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (host !== "localhost" && host !== "::1" && !/^127\./.test(host)) {
      throw new ConnectionError("Use HTTPS when sending an API key or custom headers, except to a local loopback endpoint.");
    }
  }
  if (input.verifySsl !== undefined && typeof input.verifySsl !== "boolean") {
    throw new ConnectionError("SSL certificate verification must be enabled or disabled.");
  }
  if (input.trustEnv !== undefined && typeof input.trustEnv !== "boolean") {
    throw new ConnectionError("Environment proxy use must be enabled or disabled.");
  }
  const caCertificate = input.caCertificate === undefined ? undefined : text(input.caCertificate, "API CA certificate", 32768).trim();
  if (caCertificate && (url.protocol !== "https:" || input.verifySsl !== true || !caCertificate.includes("-----BEGIN CERTIFICATE-----"))) {
    throw new ConnectionError("An API CA certificate requires HTTPS with certificate verification enabled and must be PEM encoded.");
  }
  return {
    baseUrl, apiKey,
    ...(input.trustEnv === undefined ? {} : { trustEnv: input.trustEnv }),
    ...(input.verifySsl === undefined ? {} : { verifySsl: input.verifySsl }),
    ...(caCertificate === undefined ? {} : { caCertificate }),
    ...(requestHeaders ? { requestHeaders } : {}),
  };
}

function parseRequestHeaders(value: unknown, previous: RequestHeaders | undefined): RequestHeaders | undefined {
  if (value === undefined || value === null) return undefined;
  const input = object(value);
  const entries = Object.entries(input);
  if (!entries.length) return undefined;
  if (entries.length > MAX_REQUEST_HEADERS) throw new ConnectionError(`Use at most ${MAX_REQUEST_HEADERS} custom request headers.`);
  const seen = new Set<string>();
  const headers: RequestHeaders = {};
  for (const [name, raw] of entries) {
    const key = name.toLowerCase();
    if (!HEADER_NAME_PATTERN.test(name)) throw new ConnectionError(`"${name.slice(0, 40)}" is not a valid header name.`);
    if (BLOCKED_HEADER_NAMES.some((blocked) => blocked === key)) throw new ConnectionError(`The ${name} header is managed by the app and cannot be customised.`);
    if (seen.has(key)) throw new ConnectionError(`The ${name} header is listed more than once.`);
    seen.add(key);
    let headerValue: string;
    if (raw === null) {
      const saved = Object.entries(previous ?? {}).find(([savedName, savedValue]) => savedName.toLowerCase() === key && typeof savedValue === "string");
      if (!saved) throw new ConnectionError(`The ${name} header has no saved value. Enter a value.`);
      headerValue = saved[1] as string;
    } else {
      headerValue = text(raw, `The ${name} header value`, 4096);
    }
    if (!headerValue.trim() || /[\r\n]/.test(headerValue)) throw new ConnectionError(`The ${name} header value must be a single non-empty line.`);
    headers[name] = headerValue.trim();
  }
  return headers;
}

function parseProviderOverrides(input: Record<string, unknown>): ProviderOverrides {
  if (input.structuredOutput !== undefined && input.structuredOutput !== "" && !isStructuredOutputMode(input.structuredOutput)) {
    throw new ConnectionError(`Structured output must be one of: ${STRUCTURED_OUTPUT_MODES.join(", ")}.`);
  }
  if (input.streaming !== undefined && typeof input.streaming !== "boolean") throw new ConnectionError("Streaming must be enabled or disabled.");
  if (input.maxTokensParam !== undefined && input.maxTokensParam !== "" && !isMaxTokensParam(input.maxTokensParam)) {
    throw new ConnectionError(`The max-token parameter must be one of: ${MAX_TOKENS_PARAMS.join(", ")}.`);
  }
  let dropParams: string[] | undefined;
  if (input.dropParams !== undefined && input.dropParams !== null) {
    if (!Array.isArray(input.dropParams) || input.dropParams.length > MAX_DROP_PARAMS) {
      throw new ConnectionError(`Parameters to drop must be a list of at most ${MAX_DROP_PARAMS} names.`);
    }
    dropParams = [...new Set(input.dropParams.map((name) => {
      if (typeof name !== "string" || !BODY_KEY_PATTERN.test(name.trim())) throw new ConnectionError("Parameters to drop must be plain request-body key names.");
      if (PROTECTED_BODY_KEYS.some((key) => key === name.trim())) throw new ConnectionError(`The ${name.trim()} request parameter is managed by the app and cannot be dropped.`);
      return name.trim();
    }))];
  }
  let extraBody: Record<string, unknown> | undefined;
  if (input.extraBody !== undefined && input.extraBody !== null) {
    const body = object(input.extraBody);
    if (JSON.stringify(body).length > MAX_EXTRA_BODY_CHARS) throw new ConnectionError(`Extra request parameters must fit in ${MAX_EXTRA_BODY_CHARS.toLocaleString("en-US")} characters of JSON.`);
    for (const key of Object.keys(body)) {
      if (!BODY_KEY_PATTERN.test(key)) throw new ConnectionError("Extra request parameters must use plain top-level key names.");
      if (PROTECTED_BODY_KEYS.some((protectedKey) => protectedKey === key)) throw new ConnectionError(`The ${key} request parameter is managed by the app and cannot be set here.`);
    }
    extraBody = Object.keys(body).length ? body : undefined;
  }
  return {
    ...(isStructuredOutputMode(input.structuredOutput) ? { structuredOutput: input.structuredOutput } : {}),
    ...(input.streaming === undefined ? {} : { streaming: input.streaming }),
    ...(isMaxTokensParam(input.maxTokensParam) ? { maxTokensParam: input.maxTokensParam } : {}),
    ...(dropParams?.length ? { dropParams } : {}),
    ...(extraBody ? { extraBody } : {}),
  };
}

export function parseApi(value: unknown, previous = DEFAULT_CONNECTIONS.api): ApiSettings {
  const endpoint = parseApiEndpoint(value, previous);
  const input = object(value);
  const model = text(input.model, "Model", 256).trim();
  if (!model) throw new ConnectionError("A model ID is required.");
  if (input.useModelCatalog !== undefined && typeof input.useModelCatalog !== "boolean") {
    throw new ConnectionError("Model catalog discovery must be enabled or disabled.");
  }
  if (input.reasoningEffort !== undefined && input.reasoningEffort !== "" && !isReasoningEffort(input.reasoningEffort)) {
    throw new ConnectionError("Choose a valid thinking effort or use the provider default.");
  }
  const outputTokens = parseOutputTokens(input.outputTokens);
  return {
    ...endpoint, model,
    ...(input.useModelCatalog === undefined ? {} : { useModelCatalog: input.useModelCatalog }),
    ...(isReasoningEffort(input.reasoningEffort) ? { reasoningEffort: input.reasoningEffort } : {}),
    ...(outputTokens ? { outputTokens } : {}),
    ...parseProviderOverrides(input),
  };
}

function parseOutputTokens(value: unknown): OutputTokenLimits | undefined {
  if (value === undefined || value === null) return undefined;
  const input = object(value);
  const unknown = Object.keys(input).filter((key) => !OUTPUT_TOKEN_STEPS.some((step) => step === key));
  if (unknown.length) throw new ConnectionError("Output-token limits accept only planning, chart and explanation.");
  const limits: OutputTokenLimits = {};
  for (const step of OUTPUT_TOKEN_STEPS) {
    const limit = input[step];
    if (limit === undefined || limit === null || limit === "") continue;
    if (!isOutputTokenLimit(limit)) {
      throw new ConnectionError(`The ${step} output-token limit must be a whole number from ${MIN_OUTPUT_TOKENS.toLocaleString("en-US")} to ${MAX_OUTPUT_TOKENS.toLocaleString("en-US")}.`);
    }
    limits[step] = limit;
  }
  return Object.keys(limits).length ? limits : undefined;
}

export function parseDatabase(value: unknown, previous = DEFAULT_CONNECTIONS.database): DatabaseSettings {
  const input = object(value);
  const host = text(input.host, "Host", 253).trim();
  if (!host || (!isIP(host) && !/^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?$/.test(host))) {
    throw new ConnectionError("Enter a hostname or bare IPv4/IPv6 address, without a scheme or port.");
  }
  if (typeof input.port !== "number" || !Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
    throw new ConnectionError("Port must be an integer between 1 and 65535.");
  }
  const database = text(input.database, "Database", 256).trim();
  const username = text(input.username, "Username", 256).trim();
  if (!database || !username) throw new ConnectionError("Database and username are required.");
  if (typeof input.ssl !== "boolean") throw new ConnectionError("TLS must be enabled or disabled.");
  const caCertificate = text(input.caCertificate, "CA certificate", 32768).trim();
  if (caCertificate && (!input.ssl || !caCertificate.includes("-----BEGIN CERTIFICATE-----"))) {
    throw new ConnectionError("A CA certificate requires TLS and must be PEM encoded.");
  }
  return {
    host, port: input.port, database, username, ssl: input.ssl, caCertificate,
    password: secret(input.password, previous.password, "Password"),
  };
}

export const MAX_CONFIGURED_DREMIO_TABLES = 50;

function textList(value: unknown, label: string, maxItems: number, maxLength: number): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > maxItems) throw new ConnectionError(`${label} must be a list of at most ${maxItems} entries.`);
  const items = value.map((item) => text(item, label, maxLength).trim()).filter(Boolean);
  return items.length ? items : undefined;
}

function parseDremioTable(value: unknown): DremioTable {
  const input = object(value);
  if (!isDremioPath(input.path)) throw new ConnectionError("Each Dremio table needs a full path, for example Sales.Europe.orders.");
  const columns = input.columns === undefined || input.columns === null ? [] : input.columns;
  if (!Array.isArray(columns) || columns.length > 200) throw new ConnectionError("Describe at most 200 columns per Dremio table.");
  const notes = textList(input.notes, "Dremio table notes", 20, 500);
  const questions = textList(input.questions, "Dremio example questions", 6, 300);
  const described = columns.map((item) => {
    const column = object(item);
    const name = text(column.name, "Column name", 255).trim();
    if (!name) throw new ConnectionError("Each described Dremio column needs a name.");
    const unit = column.unit === undefined || column.unit === null ? "" : text(column.unit, "Column unit", 60).trim();
    return { name, description: text(column.description, "Column description", 500).trim(), ...(unit ? { unit } : {}) };
  }).filter((column) => column.description || column.unit);
  return {
    path: [...input.path],
    title: text(input.title, "Dremio table title", 120).trim() || input.path.at(-1)!,
    description: text(input.description, "Dremio table description", 2000).trim(),
    ...(described.length ? { columns: described } : {}),
    ...(notes ? { notes } : {}),
    ...(questions ? { questions } : {}),
  };
}

export function parseDremio(value: unknown): DremioSettings {
  const input = object(value);
  const baseUrl = text(input.baseUrl, "Dremio URL").trim().replace(/\/+$/, "").replace(/\/api\/v3$/i, "");
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new ConnectionError("Enter a valid Dremio URL, for example https://dremio.example.com."); }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new ConnectionError("The Dremio URL must use HTTPS, without credentials, a query string or a fragment.");
  }
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (url.protocol !== "https:" && host !== "localhost" && host !== "::1" && !/^127\./.test(host)) {
    throw new ConnectionError("Use HTTPS for Dremio, because users' access tokens are sent to it. HTTP is allowed only for a local loopback address.");
  }
  if (input.verifySsl !== undefined && typeof input.verifySsl !== "boolean") throw new ConnectionError("Certificate verification must be enabled or disabled.");
  if (input.trustEnv !== undefined && typeof input.trustEnv !== "boolean") throw new ConnectionError("Environment proxy use must be enabled or disabled.");
  const verifySsl = input.verifySsl !== false;
  const caCertificate = input.caCertificate === undefined ? "" : text(input.caCertificate, "Dremio CA certificate", 32768).trim();
  if (caCertificate && (url.protocol !== "https:" || !verifySsl || !caCertificate.includes("-----BEGIN CERTIFICATE-----"))) {
    throw new ConnectionError("A Dremio CA certificate requires HTTPS with certificate verification enabled and must be PEM encoded.");
  }
  const tables = input.tables === undefined || input.tables === null ? [] : input.tables;
  if (!Array.isArray(tables) || tables.length > MAX_CONFIGURED_DREMIO_TABLES) throw new ConnectionError(`Describe at most ${MAX_CONFIGURED_DREMIO_TABLES} Dremio tables.`);
  const parsed = tables.map(parseDremioTable);
  if (new Set(parsed.map((table) => JSON.stringify(table.path))).size !== parsed.length) throw new ConnectionError("Each Dremio table can be described only once.");
  return { baseUrl, verifySsl, caCertificate, ...(input.trustEnv ? { trustEnv: true } : {}), tables: parsed };
}

export function publicConnections(settings: Connections): PublicConnections {
  const { apiKey, requestHeaders, ...api } = settings.api;
  const { password, ...database } = settings.database;
  return {
    api: {
      ...api, hasApiKey: Boolean(apiKey),
      ...(requestHeaders ? { headerNames: Object.keys(requestHeaders) } : {}),
      ...(process.env.AI_GATEWAY_API_KEY?.trim() ? { environmentApiKeyAvailable: true } : {}),
    },
    database: { ...database, hasPassword: Boolean(password) },
  };
}

export function effectiveApiSettings<T extends Pick<ApiSettings, "baseUrl" | "apiKey">>(settings: T): T {
  const environmentKey = process.env.AI_GATEWAY_API_KEY;
  if (!isVercelAiGateway(settings.baseUrl) || !environmentKey?.trim()) return settings;
  if (environmentKey.length > 16384 || /[\0\r\n]/.test(environmentKey)) {
    throw new ConnectionError("AI_GATEWAY_API_KEY in the server environment is invalid. Use a single-line Gateway API key.", 503);
  }
  return { ...settings, apiKey: environmentKey.trim() };
}

function apiKeyHint(settings: Pick<ApiSettings, "baseUrl">): string {
  return isVercelAiGateway(settings.baseUrl) && process.env.AI_GATEWAY_API_KEY?.trim()
    ? "AI_GATEWAY_API_KEY in the server environment (it overrides the configured key)"
    : "API key";
}

function apiResponseError(status: number, settings: Pick<ApiSettings, "baseUrl">): ConnectionError {
  const service = isVercelAiGateway(settings.baseUrl) ? "AI Gateway or its upstream model provider" : "The configured model service";
  if (status === 503) {
    return new ConnectionError(`API returned HTTP 503. ${service} is unavailable for this request. This status alone does not establish an invalid API key. Wait briefly and resend; if it persists, check provider status and model availability or ask the administrator to select another tool-capable model. No automatic retry or model switch was performed.`, 503);
  }
  if (status === 429) {
    return new ConnectionError("API returned HTTP 429. The provider rate limit or account quota was reached. Wait before resending, or ask the administrator to check provider usage, credits and limits. No automatic retry was performed.", 429);
  }
  if (status === 502 || status === 504) {
    return new ConnectionError(`API returned HTTP ${status}. ${service} could not complete the upstream request. Wait briefly and resend; if it persists, check provider status. No automatic retry was performed.`, status);
  }
  if (status === 400 || status === 422) {
    return new ConnectionError(`API returned HTTP ${status}. The provider rejected the request body. Open Provider compatibility to change the structured-output mode, drop or rename parameters, or add extra ones, and use the Raw request console to read the provider's own error message.`, 502);
  }
  return new ConnectionError(`API returned HTTP ${status}. Check the saved URL, ${apiKeyHint(settings)}, model and provider access.`, 502);
}

export function configPath() {
  return process.env.CONNECTION_CONFIG_PATH || path.join(process.cwd(), ".local", "connections.json");
}

async function loadConnectionDocument(): Promise<Record<string, unknown>> {
  let data: string;
  try { data = await readFile(/* turbopackIgnore: true */ configPath(), "utf8"); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw settingsFileError("read", error);
  }
  let document: unknown;
  try { document = JSON.parse(data); } catch {
    throw new ConnectionError("The server's settings file is not valid JSON. Restore it from a backup, or delete it and save your connections again.", 500);
  }
  return object(document);
}

/** Names the cause and the remedy without revealing server paths, because public routes also read this file. */
function settingsFileError(action: "read" | "save", error: unknown): unknown {
  const code = error && typeof error === "object" && "code" in error ? String(error.code) : "";
  const remedies: Record<string, string> = {
    EACCES: "The app's user does not have permission. Give it ownership of the mounted settings folder.",
    EPERM: "The app's user does not have permission. Give it ownership of the mounted settings folder.",
    EROFS: "The file system is read-only. Mount a writable volume for settings, or supply them as environment variables.",
    ENOSPC: "The disk is full.",
    ENOTDIR: "CONNECTION_CONFIG_PATH points inside a file instead of a folder.",
    EISDIR: "CONNECTION_CONFIG_PATH points to a folder. It must include a file name.",
  };
  if (!remedies[code]) return error;
  console.error("Settings file access failed", { action, code });
  return new ConnectionError(`The server could not ${action} its settings file (${code}). ${remedies[code]} Run the deployment check in Configuration for details.`, 500);
}

export const CONFIGURATION_TABLE = {
  name: "public.insightful_configuration",
  create: `CREATE TABLE public.insightful_configuration (
    kind text PRIMARY KEY CHECK (kind = 'api'),
    settings jsonb NOT NULL CHECK (jsonb_typeof(settings) = 'object'),
    updated_at timestamptz NOT NULL DEFAULT now()
  )`,
} as const;

export async function loadBootstrapConnections(): Promise<Partial<Connections>> {
  const saved = await loadConnectionDocument();
  return {
    ...(saved.api === undefined ? {} : { api: parseApi(saved.api) }),
    ...(saved.database === undefined ? {} : { database: parseDatabase(saved.database) }),
    ...(saved.dremio === undefined ? {} : { dremio: parseDremio(saved.dremio) }),
  };
}

function environmentBoolean(key: string) {
  const value = process.env[key]?.trim();
  if (!value) return undefined;
  if (value !== "true" && value !== "false") throw new ConnectionError(`${key} must be true or false.`, 503);
  return value === "true";
}

function environmentJson(key: string): unknown {
  const value = process.env[key]?.trim();
  if (!value) return undefined;
  try { return JSON.parse(value); } catch { throw new ConnectionError(`${key} must be valid JSON.`, 503); }
}

function environmentApi(): ApiSettings | undefined {
  const keys = ENVIRONMENT_GROUPS.LLM;
  if (!keys.some((key) => process.env[key]?.trim())) return undefined;
  if (!process.env.LLM_BASE_URL?.trim() || !process.env.LLM_MODEL?.trim()) {
    throw new ConnectionError("Environment configuration requires both LLM_BASE_URL and LLM_MODEL.", 503);
  }
  return parseApi({
    baseUrl: process.env.LLM_BASE_URL,
    model: process.env.LLM_MODEL,
    apiKey: process.env.LLM_API_KEY ?? "",
    reasoningEffort: process.env.LLM_REASONING_EFFORT,
    verifySsl: environmentBoolean("LLM_VERIFY_SSL"),
    trustEnv: environmentBoolean("LLM_TRUST_ENV"),
    useModelCatalog: environmentBoolean("LLM_USE_MODEL_CATALOG"),
    streaming: environmentBoolean("LLM_STREAMING"),
    structuredOutput: process.env.LLM_STRUCTURED_OUTPUT?.trim() || undefined,
    maxTokensParam: process.env.LLM_MAX_TOKENS_PARAM?.trim() || undefined,
    dropParams: process.env.LLM_DROP_PARAMS?.trim() ? process.env.LLM_DROP_PARAMS.split(",").map((name) => name.trim()).filter(Boolean) : undefined,
    extraBody: environmentJson("LLM_EXTRA_BODY"),
    requestHeaders: environmentJson("LLM_REQUEST_HEADERS"),
    ...(process.env.LLM_CA_CERTIFICATE ? { caCertificate: process.env.LLM_CA_CERTIFICATE } : {}),
    outputTokens: Object.fromEntries(OUTPUT_TOKEN_STEPS.map((step) => {
      const value = process.env[`LLM_${step.toUpperCase()}_OUTPUT_TOKENS`];
      return [step, value?.trim() ? Number(value) : undefined];
    })),
  });
}

function environmentDatabase(): DatabaseSettings | undefined {
  const keys = ENVIRONMENT_GROUPS.DB;
  if (!keys.some((key) => process.env[key]?.trim())) return undefined;
  if (!process.env.DB_HOST?.trim() || !process.env.DB_DATABASE?.trim() || !process.env.DB_USERNAME?.trim()) {
    throw new ConnectionError("Environment configuration requires DB_HOST, DB_DATABASE and DB_USERNAME.", 503);
  }
  const ssl = process.env.DB_SSL?.trim() || "true";
  if (ssl !== "true" && ssl !== "false") {
    throw new ConnectionError("DB_SSL must be true or false.", 503);
  }
  return parseDatabase({
    host: process.env.DB_HOST,
    port: process.env.DB_PORT?.trim() ? Number(process.env.DB_PORT) : 5432,
    database: process.env.DB_DATABASE,
    username: process.env.DB_USERNAME,
    password: process.env.DB_PASSWORD ?? "",
    ssl: ssl === "true",
    caCertificate: process.env.DB_CA_CERTIFICATE ?? "",
  });
}

export async function configuredDatabase(): Promise<DatabaseSettings | undefined> {
  const database = environmentDatabase();
  if (database) return database;
  const saved = await loadConnectionDocument();
  return saved.database === undefined ? undefined : parseDatabase(saved.database);
}

function environmentDremio(): DremioSettings | undefined {
  const keys = ENVIRONMENT_GROUPS.DREMIO;
  if (!keys.some((key) => process.env[key]?.trim())) return undefined;
  if (!process.env.DREMIO_BASE_URL?.trim()) throw new ConnectionError("Environment configuration requires DREMIO_BASE_URL.", 503);
  return parseDremio({
    baseUrl: process.env.DREMIO_BASE_URL,
    verifySsl: environmentBoolean("DREMIO_VERIFY_SSL"),
    trustEnv: environmentBoolean("DREMIO_TRUST_ENV"),
    caCertificate: process.env.DREMIO_CA_CERTIFICATE ?? "",
    tables: environmentJson("DREMIO_TABLES"),
  });
}

/** Dremio settings hold no credentials and are read without contacting PostgreSQL. */
export async function configuredDremio(): Promise<DremioSettings | undefined> {
  const dremio = environmentDremio();
  if (dremio) return dremio;
  const saved = await loadConnectionDocument();
  return saved.dremio === undefined ? undefined : parseDremio(saved.dremio);
}

export async function loadSavedDremio(): Promise<DremioSettings> {
  const dremio = await configuredDremio();
  if (!dremio) throw new ConnectionError("Dremio is not set up yet. Ask an administrator to add it in Configuration.", 409);
  return dremio;
}

async function writeConnectionDocument(document: Record<string, unknown>) {
  const file = configPath();
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(temporary, JSON.stringify(document, null, 2), { mode: 0o600, flag: "wx" });
    await rename(temporary, file);
  } catch (error) { throw settingsFileError("save", error); } finally { await rm(temporary, { force: true }).catch(() => undefined); }
}

export async function removeLegacyApi() {
  const saved = await loadConnectionDocument();
  if (saved.api !== undefined) {
    delete saved.api;
    await writeConnectionDocument(saved);
  }
}

const DATABASE_HINTS: Record<string, string> = {
  "28P01": "Authentication failed. Check the username and password.",
  "28000": "Authentication rejected. Check credentials and server access rules.",
  "3D000": "Database does not exist. Check the database name.",
  ECONNREFUSED: "Connection refused. Check the host/IP, port and database listener.",
  ENOTFOUND: "Database hostname could not be resolved from the app's server.",
  EAI_AGAIN: "DNS lookup failed. Check DNS and network access from the app's server.",
  EHOSTUNREACH: "No route to the database. Check network access from the app's server.",
  ECONNRESET: "The database connection was reset. Check firewalls, and that TLS matches the server.",
  "42501": "The database user lacks permissions. Grant SELECT, INSERT and UPDATE on the settings table.",
  "53300": "The database has too many connections.",
  "57P03": "The database is starting up. Try again shortly.",
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: "Database TLS certificate is not trusted. Supply the correct CA certificate.",
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: "Database TLS certificate is not trusted. Supply the correct CA certificate.",
  ETIMEDOUT: "Database connection timed out. Check firewall and network access.",
  CERT_HAS_EXPIRED: "Database TLS certificate has expired.",
  DEPTH_ZERO_SELF_SIGNED_CERT: "Database TLS certificate is not trusted. Supply the correct CA certificate.",
  SELF_SIGNED_CERT_IN_CHAIN: "Database TLS certificate chain is not trusted. Supply the correct CA certificate.",
  ERR_TLS_CERT_ALTNAME_INVALID: "Database hostname does not match the TLS certificate. Use the provider hostname.",
};

/** The cause of a PostgreSQL failure, with its code so it can be matched to server logs. */
function databaseFailure(error: unknown): { code: string; hint?: string } {
  const code = error && typeof error === "object" && "code" in error && /^[A-Z0-9_]{1,60}$/.test(String(error.code)) ? String(error.code) : "unknown";
  if (code === "unknown" && error instanceof Error) {
    if (error.message === "The server does not support SSL connections") return { code: "NO_TLS", hint: "The database does not offer TLS on this port. Turn TLS off only on a trusted network, or enable it on the database." };
    if (/^(timeout expired|Connection terminated due to connection timeout|Query read timeout)$/.test(error.message)) return { code: "TIMEOUT", hint: DATABASE_HINTS.ETIMEDOUT };
  }
  return { code, hint: Object.hasOwn(DATABASE_HINTS, code) ? DATABASE_HINTS[code] : undefined };
}

async function withConfigurationDatabase<T>(settings: DatabaseSettings, operation: (client: Client) => Promise<T>): Promise<T> {
  const client = createPostgresClient(settings, "insightful-configuration");
  let connectionError: Error | undefined;
  client.on("error", (error: Error) => { connectionError = error; });
  try {
    await client.connect();
    const result = await operation(client);
    if (connectionError) throw connectionError;
    return result;
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    const { code, hint } = databaseFailure(error);
    console.error("PostgreSQL configuration storage failed", { code });
    throw new ConnectionError(`Could not read or write PostgreSQL configuration (${code}). ${hint ?? "Check the saved database connection, TLS, settings table and SELECT/INSERT/UPDATE permissions."} No file fallback was used.`, 502);
  } finally {
    try { await client.end(); } catch { console.error("PostgreSQL configuration connection cleanup failed."); }
  }
}

async function readStoredApi(client: Client): Promise<{ initialized: boolean; api?: ApiSettings }> {
  const relation = await client.query<{ relation: string | null }>("SELECT to_regclass($1)::text AS relation", [CONFIGURATION_TABLE.name]);
  if (!relation.rows[0]?.relation) return { initialized: false };
  const result = await client.query<{ settings: unknown }>("SELECT settings FROM public.insightful_configuration WHERE kind = 'api'");
  return {
    initialized: true,
    ...(result.rows.length ? { api: parseApi(result.rows[0].settings) } : {}),
  };
}

async function resolveSavedApi(database: DatabaseSettings | undefined): Promise<ApiSettings | undefined> {
  const stored = database ? await withConfigurationDatabase(database, readStoredApi) : undefined;
  if (stored?.api) return stored.api;
  const api = environmentApi();
  if (api || stored?.initialized) return api;
  const saved = await loadConnectionDocument();
  return saved.api === undefined ? undefined : parseApi(saved.api);
}

export async function loadConnections(): Promise<Connections> {
  const database = await configuredDatabase();
  return {
    api: await resolveSavedApi(database) ?? structuredClone(DEFAULT_CONNECTIONS.api),
    database: database ?? structuredClone(DEFAULT_CONNECTIONS.database),
  };
}

export async function loadSavedApi(): Promise<ApiSettings> {
  const api = await resolveSavedApi(await configuredDatabase());
  if (!api) throw new ConnectionError("Save your API settings before starting a model chat.", 409);
  return api;
}

export async function loadSavedDatabase(): Promise<DatabaseSettings> {
  const database = await configuredDatabase();
  if (!database) throw new ConnectionError("Save your database settings before using database operations.", 409);
  return database;
}

export function parseChatMessages(value: unknown): ModelChatMessage[] {
  if (!Array.isArray(value) || !value.length || value.length > MAX_CHAT_MESSAGES || value.length % 2 === 0) {
    throw new ConnectionError(`Send an alternating conversation ending with a user message, up to ${MAX_CHAT_MESSAGES} messages. Start a new chat if the limit is reached.`);
  }
  let total = 0;
  const messages = value.map((item: unknown, index) => {
    const message = object(item);
    const role: ModelChatMessage["role"] = index % 2 === 0 ? "user" : "assistant";
    if (message.role !== role) throw new ConnectionError("Chat messages must alternate between user and assistant, beginning with a user.");
    const content = text(message.content, "Message", MAX_CHAT_MESSAGE_CHARS).trim();
    if (!content) throw new ConnectionError("Chat messages cannot be empty.");
    total += content.length;
    return { role, content };
  });
  if (total > MAX_CHAT_TOTAL_CHARS) throw new ConnectionError("Chat exceeds the 64,000 character context limit. Start a new chat.");
  return messages;
}

// Initialization and saves share a queue so migration cannot race a local save.
let saveQueue: Promise<unknown> = Promise.resolve();
export function updateConnectionStorage<T>(update: () => Promise<T>): Promise<T> {
  const operation = saveQueue.then(update);
  saveQueue = operation.then(() => undefined, () => undefined);
  return operation;
}

/** Saved in the bootstrap file, so it works without PostgreSQL. */
export function saveDremio(value: unknown): Promise<DremioSettings> {
  return updateConnectionStorage(async () => {
    if (environmentDremio()) {
      throw new ConnectionError("Dremio is managed by environment variables. Edit .env.local or your deployment environment and restart/redeploy; saved settings would not override it.", 409);
    }
    const dremio = parseDremio(value);
    await writeConnectionDocument({ ...await loadConnectionDocument(), dremio });
    return dremio;
  });
}

export function saveConnection(kind: "api" | "database", value: unknown): Promise<PublicConnections> {
  modelCatalogs.clear();
  return updateConnectionStorage(async () => {
    if (kind === "database" && environmentDatabase()) {
      throw new ConnectionError("This connection is managed by environment variables. Edit .env.local or your deployment environment and restart/redeploy; saved settings would not override it.", 409);
    }
    if (kind === "database") {
      const saved = await loadBootstrapConnections();
      const database = parseDatabase(value, saved.database ?? DEFAULT_CONNECTIONS.database);
      // Updating the bootstrap must work even when the old database is unreachable.
      await writeConnectionDocument({ ...saved, database });
      try { return publicConnections(await loadConnections()); } catch (error) {
        throw new ConnectionError(`The database connection was saved in the bootstrap file, but its API configuration could not be loaded. ${error instanceof ConnectionError ? error.message : "Check the new database connection, TLS and configuration permissions."}`, 502);
      }
    }
    const persistApi = async (client: Client) => {
      await client.query("BEGIN");
      try {
        await client.query("SELECT pg_advisory_xact_lock(hashtext('insightful:configuration:api'))");
        const stored = await readStoredApi(client);
        if (!stored.initialized) {
          await client.query("ROLLBACK");
          return undefined;
        }
        const api = parseApi(value, stored.api ?? environmentApi() ?? DEFAULT_CONNECTIONS.api);
        await client.query(`INSERT INTO public.insightful_configuration (kind, settings)
          VALUES ('api', $1::jsonb) ON CONFLICT (kind)
          DO UPDATE SET settings = EXCLUDED.settings, updated_at = now()`, [JSON.stringify(api)]);
        await client.query("COMMIT");
        return api;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch {
          throw new ConnectionError("Configuration save failed and rollback could not be confirmed. Check PostgreSQL before retrying.", 502);
        }
        throw error;
      }
    };
    const database = await configuredDatabase();
    const stored = database ? await withConfigurationDatabase(database, persistApi) : undefined;
    if (stored) {
      // The bootstrap file mirrors the saved settings; PostgreSQL stays authoritative while it is initialized.
      try { await writeConnectionDocument({ ...await loadConnectionDocument(), api: stored }); } catch {
        throw new ConnectionError("API settings were saved in PostgreSQL, but the bootstrap file could not be updated. Check its permissions and retry.", 500);
      }
      return publicConnections({ api: stored, database: database! });
    }
    if (environmentApi()) throw new ConnectionError("Initialize PostgreSQL on the Configuration page to save an override for the environment provider settings.", 409);
    const saved = await loadBootstrapConnections();
    const api = parseApi(value, saved.api ?? DEFAULT_CONNECTIONS.api);
    await writeConnectionDocument({ ...saved, api });
    return publicConnections({ api, database: database ?? DEFAULT_CONNECTIONS.database });
  });
}

const TIMEOUT_MS = 15000;
export function redact(value: string, secrets: (string | undefined)[]) {
  return secrets.reduce<string>((message, key) => key ? message.split(key).join("[redacted]") : message, value);
}

/** The API key and long custom header values; short values would corrupt unrelated text when redacted. */
export function apiSecrets(settings: Pick<ApiEndpointSettings, "apiKey" | "requestHeaders">): string[] {
  const headerValues = Object.values(settings.requestHeaders ?? {}).filter((value): value is string => typeof value === "string" && value.length >= 8);
  return [...(settings.apiKey ? [settings.apiKey] : []), ...headerValues];
}

export async function readLimited(response: Response, maxBytes = 65536) {
  if (!response.body) throw new ConnectionError("API returned an empty response.", 502);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) throw new ConnectionError(`API response exceeded the ${maxBytes / 1024} KB limit.`, 502);
      chunks.push(value);
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function listApiModels(settings: ApiEndpointSettings): Promise<string[]> {
  return (await listApiModelCatalog(settings)).models;
}

// Research turns reuse a recent catalog instead of calling GET /models before every plan.
const MODEL_CATALOG_TTL_MS = 5 * 60 * 1000;
const MODEL_CATALOG_CACHE_SIZE = 16;
const modelCatalogs = new Map<string, { expires: number; catalog: ModelCatalog }>();

function modelCatalogKey(settings: ApiEndpointSettings) {
  return createHash("sha256").update(JSON.stringify([
    settings.baseUrl, settings.apiKey, settings.verifySsl === true, settings.caCertificate, settings.trustEnv === true, settings.requestHeaders,
  ])).digest("hex");
}

async function cachedModelCatalog(settings: ApiEndpointSettings, signal?: AbortSignal): Promise<ModelCatalog> {
  const cached = modelCatalogs.get(modelCatalogKey(effectiveApiSettings(settings)));
  if (cached && cached.expires > Date.now()) return cached.catalog;
  return listApiModelCatalog(settings, signal);
}

export async function listApiModelCatalog(settings: ApiEndpointSettings, signal?: AbortSignal): Promise<ModelCatalog> {
  settings = effectiveApiSettings(settings);
  try {
    const response = await fetchApi(settings, `${settings.baseUrl}/models`, {
      headers: providerHeaders(settings),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(TIMEOUT_MS)]) : AbortSignal.timeout(TIMEOUT_MS),
      redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new ConnectionError(`Model catalog returned HTTP ${response.status}. Check the base URL, ${apiKeyHint(settings)} and provider support for GET /models. You can still enter a model ID manually.`, 502);
    }
    let body: unknown;
    try { body = JSON.parse(await readLimited(response, 2 * 1024 * 1024)); } catch (error) {
      if (error instanceof SyntaxError) throw new ConnectionError("Model catalog returned invalid JSON.", 502);
      throw error;
    }
    if (!body || typeof body !== "object" || !("data" in body) || !Array.isArray(body.data)) {
      throw new ConnectionError("Model catalog must return an OpenAI-compatible data array.", 502);
    }
    const entries = body.data.map((model: unknown): [string, ReasoningEffort[]] => {
      if (!model || typeof model !== "object" || !("id" in model) ||
        typeof model.id !== "string" || !model.id.trim() || model.id.length > 256 ||
        /[\0\r\n]/.test(model.id)) {
        throw new ConnectionError("Model catalog contains an invalid model ID.", 502);
      }
      if (settings.apiKey && model.id.includes(settings.apiKey)) {
        throw new ConnectionError("Model catalog unexpectedly reflected a credential. Model IDs were not returned.", 502);
      }
      const efforts = "reasoning_options" in model && Array.isArray(model.reasoning_options)
        ? model.reasoning_options.flatMap((option: unknown) => {
          if (!option || typeof option !== "object" || !("type" in option) || option.type !== "effort" ||
            !("values" in option) || !Array.isArray(option.values)) return [];
          return option.values.filter(isReasoningEffort);
        })
        : [];
      return [model.id, [...new Set(efforts)]];
    });
    if (!entries.length) throw new ConnectionError("The provider returned an empty model catalog. You can enter a model ID manually.", 502);
    const catalog: ModelCatalog = {
      models: [...new Set(entries.map(([id]) => id))].sort((a, b) => a.localeCompare(b)),
      reasoningEfforts: Object.fromEntries(entries),
    };
    while (modelCatalogs.size >= MODEL_CATALOG_CACHE_SIZE) modelCatalogs.delete(modelCatalogs.keys().next().value!);
    modelCatalogs.set(modelCatalogKey(settings), { expires: Date.now() + MODEL_CATALOG_TTL_MS, catalog });
    return catalog;
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    if (signal?.aborted) throw new ConnectionError("Model catalog request was cancelled or timed out.", 499);
    if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) {
      throw new ConnectionError("Model catalog request timed out after 15 seconds.", 504);
    }
    const { code, hint } = networkFailure(error);
    throw new ConnectionError(`Could not load the model catalog (${code}). ${hint} You can enter a model ID manually.`, 502);
  }
}

// Only an explicitly saved effort is validated, so providers without GET /models work with the provider default.
async function checkReasoningEffort(settings: ApiSettings, signal?: AbortSignal, reuseCatalog = false): Promise<ApiSettings> {
  if (settings.useModelCatalog === false || !settings.reasoningEffort) return settings;
  const catalog = reuseCatalog ? await cachedModelCatalog(settings, signal) : await listApiModelCatalog(settings, signal);
  const supported = modelReasoningEfforts(catalog, settings.model);
  if (!supported.includes(settings.reasoningEffort)) {
    throw new ConnectionError("The provider catalog does not advertise the selected thinking effort for this model. Refresh models and select a supported effort, or choose Provider default.");
  }
  return settings;
}

const connectionProbeSchema = z.object({
  ok: z.literal(true),
  feedback: z.string().min(1).max(2000),
}).strict();

async function completeApi(
  settings: ApiSettings, messages: ModelChatMessage[], maxTokens: number, timeoutMs: number, signal?: AbortSignal,
): Promise<{ feedback: string; durationMs: number }> {
  settings = effectiveApiSettings(settings);
  const start = Date.now();
  await checkReasoningEffort(settings, signal);
  try {
    const response = await fetchApi(settings, `${settings.baseUrl}/chat/completions`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...providerHeaders(settings) },
      body: JSON.stringify(applyProviderOverrides({
        model: settings.model,
        messages,
        max_tokens: maxTokens, stream: false,
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "researchConnectionProbe",
            strict: true,
            schema: z.toJSONSchema(connectionProbeSchema),
          },
        },
        ...(settings.reasoningEffort ? { reasoning_effort: settings.reasoningEffort } : {}),
      }, settings)),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      redirect: "error", cache: "no-store",
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw apiResponseError(response.status, settings);
    }
    let body: unknown;
    try { body = JSON.parse(await readLimited(response)); } catch (error) {
      if (error instanceof SyntaxError) throw new ConnectionError("API returned invalid JSON, not an OpenAI-compatible reply.", 502);
      throw error;
    }
    const completion = z.object({
      choices: z.array(z.object({
        finish_reason: z.string(),
        message: z.object({ content: z.string().nullable(), refusal: z.string().nullable().optional() }),
      })).min(1),
    }).safeParse(body);
    if (!completion.success) {
      throw new ConnectionError("API returned an incomplete OpenAI-compatible completion. The structured-output test did not pass.", 502);
    }
    const choice = completion.data.choices[0];
    if (choice.finish_reason === "length") {
      throw new ConnectionError(`The connection test reached its ${maxTokens.toLocaleString("en-US")}-token output limit. Lower thinking effort or raise the planning output-token limit, then test again.`, 502);
    }
    if (choice.finish_reason !== "stop" || choice.message.refusal) {
      throw new ConnectionError("API did not finish the structured-output connection test normally. The test did not pass.", 502);
    }
    const reply = choice.message.content;
    if (typeof reply !== "string" || !reply.trim()) {
      throw new ConnectionError("API responded, but returned no non-empty assistant feedback. The test did not pass.", 502);
    }
    let value: unknown;
    const compatibilityMode = (settings.structuredOutput ?? "json_schema") !== "json_schema";
    try { value = JSON.parse(compatibilityMode ? extractJsonText(reply) : reply); } catch {
      throw new ConnectionError(compatibilityMode
        ? "API returned assistant text that is not valid JSON even in the configured structured-output mode. Check the model's JSON ability or use the Raw request console to inspect the reply."
        : "API returned assistant text instead of valid JSON-schema structured output. Choose a model and endpoint that support strict JSON-schema output for research, or switch the structured-output mode under Provider compatibility.", 502);
    }
    const probe = connectionProbeSchema.safeParse(value);
    if (!probe.success || !probe.data.feedback.trim()) {
      throw new ConnectionError("API assistant output did not match the requested strict JSON schema. The research compatibility test did not pass.", 502);
    }
    return { feedback: redact(probe.data.feedback.trim(), apiSecrets(settings)), durationMs: Date.now() - start };
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    if (signal?.aborted) throw new ConnectionError("Model request was cancelled.", 499);
    if (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name)) throw new ConnectionError(`API request timed out after ${timeoutMs / 1000} seconds.`, 504);
    const { code, hint } = networkFailure(error);
    throw new ConnectionError(`Could not reach the API (${code}). ${hint}`, 502);
  }
}

export async function testApi(settings: ApiSettings): Promise<ConnectionTestResult> {
  const result = await completeApi(settings, [
    { role: "user", content: CONNECTION_PROBE_PROMPT },
  ], outputTokenLimit(settings, "planning"), TIMEOUT_MS);
  return { ok: true, message: "Model feedback and strict JSON-schema output verified. Research plans are still validated on every request.", ...result };
}

/**
 * Compatibility for providers that cannot stream, or that cannot enforce json_schema: JSON-expecting calls
 * then run without streaming so replies wrapped in code fences or thinking tags can be unwrapped first.
 */
function providerCompatibilityMiddleware(settings: ProviderOverrides): LanguageModelMiddleware | undefined {
  const mode = settings.structuredOutput ?? "json_schema";
  const simulateStreaming = settings.streaming === false;
  if (!simulateStreaming && mode === "json_schema") return undefined;
  const expectsJson = (params: { responseFormat?: { type: string } }) => params.responseFormat?.type === "json";
  const generate: NonNullable<LanguageModelMiddleware["wrapGenerate"]> = async ({ doGenerate, params }) => {
    const result = await doGenerate();
    if (mode === "json_schema" || !expectsJson(params)) return result;
    return { ...result, content: result.content.map((part) => part.type === "text" ? { ...part, text: extractJsonText(part.text) } : part) };
  };
  return {
    specificationVersion: "v4",
    wrapGenerate: generate,
    wrapStream: async (options) => {
      if (!simulateStreaming && !(mode !== "json_schema" && expectsJson(options.params))) return options.doStream();
      return simulateStreamingMiddleware().wrapStream!({ ...options, doGenerate: () => generate({ ...options, doGenerate: options.doGenerate }) });
    },
  };
}

export type SavedModelRunOptions = {
  model: LanguageModel;
  settings: ApiSettings;
  messages: ModelChatMessage[];
  abortSignal: AbortSignal;
  /** Epoch milliseconds at which the server deadline aborts the turn. */
  deadline: number;
  onError: (error: unknown) => void;
  onToolActivity: (activity: ModelChatToolActivity) => void;
};
export type SavedModelRunner = (options: SavedModelRunOptions) => AsyncIterable<TextStreamPart<ToolSet>>;

export function parseModelTestRequest(value: unknown): ModelTestRequest {
  const parsed = z.object({
    prompt: z.string().max(MAX_CHAT_MESSAGE_CHARS),
    systemPrompt: z.string().max(MAX_CHAT_MESSAGE_CHARS).optional(),
    image: z.string().max(Math.ceil(MAX_TEST_IMAGE_BYTES / 3) * 4 + 64).optional(),
    maxTokens: z.number().int().min(1).max(MAX_OUTPUT_TOKENS),
    stream: z.boolean(),
    mode: z.enum(["chat", "json"]),
    temperature: z.number().min(0).max(2).optional(),
  }).strict().safeParse(value);
  if (!parsed.success) throw new ConnectionError("Invalid model request. Check prompt length, token limit (1-32,768), streaming, output mode and temperature (0-2).");
  const request = parsed.data;
  if (!request.prompt.trim() && !request.image) throw new ConnectionError("Enter a prompt or attach an image.");
  if (request.image) {
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,([A-Za-z0-9+/]+={0,2})$/.exec(request.image);
    if (!match || !TEST_IMAGE_TYPES.some((type) => type === match[1]) || match[2].length % 4 !== 0 ||
      Buffer.byteLength(match[2], "base64") > MAX_TEST_IMAGE_BYTES) {
      throw new ConnectionError("Attach a PNG, JPEG, WebP or GIF image of at most 2 MB, encoded as a base64 data URL.");
    }
  }
  return request;
}

/** A pending runner (for example one awaiting database preflight) is prepared alongside the model settings. */
export async function streamChatWithSavedModel(
  messages: ModelChatMessage[], signal?: AbortSignal, pendingRunner?: SavedModelRunner | Promise<SavedModelRunner>,
  tester?: { settings: ApiSettings; request: ModelTestRequest },
): Promise<Response> {
  const started = Date.now();
  const timeoutMs = pendingRunner ? HKEX_SERVER_TIMEOUT_MS : 60000;
  const deadline = started + timeoutMs;
  const timeout = AbortSignal.timeout(timeoutMs);
  const upstream = new AbortController();
  const abortSignal = AbortSignal.any([...(signal ? [signal] : []), timeout, upstream.signal]);
  const [settings, runner] = await Promise.all([
    (tester ? Promise.resolve(tester.settings) : loadSavedApi())
      .then((api) => checkReasoningEffort(effectiveApiSettings(api), abortSignal, Boolean(pendingRunner))),
    pendingRunner,
  ]);
  let transportError: ConnectionError | undefined;
  let retryUsed = false;
  // Larger token limits need room for SSE framing (roughly 100-400 bytes per streamed token).
  const streamBytes = runner
    ? Math.max(1024 * 1024, Math.max(...OUTPUT_TOKEN_STEPS.map((step) => outputTokenLimit(settings, step))) * 512)
    : 1024 * 1024;
  const provider = createOpenAICompatible({
    name: "saved-model",
    baseURL: settings.baseUrl,
    headers: providerHeaders(settings),
    supportsStructuredOutputs: Boolean(runner) || tester?.request.mode === "json",
    transformRequestBody: (body: Record<string, unknown>) =>
      applyProviderOverrides(tester ? { ...body, ...modelTestBody(settings.model, tester.request) } : body, settings),
    fetch: async (input, init) => {
      let response = await fetchApi(settings, input, { ...init, redirect: "error", cache: "no-store" });
      if (runner && response.status === 503 && !retryUsed && !abortSignal.aborted) {
        retryUsed = true;
        await response.body?.cancel();
        console.warn("HKEX model request returned HTTP 503; using the turn's single delayed retry.");
        await delay(1000, undefined, { signal: abortSignal });
        response = await fetchApi(settings, input, { ...init, redirect: "error", cache: "no-store" });
      }
      if (!response.ok) {
        await response.body?.cancel();
        transportError = apiResponseError(response.status, settings);
        if (retryUsed) {
          transportError = new ConnectionError(
            transportError.message.replace(/No automatic retry[^.]*\./, "This research turn already used its single automatic 503 retry; no further retry or model switch was performed."),
            transportError.status,
          );
        }
        throw transportError;
      }
      if (!response.body) throw new ConnectionError("API returned an empty response.", 502);
      let size = 0;
      return new Response(response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          size += chunk.byteLength;
          if (size > streamBytes) {
            transportError = new ConnectionError(`API stream exceeded the ${Math.round(streamBytes / 1024)} KB limit.`, 502);
            throw transportError;
          }
          controller.enqueue(chunk);
        },
      })), { status: response.status, headers: response.headers });
    },
  });
  function streamError(error: unknown) {
    if (transportError) return transportError.message;
    if (signal?.aborted) return "Model request was cancelled.";
    if (timeout.aborted || (error instanceof Error && ["TimeoutError", "AbortError"].includes(error.name))) {
      return `API request timed out after ${timeoutMs / 1000} seconds.`;
    }
    if (error instanceof ConnectionError) return error.message;
    if (APICallError.isInstance(error)) {
      return "AI SDK could not read a valid OpenAI-compatible model response. Check the saved endpoint and model.";
    }
    return "AI SDK model stream ended or failed before completion. Check the saved endpoint, TLS, network access and provider compatibility, then retry.";
  }
  const stream = createUIMessageStream<UIMessage<ModelChatMetadata, { tool: ModelChatToolActivity }>>({
    onError: streamError,
    execute: async ({ writer }) => {
      writer.write({ type: "start", messageId: randomUUID() });
      let finished = false;
      const output = (kind: "text" | "reasoning", id: string) => {
        let buffered = "";
        let text = "";
        let started = false;
        let clipped = false;
        const flush = (final = false) => {
          buffered = redact(buffered, apiSecrets(settings));
          let keep = 0;
          // Retain a possible credential prefix so split stream chunks cannot leak it.
          if (!final && settings.apiKey) {
            for (let length = Math.min(buffered.length, settings.apiKey.length - 1); length > 0; length--) {
              if (buffered.endsWith(settings.apiKey.slice(0, length))) { keep = length; break; }
            }
          }
          let delta = buffered.slice(0, buffered.length - keep);
          buffered = buffered.slice(buffered.length - keep);
          if (clipped) return;
          // Research thinking is display-only, so long thinking is clipped rather than failing the turn.
          if (runner && kind === "reasoning" && text.length + delta.length > MAX_CHAT_MESSAGE_CHARS) {
            delta = delta.slice(0, MAX_CHAT_MESSAGE_CHARS - text.length) + "\n\n[Thinking shortened for display.]";
            clipped = true;
          }
          text += delta;
          if (!clipped && text.length > MAX_CHAT_MESSAGE_CHARS) throw new ConnectionError(`Model ${kind === "text" ? "reply" : "thinking"} exceeded the 16,000 character chat limit. Try a shorter response.`, 502);
          if (!delta) return;
          if (!started) { writer.write({ type: kind === "text" ? "text-start" : "reasoning-start", id }); started = true; }
          writer.write({ type: kind === "text" ? "text-delta" : "reasoning-delta", id, delta });
        };
        return {
          push(delta: string) { buffered += delta; flush(); },
          end() {
            flush(true);
            if (started) writer.write({ type: kind === "text" ? "text-end" : "reasoning-end", id });
          },
          get text() { return text; },
        };
      };
      const reply = output("text", "reply");
      const reasoning = output("reasoning", "thinking");
      try {
        const onError = (error: unknown) => { console.error("Saved-model stream:", streamError(error)); };
        const baseModel = provider.chatModel(settings.model);
        const compatibility = providerCompatibilityMiddleware(settings);
        const model = compatibility ? wrapLanguageModel({ model: baseModel, middleware: compatibility }) : baseModel;
        const modelMessages: ModelMessage[] = tester ? [{
          role: "user",
          content: [
            { type: "text", text: tester.request.prompt },
            ...(tester.request.image ? [{
              type: "file" as const, data: tester.request.image,
              mediaType: tester.request.image.slice(5, tester.request.image.indexOf(";")),
            }] : []),
          ],
        }] : messages;
        const generationOptions = {
          model, messages: modelMessages, maxOutputTokens: tester?.request.maxTokens ?? 1024, maxRetries: 0, abortSignal,
          ...(tester?.request.systemPrompt ? { instructions: tester.request.systemPrompt } : {}),
          ...(tester?.request.temperature === undefined ? {} : { temperature: tester.request.temperature }),
          ...(settings.reasoningEffort ? { providerOptions: { savedModel: { reasoningEffort: settings.reasoningEffort } } } : {}),
        };
        async function* nonStreamingResult() {
          const result = await generateText(generationOptions);
          if (result.reasoningText) yield { type: "reasoning-delta" as const, text: result.reasoningText };
          yield { type: "text-delta" as const, text: result.text };
          yield { type: "finish" as const, finishReason: result.finishReason };
        }
        const modelStream = runner ? runner({
          model, settings, messages, abortSignal, deadline, onError,
          onToolActivity: (activity) => writer.write({ type: "data-tool", id: activity.id, data: activity }),
        }) : tester?.request.stream === false ? nonStreamingResult() : streamText({
          ...generationOptions,
          onError: ({ error }) => onError(error),
        }).stream;
        for await (const part of modelStream) {
          if (part.type === "error") throw part.error;
          if (part.type === "abort") throw new ConnectionError(timeout.aborted ? `API request timed out after ${timeoutMs / 1000} seconds.` : "Model request was cancelled.", 499);
          if (runner && part.type === "finish" && part.finishReason === "length") {
            throw new ConnectionError("Research generation reached its output-token limit, which may include thinking tokens. Try a narrower question, or raise the output-token limits in Configuration. No automatic retry was performed.", 502);
          }
          if (tester && part.type === "finish" && part.finishReason === "length") {
            throw new ConnectionError("The model request reached its output-token limit. Increase max_tokens and retry.", 502);
          }
          if (tester && part.type === "finish" && part.finishReason !== "stop") {
            throw new ConnectionError("The model request did not finish normally. Any displayed output is incomplete.", 502);
          }
          if (part.type === "text-delta") reply.push(part.text);
          if (part.type === "reasoning-delta") reasoning.push(part.text);
          if (part.type === "finish") finished = !["other", "error", "interrupted"].includes(part.finishReason);
        }
        if (abortSignal.aborted || !finished) throw new ConnectionError("Model stream ended before the reply completed. Your message can be retried.", 502);
        reasoning.end();
        reply.end();
        if (!reply.text.trim()) throw new ConnectionError("API responded, but returned no non-empty assistant feedback.", 502);
        if (tester?.request.mode === "json") {
          let value: unknown;
          try { value = JSON.parse(reply.text); } catch {
            throw new ConnectionError("The model did not return valid JSON-schema output.", 502);
          }
          const result = connectionProbeSchema.safeParse(value);
          if (!result.success || !result.data.feedback.trim()) {
            throw new ConnectionError("The model response did not match the requested strict JSON schema.", 502);
          }
        }
        writer.write({
          type: "finish",
          messageMetadata: { model: settings.model, baseUrl: runner ? "" : settings.baseUrl, durationMs: Date.now() - started, completed: true },
        });
      } finally { upstream.abort(); }
    },
  });
  const reader = stream.getReader();
  const cancellable = new ReadableStream({
    async pull(controller) {
      const { done, value } = await reader.read();
      if (done) controller.close();
      else controller.enqueue(value);
    },
    async cancel(reason) {
      upstream.abort();
      await reader.cancel(reason);
    },
  });
  return createUIMessageStreamResponse({ stream: cancellable, headers: { "Cache-Control": "no-store", "X-Accel-Buffering": "no" } });
}
export function createPostgresClient(settings: DatabaseSettings, applicationName: string, queryTimeoutMs = TIMEOUT_MS) {
  return new Client({
    host: settings.host, port: settings.port, database: settings.database, user: settings.username, password: settings.password,
    ssl: settings.ssl ? { rejectUnauthorized: true, ...(settings.caCertificate ? { ca: settings.caCertificate } : {}) } : false,
    connectionTimeoutMillis: TIMEOUT_MS, query_timeout: queryTimeoutMs, statement_timeout: queryTimeoutMs,
    application_name: applicationName,
  });
}

export async function testDatabase(settings: DatabaseSettings): Promise<ConnectionTestResult> {
  const start = Date.now();
  const client = createPostgresClient(settings, "insightful-connection-test");
  let connectionError: Error | undefined;
  client.on("error", (error: Error) => { connectionError = error; });
  try {
    await client.connect();
    const result = await client.query<{ database: string; user: string; feedback: number }>(
      "SELECT current_database() AS database, current_user AS \"user\", 1::int AS feedback",
    );
    if (connectionError) throw connectionError;
    const row = result.rows[0];
    if (!row || row.feedback !== 1) throw new ConnectionError("Database returned no expected query feedback.", 502);
    return {
      ok: true, message: "PostgreSQL query feedback received.",
      feedback: redact(`Connected to ${row.database} as ${row.user}. SELECT returned ${row.feedback}.`, [settings.password]),
      durationMs: Date.now() - start,
    };
  } catch (error) {
    if (error instanceof ConnectionError) throw error;
    const { code, hint } = databaseFailure(error);
    throw new ConnectionError(`${hint ?? "PostgreSQL test failed. Check credentials, TLS settings, database permissions and network access."} (${code})`, 502);
  } finally { await client.end(); }
}

export function configurationError(error: unknown) {
  if (error instanceof ConnectionError) return Response.json({ error: error.message }, { status: error.status, headers: { "Cache-Control": "no-store" } });
  console.error("Connection configuration operation failed", JSON.stringify({
    name: error instanceof Error ? error.name : "UnknownError",
    code: error && typeof error === "object" && "code" in error && typeof error.code === "string" && /^[A-Z0-9_]{1,40}$/.test(error.code) ? error.code : undefined,
  }));
  return Response.json({ error: "Could not read or write connection settings. Check the server bootstrap file, its permissions and PostgreSQL configuration storage." }, { status: 500 });
}

export async function readConfigurationBody(request: Request): Promise<Record<string, unknown>> {
  let body: unknown;
  try { body = await request.json(); } catch { throw new ConnectionError("Request body must be valid JSON."); }
  return object(body);
}
