import { parseAgentSelect, NODE_TYPES, reject, type AgentSqlPolicy } from "./agent-sql";
import { quoteDremioPath } from "./dremio";

export const DREMIO_SQL_ROW_LIMIT = 100;
const MAX_EXPLICIT_LIMIT = 10000;

// Table functions can read files or call external services in Dremio, so only plain tables may appear in FROM.
const DREMIO_NODE_TYPES = new Set([...NODE_TYPES].filter((name) => name !== "RangeFunction" && name !== "NamedArgExpr"));

/** Deliberately excludes AI_*, LIST_FILES, encryption, user and session functions. */
const DREMIO_FUNCTIONS = new Set([
  // aggregates
  "count", "sum", "avg", "min", "max", "median", "stddev", "stddev_samp", "stddev_pop", "var_samp", "var_pop", "corr", "covar_pop", "covar_samp",
  "approx_count_distinct", "ndv", "approx_percentile", "percentile_cont", "percentile_disc", "listagg", "array_agg", "bool_and", "bool_or",
  // window
  "row_number", "rank", "dense_rank", "percent_rank", "cume_dist", "ntile", "lag", "lead", "first_value", "last_value",
  // math
  "round", "truncate", "abs", "ceil", "ceiling", "floor", "sign", "sqrt", "cbrt", "power", "pow", "exp", "ln", "log", "log10", "mod", "pmod",
  // date/time
  "date_trunc", "date_part", "extract", "to_char", "to_date", "to_time", "to_timestamp", "date_add", "date_sub", "date_diff", "datediff",
  "timestampadd", "timestampdiff", "year", "quarter", "month", "week", "weekofyear", "day", "dayofmonth", "dayofweek", "dayofyear",
  "hour", "minute", "second", "last_day", "next_day", "months_between", "unix_timestamp", "now",
  // text
  "lower", "upper", "initcap", "left", "right", "length", "char_length", "character_length", "substring", "substr", "btrim", "ltrim", "rtrim", "trim",
  "concat", "concat_ws", "replace", "split_part", "position", "locate", "instr", "strpos", "starts_with", "ends_with", "lpad", "rpad", "reverse",
  "regexp_replace", "regexp_extract", "regexp_like", "ilike", "like_escape", "to_number", "nvl",
  // arrays
  "array_size", "array_contains", "array_to_string", "cardinality",
]);

const DREMIO_TYPES = new Set([
  "varchar", "bpchar", "numeric", "int4", "int8", "float4", "float8", "double", "date", "time", "timestamp", "interval", "bool",
]);

// "~~" and "!~~" are LIKE and NOT LIKE in the parser's output.
const DREMIO_OPERATORS = new Set(["=", "<>", "<", ">", "<=", ">=", "+", "-", "*", "/", "%", "||", "~~", "!~~", "BETWEEN", "NOT BETWEEN"]);

/**
 * PostgreSQL's parser checks the query but Dremio runs it, so syntax the two could read differently is refused:
 * comments, backslashes, dollar quoting, prefixed strings, backticks and :: casts.
 */
