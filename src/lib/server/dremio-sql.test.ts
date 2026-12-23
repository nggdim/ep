import { describe, expect, it } from "vitest";
import { dremioAliases, validateDremioSql, type DremioSqlScope } from "./dremio-sql";

const orders = ["Sales", "Europe & Asia", "2026", "orders \"v2\""];
const scope: DremioSqlScope = {
  tables: new Map([["orders_tbl", orders], ["customers_tbl", ["Sales", "customers"]], ["ledger_tbl", ["Finance", "ledger"]]]),
  links: [["orders_tbl", "customers_tbl"]],
};
const path = '"Sales"."Europe & Asia"."2026"."orders ""v2"""';
const run = async (sql: string, rows?: number) => (await validateDremioSql(sql, scope, rows)).executable;

describe("Dremio agent SQL", () => {
  it("replaces short names with exact quoted paths of any depth and adds a row limit", async () => {
    expect(await run("SELECT region, SUM(amount) AS total FROM orders_tbl GROUP BY region ORDER BY total DESC", 20))
      .toBe(`SELECT region, SUM(amount) AS total FROM ${path} AS orders_tbl GROUP BY region ORDER BY total DESC\nLIMIT 21`);
    expect(await run("SELECT 'é orders_tbl' AS label, o.\"Größe\" FROM orders_tbl o LIMIT 5;")).toBe(`SELECT 'é orders_tbl' AS label, o."Größe" FROM ${path} o LIMIT 5`);
    expect(await run("SELECT orders_tbl.id FROM \"orders_tbl\" WHERE id IN (SELECT id FROM orders_tbl) LIMIT 3"))
      .toBe(`SELECT orders_tbl.id FROM ${path} AS orders_tbl WHERE id IN (SELECT id FROM ${path} AS orders_tbl) LIMIT 3`);
  });

  it("accepts common analytical Dremio SQL", async () => {
    for (const sql of [
      "SELECT DATE_TRUNC('month', d) AS m, ROUND(AVG(x), 2) AS a FROM orders_tbl WHERE d BETWEEN DATE '2026-01-01' AND CURRENT_DATE GROUP BY 1 LIMIT 10",
      "SELECT EXTRACT(YEAR FROM d) AS y, COUNT(DISTINCT id) AS n FROM orders_tbl WHERE LOWER(name) LIKE '%a%' AND name NOT LIKE 'b%' GROUP BY 1",
      "WITH t AS (SELECT region, SUM(x) AS s FROM orders_tbl GROUP BY region) SELECT region, s / NULLIF(SUM(s) OVER (), 0) AS share FROM t ORDER BY s DESC",
      "SELECT c.name, CAST(SUM(o.x) AS DECIMAL(18, 2)) AS total FROM orders_tbl o JOIN customers_tbl c ON o.cid = c.id GROUP BY c.name",
      "SELECT CASE WHEN x > 1 THEN 'hi' ELSE 'it''s low' END AS band, TIMESTAMPDIFF(DAY, a, b) AS days FROM orders_tbl",
    ]) await expect(run(sql)).resolves.toContain('"Sales"');
  });

  it.each([
    ["unselected and system tables", 'SELECT * FROM "Finance"."payroll"'],
    ["the real path of a selected table", 'SELECT * FROM "Finance"."ledger"'],
    ["system tables", "SELECT * FROM sys.jobs"],
    ["writes", "DELETE FROM orders_tbl"],
    ["CTAS", "CREATE TABLE x AS SELECT * FROM orders_tbl"],
    ["writes inside WITH", "WITH x AS (DELETE FROM orders_tbl RETURNING *) SELECT * FROM x"],
    ["SELECT INTO", "SELECT * INTO copy FROM orders_tbl"],
    ["SELECT INTO inside a UNION branch", "SELECT * INTO copy FROM orders_tbl UNION ALL SELECT * FROM orders_tbl"],
    ["row locks inside a UNION branch", "(SELECT * FROM orders_tbl FOR UPDATE) UNION ALL SELECT * FROM orders_tbl"],
    ["an unselected table inside a UNION branch", "SELECT id FROM orders_tbl UNION ALL SELECT id FROM payroll"],
    ["several statements", "SELECT 1 FROM orders_tbl; DROP TABLE orders_tbl"],
    ["AI functions", "SELECT AI_GENERATE('m', name) FROM orders_tbl"],
    ["file table functions", "SELECT * FROM orders_tbl, LIST_FILES('@x')"],
    ["user functions", "SELECT QUERY_USER() FROM orders_tbl"],
    ["line comments", "SELECT id FROM orders_tbl -- hidden"],
    ["block comments", "SELECT id /* x */ FROM orders_tbl"],
    ["dollar quoting", "SELECT $$ FROM \"Finance\".\"ledger\" $$ FROM orders_tbl"],
    ["escape strings", "SELECT E'\\' FROM x' FROM orders_tbl"],
    ["backslashes in strings", "SELECT 'a\\' FROM orders_tbl"],
    ["backticks", "SELECT `id` FROM orders_tbl"],
    ["double-colon casts", "SELECT id::int FROM orders_tbl"],
    ["PostgreSQL-only operators", "SELECT data->>'x' FROM orders_tbl"],
    ["PostgreSQL-only types", "SELECT CAST(id AS text) FROM orders_tbl"],
    ["no table", "SELECT 1"],
    ["a non-constant limit", "SELECT id FROM orders_tbl LIMIT (SELECT 5)"],
    ["a very large limit", "SELECT id FROM orders_tbl LIMIT 5000000"],
    ["OFFSET without LIMIT", "SELECT id FROM orders_tbl OFFSET 5"],
    ["a CTE body reading an unselected table", "WITH payroll AS (SELECT * FROM payroll) SELECT * FROM payroll, orders_tbl"],
  ])("rejects %s", async (_name, sql) => {
    await expect(run(sql)).rejects.toThrow(/^SQL rejected: /);
  });

  it("lets a CTE shadow a table name without exposing the table", async () => {
    expect(await run("WITH ledger_tbl AS (SELECT id FROM orders_tbl) SELECT * FROM ledger_tbl")).toBe(`WITH ledger_tbl AS (SELECT id FROM ${path} AS orders_tbl) SELECT * FROM ledger_tbl\nLIMIT 101`);
  });

  it("keeps WITH names local to their UNION branch", async () => {
    await expect(run("(WITH x AS (SELECT id FROM orders_tbl) SELECT id FROM x) UNION ALL SELECT id FROM orders_tbl")).resolves.toContain("UNION ALL");
    await expect(run("(WITH x AS (SELECT id FROM orders_tbl) SELECT id FROM x) UNION ALL SELECT id FROM x")).rejects.toThrow(/x is not in the catalog/);
  });

  it("combines tables only through links the user confirmed", async () => {
    await expect(run("SELECT * FROM orders_tbl o JOIN ledger_tbl l ON o.id = l.id")).rejects.toThrow(/not linked/);
    await expect(run("SELECT id FROM orders_tbl UNION ALL SELECT id FROM ledger_tbl")).rejects.toThrow(/not linked/);
    await expect(run("SELECT l.id FROM ledger_tbl l")).resolves.toContain('"Finance"."ledger" l');
  });

  it("creates safe, unique short names", () => {
    expect(dremioAliases([["A", "orders"], ["B", "Orders"], ["C", "2026 sales.csv"], ["D", "日本"], ["E", "date"]]))
      .toEqual(["orders_tbl", "orders_tbl2", "t_2026_sales_tbl", "data_tbl", "date_tbl"]);
  });
});
