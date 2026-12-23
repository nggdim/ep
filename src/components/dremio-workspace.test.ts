// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { createUIMessageStream, createUIMessageStreamResponse } from "ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { USE_CASE_BY_ID } from "@/lib/usecases";
import { DremioWorkspace } from "./dremio-workspace";

const orders = ["Sales", "orders"];
const customers = ["Sales", "customers"];
const columns = { orders: [{ name: "order_id", type: "BIGINT" }, { name: "customer_id", type: "INTEGER" }, { name: "amount", type: "DECIMAL" }, { name: "region", type: "VARCHAR" }], customers: [{ name: "customer_id", type: "INTEGER" }, { name: "country", type: "VARCHAR" }] };
type Call = { url: string; method: string; body: Record<string, unknown> };
let root: Root;
let container: HTMLDivElement;
let calls: Call[];
let status: Record<string, unknown>;
let override: ((call: Call) => Response | undefined | Promise<Response | undefined>) | undefined;

const json = (body: unknown, code = 200) => Response.json(body, { status: code });
const connected = (account = "first", expiresAt = Date.now() + 6 * 3600000) => ({ configured: true, connected: true, expiresAt, account, suggested: [{ path: orders, title: "Customer orders", description: "One row per order." }] });
const answer = () => createUIMessageStreamResponse({ stream: createUIMessageStream({ execute: ({ writer }) => {
  writer.write({ type: "start" });
  writer.write({ type: "text-start", id: "a" });
  writer.write({ type: "text-delta", id: "a", delta: "Private answer" });
  writer.write({ type: "text-end", id: "a" });
  writer.write({ type: "finish", messageMetadata: { model: "m", baseUrl: "", durationMs: 1, completed: true } });
} }) });

