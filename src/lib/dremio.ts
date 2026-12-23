/** Shared Dremio types and pure helpers, used by the server and the browser. */

export const MAX_DREMIO_TABLES = 5;
export const MAX_DREMIO_LINKS = 10;
export const MAX_DREMIO_PATH_PARTS = 16;
export const DREMIO_PREVIEW_ROWS = 50;
export const DREMIO_SESSION_HOURS = 6;

export type DremioColumn = { name: string; type: string };
export type DremioCatalogItem = { id: string; path: string[]; name: string; kind: "folder" | "table" | "file"; view?: boolean };
export type DremioCatalogPage = { items: DremioCatalogItem[]; nextPageToken?: string };
/** Search results carry Dremio's dotted schema, which is ambiguous when a folder name contains a dot. */
export type DremioSearchResult = { schema: string; name: string; view: boolean };
export type DremioTableInfo = {
  path: string[]; columns: (DremioColumn & { description?: string; unit?: string })[]; view: boolean; title?: string; description?: string; questions?: string[];
};
export type DremioPreview = { columns: string[]; rows: Record<string, string | null>[]; truncated: boolean };
export type DremioSuggestedTable = { path: string[]; title: string; description: string };
export type DremioSessionStatus = {
  configured: boolean; connected: boolean; expiresAt?: number;
  /** Changes when a different token connects, so one person's conversation is not shown to the next. */
  account?: string;
  suggested?: DremioSuggestedTable[];
};
/** One side of a link: the table's path key and a column name. */
export type DremioColumnRef = { table: string; column: string };
export type DremioLink = { left: DremioColumnRef; right: DremioColumnRef };
export type DremioSelection = { tables: string[][]; links: DremioLink[] };

export function isDremioPath(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= MAX_DREMIO_PATH_PARTS && value.every((part) =>
    typeof part === "string" && part.length > 0 && part.length <= 255 && part !== "." && part !== ".." && !/[\u0000-\u001f\u007f]/.test(part));
}

export function dremioPathKey(path: string[]): string {
  return JSON.stringify(path);
}

/** Dotted display form; parts that are not plain identifiers are quoted. */
export function formatDremioPath(path: string[]): string {
  return path.map((part) => /^[A-Za-z_@][A-Za-z0-9_]*$/.test(part) ? part : `"${part.replace(/"/g, "\"\"")}"`).join(".");
}

/** Parses the dotted form an administrator types, e.g. Sales.Europe."orders.v2". Returns null when it is malformed. */
export function parseDremioPath(input: string): string[] | null {
  const parts: string[] = [];
  let rest = input.trim();
  while (rest) {
    const match = /^(?:"((?:[^"]|"")+)"|([^".]+))(?:\.(?=.)|$)/.exec(rest);
    if (!match) return null;
    parts.push(match[1] !== undefined ? match[1].replace(/""/g, "\"") : match[2].trim());
    rest = rest.slice(match[0].length);
  }
  return isDremioPath(parts) ? parts : null;
}

export type DremioTypeFamily = "number" | "date" | "text" | "other";
export function dremioTypeFamily(type: string): DremioTypeFamily {
  if (/^(INTEGER|INT|BIGINT|FLOAT|DOUBLE|DECIMAL)/i.test(type)) return "number";
  if (/^(DATE|TIMESTAMP)/i.test(type)) return "date";
  if (/^(VARCHAR|CHARACTER)/i.test(type)) return "text";
  return "other";
}

const KEY_NAME = /(^|_)(id|code|key|isin|sku|number|no)$|[a-z](Id|Code|Key)$/;

function singular(name: string) {
  return name.toLowerCase().replace(/\.[a-z0-9]+$/, "").replace(/ies$/, "y").replace(/s$/, "");
}

type NamedTable = { path: string[]; columns: DremioColumn[] };

/** Likely key columns shared by each pair of tables. These are only suggestions: the user confirms them before use. */
export function suggestDremioLinks(tables: NamedTable[]): DremioLink[] {
  const links: DremioLink[] = [];
  for (let first = 0; first < tables.length; first++) {
    for (let second = first + 1; second < tables.length; second++) {
      const [a, b] = [tables[first], tables[second]];
      const compatible = (x: DremioColumn, y: DremioColumn) => dremioTypeFamily(x.type) === dremioTypeFamily(y.type) && dremioTypeFamily(x.type) !== "other";
      const refersTo = (x: DremioColumn, y: DremioColumn, target: NamedTable) =>
        y.name.toLowerCase() === "id" && x.name.toLowerCase().replace(/_/g, "") === `${singular(target.path.at(-1)!).replace(/_/g, "")}id`;
      let match: [DremioColumn, DremioColumn] | undefined;
      for (const x of a.columns) for (const y of b.columns) {
        if (!compatible(x, y)) continue;
        if (refersTo(x, y, b) || refersTo(y, x, a)) match = [x, y];
        // A shared bare "id" usually identifies different things in each table.
        else if (!match && x.name.toLowerCase() === y.name.toLowerCase() && x.name.toLowerCase() !== "id" && KEY_NAME.test(x.name)) match = [x, y];
      }
      if (match) links.push({ left: { table: dremioPathKey(a.path), column: match[0].name }, right: { table: dremioPathKey(b.path), column: match[1].name } });
    }
  }
  return links;
}

/** Order-independent identity for the pair of tables a link joins. */
export function dremioLinkPair(link: DremioLink): string {
  return [link.left.table, link.right.table].sort().join("\n");
}

function readable(name: string) {
  return name.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/_/g, " ").toLowerCase();
}

/** Starter questions from configured examples, then from column types. No model call is involved. */
export function dremioStarterQuestions(tables: (NamedTable & { title?: string; questions?: string[] })[], limit = 4): string[] {
  const questions = tables.flatMap((table) => table.questions ?? []);
  for (const table of tables) {
    const measures = table.columns.filter((column) => dremioTypeFamily(column.type) === "number" && !KEY_NAME.test(column.name) && !/year|month|day/i.test(column.name));
    const measure = measures.find((column) => /amount|value|revenue|sales|total|price|cost|balance/i.test(column.name)) ?? measures[0];
    const date = table.columns.find((column) => dremioTypeFamily(column.type) === "date");
    const category = table.columns.find((column) => dremioTypeFamily(column.type) === "text" && !KEY_NAME.test(column.name) && !/name$/i.test(column.name));
    const name = table.title ?? readable(table.path.at(-1)!.replace(/\.[a-z0-9]+$/i, ""));
    if (measure && date) questions.push(`How has ${readable(measure.name)} in ${name} changed by month?`);
    if (measure && category) questions.push(`Which ${readable(category.name)} has the highest ${readable(measure.name)} in ${name}?`);
    if (category) questions.push(`How many records does ${name} have for each ${readable(category.name)}?`);
  }
  return [...new Set(questions)].slice(0, limit);
}
