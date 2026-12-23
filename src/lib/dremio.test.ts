import { describe, expect, it } from "vitest";
import { dremioPathKey, dremioStarterQuestions, formatDremioPath, parseDremioPath, suggestDremioLinks } from "./dremio";

const table = (name: string, columns: Record<string, string>) => ({ path: ["Sales", name], columns: Object.entries(columns).map(([column, type]) => ({ name: column, type })) });

describe("Dremio paths", () => {
  it("round-trips names containing dots, spaces and quotes", () => {
    for (const path of [["Sales", "Europe", "orders"], ["Files", "daily.v2", "my \"best\" prices.csv"], ["@analyst", "2026"]]) {
      expect(parseDremioPath(formatDremioPath(path))).toEqual(path);
    }
    expect(parseDremioPath("Sales.Europe & Asia.orders")).toEqual(["Sales", "Europe & Asia", "orders"]);
  });
  it("rejects malformed paths", () => {
    for (const value of ["", "Sales.", ".orders", "Sales..orders", "Sales.\"open", "Sales.\"a\"b"]) expect(parseDremioPath(value)).toBeNull();
  });
});

describe("Dremio link suggestions", () => {
  it("suggests shared keys and id references but not coincidental columns", () => {
    const orders = table("orders", { id: "BIGINT", customer_id: "INTEGER", order_date: "DATE", status: "VARCHAR" });
    const customers = table("customers", { id: "INTEGER", order_date: "DATE", status: "VARCHAR" });
    expect(suggestDremioLinks([orders, customers])).toEqual([{ left: { table: dremioPathKey(orders.path), column: "customer_id" }, right: { table: dremioPathKey(customers.path), column: "id" } }]);
    expect(suggestDremioLinks([table("a", { id: "INTEGER", status: "VARCHAR" }), table("b", { id: "INTEGER", status: "VARCHAR" })])).toEqual([]);
    expect(suggestDremioLinks([table("a", { stock_code: "VARCHAR" }), table("b", { STOCK_CODE: "INTEGER" })])).toEqual([]);
  });
});

describe("Dremio starter questions", () => {
  it("puts configured questions first and prefers amounts over counts and identifiers", () => {
    const orders = { ...table("orders", { order_id: "BIGINT", quantity: "INTEGER", amount: "DECIMAL", order_date: "DATE", customer_name: "VARCHAR", region: "VARCHAR" }), questions: ["Top regions?"] };
    expect(dremioStarterQuestions([orders])).toEqual([
      "Top regions?", "How has amount in orders changed by month?", "Which region has the highest amount in orders?", "How many records does orders have for each region?",
    ]);
    expect(dremioStarterQuestions([table("codes", { stock_code: "VARCHAR" })])).toEqual([]);
  });
});