async function respond(input: string, init: RequestInit = {}): Promise<Response> {
  const call = { url: input, method: init.method ?? "GET", body: init.body ? JSON.parse(init.body as string) : {} };
  calls.push(call);
  const special = await override?.(call);
  if (special) return special;
  if (input === "/api/dremio/session") return json(call.method === "POST" ? connected(String(call.body.token)) : call.method === "DELETE" ? { configured: true, connected: false } : status);
  if (input === "/api/dremio/catalog") {
    if (!call.body.id) return json({ items: [{ id: "sales", path: ["Sales"], name: "Sales", kind: "folder" }] });
    return json({ items: [orders, customers].map((path) => ({ id: path[1], path, name: path[1], kind: "table" })) });
  }
  if (input === "/api/dremio/table") {
    const path = call.body.path as string[];
    if (call.body.preview) return json({ columns: ["amount"], rows: [{ amount: "12.50" }, { amount: null }], truncated: false });
    return json({ path, view: true, columns: columns[path[1] as keyof typeof columns], ...(path[1] === "orders" ? { title: "Customer orders" } : {}) });
  }
  if (input === "/api/hkex/chat") return answer();
  throw new Error(`Unexpected request ${input}`);
}
const settle = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
async function render() {
  await act(async () => { root = createRoot(container); root.render(createElement(DremioWorkspace, { uc: USE_CASE_BY_ID.dremio })); });
  await settle();
}
const button = (name: string | RegExp) => [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => {
  const label = item.getAttribute("aria-label") ?? item.textContent ?? "";
  return typeof name === "string" ? label === name : name.test(label);
});
async function click(element: HTMLElement | null | undefined) { expect(element).toBeTruthy(); await act(async () => { element!.click(); }); await settle(); }
async function fill(selector: string, value: string) {
  await act(async () => {
    const input = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
    Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submit(selector: string) {
  await act(async () => { container.querySelector(selector)!.closest("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
  await settle();
}
const checkbox = (name: string) => container.querySelector<HTMLInputElement>(`input[aria-label="Use ${name}"]`);
const textarea = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
async function chooseBoth() {
  await click(button("Sales"));
  await click(checkbox("Customer orders"));
  await click(checkbox("customers"));
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  calls = []; status = connected(); override = undefined;
  localStorage.clear(); sessionStorage.clear();
  vi.stubGlobal("fetch", vi.fn(respond));
  container = document.createElement("div");
  document.body.append(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); vi.unstubAllGlobals(); });

describe("Dremio workspace", () => {
  it("explains when Dremio is not configured", async () => {
    status = { configured: false, connected: false };
    await render();
    expect(container.textContent).toContain("not set up yet");
    expect(container.querySelector('input[type="password"]')).toBeNull();
  });

  it("connects without storing the token in the page and explains a rejected one", async () => {
    status = { configured: true, connected: false };
    await render();
    override = (call) => call.method === "POST" ? json({ error: "Connect to Dremio again." }, 401) : undefined;
    await fill('input[type="password"]', "secret-token");
    await submit('input[type="password"]');
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("did not accept this token");
    override = undefined;
    await submit('input[type="password"]');
    expect(container.textContent).toContain("Connected to Dremio until");
    expect(JSON.stringify([{ ...localStorage }, { ...sessionStorage }])).not.toContain("secret-token");
  });

  it("requires a table, then suggests questions and sends only the selection", async () => {
    await render();
    expect(textarea().disabled).toBe(true);
    expect(textarea().placeholder).toBe("Choose a table first");
    await click(checkbox("Customer orders"));
    expect(textarea().disabled).toBe(false);
    await click(button("Which region has the highest amount in Customer orders?"));
    await submit("textarea");
    expect(calls.at(-1)).toMatchObject({ url: "/api/hkex/chat", body: { useCaseId: "dremio", dremio: { tables: [orders], links: [] } } });
    // The picker moves into the side panel once the conversation starts.
    expect(container.querySelector("aside")).toBeTruthy();
  });

  it("loads folders only when opened", async () => {
    await render();
    const catalogCalls = () => calls.filter((call) => call.url === "/api/dremio/catalog").length;
    expect(catalogCalls()).toBe(1);
    expect(button("Sales")!.getAttribute("aria-expanded")).toBe("false");
    await click(button("Sales"));
    expect(checkbox("orders")).toBeTruthy();
    await click(button("Sales"));
    await click(button("Sales"));
    expect(catalogCalls()).toBe(2);
  });

  it("sends a link only after the user confirms it, and drops it with its table", async () => {
    await render();
    await chooseBoth();
    expect(container.textContent).toContain("Link these tables?");
    await fill("textarea", "First");
    await submit("textarea");
    expect(calls.at(-1)!.body.dremio).toMatchObject({ links: [] });
    await click(button("Yes, link them"));
    await fill("textarea", "Second");
    await submit("textarea");
    expect(calls.at(-1)!.body.dremio).toMatchObject({ links: [{ left: { column: "customer_id" }, right: { column: "customer_id" } }] });
    await click(button("Remove customers"));
    await fill("textarea", "Third");
    await submit("textarea");
    expect(calls.at(-1)!.body.dremio).toEqual({ tables: [orders], links: [] });
  });

  it("does not repeat a declined suggestion, and lets the user pick the columns", async () => {
    await render();
    await chooseBoth();
    await click(button("Not related"));
    expect(container.textContent).toContain("each is queried separately");
    await click(button("Link tables"));
    const [left, right] = container.querySelectorAll("select");
    const choose = async (select: HTMLSelectElement, table: string[], column: string) => act(async () => {
      select.value = `${JSON.stringify(table)}\n${column}`;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await choose(left, orders, "region");
    await choose(right, orders, "amount");
    expect(button("Save link")!.disabled).toBe(true);
    await choose(right, customers, "country");
    await click(button("Save link"));
    expect(container.textContent).toContain("Customer orders.region = customers.country");
  });

  it("previews a table with columns and rows, and adds it from there", async () => {
    await render();
    await click(button("Sales"));
    await click(button("customers"));
    const dialog = container.querySelector("dialog")!;
    expect(dialog.open).toBe(true);
    expect(dialog.textContent).toContain("12.50");
    expect(dialog.textContent).toContain("empty");
    expect(dialog.textContent).toContain("Showing all 2 rows");
    await click(button("Use this table"));
    expect(container.querySelector("dialog")).toBeNull();
    expect(checkbox("customers")!.checked).toBe(true);
  });

  it("restores the selection on reload and forgets it when the connection has ended", async () => {
    await render();
    await click(checkbox("Customer orders"));
    await act(async () => root.unmount());
    await render();
    expect(button("Remove Customer orders")).toBeTruthy();
    await act(async () => root.unmount());
    status = { configured: true, connected: false };
    await render();
    expect({ ...sessionStorage, ...localStorage }).toEqual({});
  });

  it("replaces a saved selection and its links when the user chooses a table before it finishes loading", async () => {
    const side = (path: string[]) => ({ table: JSON.stringify(path), column: "customer_id" });
    sessionStorage.setItem("insightful.dremio.selection", JSON.stringify({ tables: [["Sales", "old"], customers], links: [{ left: side(["Sales", "old"]), right: side(customers) }] }));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    override = async (call) => {
      if (call.url !== "/api/dremio/table" || (call.body.path as string[])[1] === "orders") return undefined;
      await gate;
      return json({ path: call.body.path, view: true, columns: columns.customers });
    };
    await render();
    await click(checkbox("Customer orders"));
    await act(async () => finish());
    await settle();
    await fill("textarea", "Question");
    await submit("textarea");
    expect(calls.at(-1)!.body.dremio).toEqual({ tables: [orders], links: [] });
  });

  it("shows the table opened last even when an earlier one responds later", async () => {
    await render();
    await click(button("Sales"));
    let finish!: () => void;
    const gate = new Promise<void>((resolve) => { finish = resolve; });
    override = async (call) => { if (call.url === "/api/dremio/table" && !call.body.preview && (call.body.path as string[])[1] === "customers") await gate; return undefined; };
    await click(button("customers"));
    await click(button("orders"));
    await act(async () => finish());
    await settle();
    expect(container.querySelector("dialog h2")?.textContent).toBe("Customer orders");
  });

  it("ends after six hours but lets the same person continue the conversation", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"], shouldAdvanceTime: true });
    status = connected("mine", Date.now() + 6 * 3600000);
    await render();
    await click(checkbox("Customer orders"));
    await fill("textarea", "Question");
    await submit("textarea");
    await act(async () => { await vi.advanceTimersByTimeAsync(6 * 3600000 + 1000); });
    expect(container.textContent).toContain("6-hour Dremio connection has ended");
    expect(textarea().disabled).toBe(true);
    expect({ ...sessionStorage, ...localStorage }).toEqual({});
    await fill('input[type="password"]', "mine");
    await submit('input[type="password"]');
    expect(container.textContent).toContain("Private answer");
    expect(textarea().disabled).toBe(false);
  });

  it("clears the previous person's conversation when a different token connects", async () => {
    await render();
    await click(checkbox("Customer orders"));
    await fill("textarea", "Question");
    await submit("textarea");
    override = (call) => call.url === "/api/hkex/chat" ? json({ error: "Connect to Dremio to continue." }, 401) : undefined;
    await fill("textarea", "Again");
    await submit("textarea");
    expect(container.textContent).toContain("Connect again to continue");
    override = undefined;
    await fill('input[type="password"]', "someone-else");
    await submit('input[type="password"]');
    expect(container.textContent).not.toContain("Private answer");
    expect(textarea().placeholder).toBe("Choose a table first");
  });

  it("disconnects and removes the conversation, selection and history", async () => {
    await render();
    await click(checkbox("Customer orders"));
    await fill("textarea", "Question");
    await submit("textarea");
    await click(button("Disconnect"));
    expect(calls.at(-1)).toMatchObject({ url: "/api/dremio/session", method: "DELETE" });
    expect(container.textContent).not.toContain("Private answer");
    expect({ ...sessionStorage, ...localStorage }).toEqual({});
  });
});