function rejectAmbiguousText(sql: string) {
  let outside = "";
  for (let index = 0; index < sql.length; index++) {
    const quote = sql[index];
    if (quote !== "'" && quote !== "\"") { outside += quote; continue; }
    if (quote === "'" && /[A-Za-z0-9_&]/.test(sql[index - 1] ?? "")) reject("prefixed string literals such as E'...' are not allowed. Use plain '...' strings with a space before them.");
    if (quote === "\"" && sql[index - 1] === "&") reject("Unicode-escaped identifiers are not allowed.");
    let end = index + 1;
    while (end < sql.length && !(sql[end] === quote && sql[end + 1] !== quote)) end += sql[end] === quote ? 2 : 1;
    if (sql.slice(index, end).includes("\\")) reject("backslashes are not allowed in strings or names. Use character classes such as [0-9] in patterns.");
    outside += " ";
    index = end;
  }
  if (outside.includes("--") || outside.includes("/*") || outside.includes("//")) reject("comments are not allowed.");
  if (outside.includes("::")) reject("use CAST(value AS type) instead of ::.");
  const symbol = /[\\$`;#@?{}]/.exec(outside);
  if (symbol) reject(`the character ${symbol[0]} is not allowed.`);
}

/** The table's name in agent SQL. The suffix keeps single words such as "date" or "orders" clear of reserved words. */
export function dremioAliases(paths: string[][]): string[] {
  const used = new Set<string>();
  return paths.map((path) => {
    const slug = path.at(-1)!.toLowerCase().replace(/\.(csv|json|parquet|xlsx?)$/, "").normalize("NFKD").replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 48);
    const base = `${/^[a-z]/.test(slug) ? slug : slug ? `t_${slug}` : "data"}_tbl`;
    let alias = base;
    for (let count = 2; used.has(alias); count++) alias = `${base}${count}`;
    used.add(alias);
    return alias;
  });
}

export type DremioSqlScope = {
  /** Agent-facing name to exact Dremio path. */
  tables: ReadonlyMap<string, string[]>;
  /** Pairs of agent-facing names the user confirmed can be joined. */
  links: readonly (readonly [string, string])[];
};
export type ValidatedDremioSql = { sql: string; executable: string; aliases: string[] };

function requireLinked(aliases: string[], links: DremioSqlScope["links"]) {
  const reached = new Set(aliases.slice(0, 1));
  for (let grown = true; grown;) {
    grown = false;
    for (const [a, b] of links) {
      if (!aliases.includes(a) || !aliases.includes(b) || reached.has(a) === reached.has(b)) continue;
      reached.add(a); reached.add(b);
      grown = true;
    }
  }
  const missing = aliases.filter((alias) => !reached.has(alias));
  if (missing.length) reject(`the user has not linked ${missing.join(", ")} to ${[...reached].join(", ")}. Query unlinked tables separately.`);
}

function explicitLimit(statement: Record<string, unknown>): boolean {
  const limit = statement.limitCount as { A_Const?: { isnull?: boolean; ival?: { ival?: number } } } | undefined;
  if (!limit) {
    if (statement.limitOffset) reject("OFFSET needs a LIMIT.");
    return false;
  }
  const value = limit.A_Const?.ival;
  if (!value || (value.ival ?? 0) > MAX_EXPLICIT_LIMIT) reject(`LIMIT must be a whole number of at most ${DREMIO_SQL_ROW_LIMIT}.`);
  return true;
}

/** Validates agent SQL against the selected tables and replaces their short names with exact, quoted Dremio paths. */
export async function validateDremioSql(input: unknown, scope: DremioSqlScope, maxRows = DREMIO_SQL_ROW_LIMIT): Promise<ValidatedDremioSql> {
  const policy: AgentSqlPolicy = {
    relations: new Set(scope.tables.keys()), nodeTypes: DREMIO_NODE_TYPES, functions: DREMIO_FUNCTIONS, types: DREMIO_TYPES, operators: DREMIO_OPERATORS,
  };
  if (typeof input === "string") rejectAmbiguousText(input.trim().replace(/;\s*$/, ""));
  const { sql, statement, relations } = await parseAgentSelect(input, policy);
  if (!/^[\s(]*(select|with)\b/i.test(sql)) reject("start with SELECT or WITH.");
  const aliases = [...new Set(relations.map((item) => item.name))].sort();
  requireLinked(aliases, scope.links);
  // Parser locations are byte offsets, so splice UTF-8 bytes rather than JS string indices.
  let output = Buffer.from(sql, "utf8");
  for (const use of [...relations].sort((a, b) => b.location - a.location)) {
    if (!use.inherit) reject("ONLY is not supported.");
    const rest = use.location >= 0 ? output.subarray(use.location).toString("utf8") : "";
    const match = new RegExp(`^(?:${use.name}|"${use.name}")(?![A-Za-z0-9_$"])`, "i").exec(rest);
    if (!match) reject(`could not resolve ${use.name}; write it exactly as listed.`);
    const replacement = `${quoteDremioPath(scope.tables.get(use.name)!)}${use.aliased ? "" : ` AS ${use.name}`}`;
    output = Buffer.concat([output.subarray(0, use.location), Buffer.from(replacement, "utf8"), output.subarray(use.location + Buffer.byteLength(match[0]))]);
  }
  // Dremio may drop ORDER BY inside a subquery, so the row limit is added to the query itself instead of wrapping it.
  const executable = output.toString("utf8") + (explicitLimit(statement) ? "" : `\nLIMIT ${maxRows + 1}`);
  return { sql, executable, aliases };
}
