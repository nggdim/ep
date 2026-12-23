/** Every variable this app reads from its deployment. */
export const ENVIRONMENT_GROUPS = {
  LLM: ["LLM_BASE_URL", "LLM_MODEL", "LLM_API_KEY", "LLM_REASONING_EFFORT", "LLM_PLANNING_OUTPUT_TOKENS", "LLM_CHART_OUTPUT_TOKENS",
    "LLM_EXPLANATION_OUTPUT_TOKENS", "LLM_VERIFY_SSL", "LLM_CA_CERTIFICATE", "LLM_TRUST_ENV", "LLM_USE_MODEL_CATALOG", "LLM_STRUCTURED_OUTPUT",
    "LLM_STREAMING", "LLM_MAX_TOKENS_PARAM", "LLM_DROP_PARAMS", "LLM_EXTRA_BODY", "LLM_REQUEST_HEADERS"],
  DB: ["DB_HOST", "DB_PORT", "DB_DATABASE", "DB_USERNAME", "DB_PASSWORD", "DB_SSL", "DB_CA_CERTIFICATE"],
  DREMIO: ["DREMIO_BASE_URL", "DREMIO_VERIFY_SSL", "DREMIO_CA_CERTIFICATE", "DREMIO_TRUST_ENV", "DREMIO_TABLES"],
} as const;
const OTHER = ["CONFIG_ADMIN_TOKEN", "AI_GATEWAY_API_KEY", "CONNECTION_CONFIG_PATH"];

const quoted = (value: string) => /^\s*(?:"[\s\S]*"|'[\s\S]*')\s*$/.test(value);

/**
 * Next.js removes quotes when it loads .env files, but `docker run --env-file` and some platforms pass them through
 * literally, which turns a blank "" into a value and a correct token into a wrong one. This gives both the same meaning.
 * Returns the names that were changed.
 */
export function normalizeEnvironment(environment: Record<string, string | undefined> = process.env): string[] {
  const changed: string[] = [];
  for (const key of [...OTHER, ...Object.values(ENVIRONMENT_GROUPS).flat()]) {
    const original = environment[key];
    if (original === undefined) continue;
    let value = original;
    // A password may really begin and end with quotes, so only an empty pair is removed; the deployment check reports the rest.
    if (quoted(value) && (key !== "DB_PASSWORD" || value.trim().length === 2)) value = value.trim().slice(1, -1);
    // Single-line formats carry a PEM certificate with escaped line breaks.
    if (key.endsWith("_CA_CERTIFICATE")) value = value.replace(/\\n/g, "\n");
    if (value === original) continue;
    environment[key] = value;
    changed.push(key);
  }
  return changed;
}

export function quotedEnvironment(environment: Record<string, string | undefined> = process.env): string[] {
  return [...OTHER, ...Object.values(ENVIRONMENT_GROUPS).flat()].filter((key) => quoted(environment[key] ?? ""));
}
