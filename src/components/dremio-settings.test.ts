// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DremioSettingsForm } from "./dremio-settings";

let root: Root;
let container: HTMLDivElement;
const fetchMock = vi.fn();
const label = (text: string) => [...container.querySelectorAll("label")].find((item) => item.textContent?.startsWith(text))!.querySelector<HTMLInputElement | HTMLTextAreaElement>("input, textarea")!;
async function fill(input: HTMLInputElement | HTMLTextAreaElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(input instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function click(text: string) { await act(async () => { [...container.querySelectorAll("button")].find((item) => item.textContent === text)!.click(); }); }
const save = () => act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock.mockReset());
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => { root = createRoot(container); root.render(createElement(DremioSettingsForm, { token: "admin" })); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("saves the address, described columns and tables without the test token", async () => {
  await fill(label("Dremio URL"), "https://dremio.example");
  await fill(label("Personal access token"), "test-secret");
  await click("Add table");
  await fill(label("Full path"), 'Sales."orders.v2"');
  expect(container.querySelector("details")!.open).toBe(true);
  await fill(label("Example questions"), "Top regions?\n\n");
  fetchMock.mockResolvedValueOnce(Response.json({ columns: [{ name: "amount", type: "DECIMAL" }, { name: "region", type: "VARCHAR" }] }));
  await click("Load columns");
  expect(JSON.parse(fetchMock.mock.calls[0][1].body)).toMatchObject({ token: "test-secret", path: ["Sales", "orders.v2"] });
  await fill(container.querySelector('[aria-label="Unit of amount"]')!, "HKD");
  fetchMock.mockImplementationOnce(async (_url: string, init: RequestInit) => Response.json({ dremio: JSON.parse(init.body as string).settings }));
  await save();
  const body = fetchMock.mock.calls[1][1].body as string;
  expect(body).not.toContain("test-secret");
  expect(JSON.parse(body)).toMatchObject({ kind: "dremio", settings: { verifySsl: true, caCertificate: "", tables: [{ path: ["Sales", "orders.v2"], questions: ["Top regions?"], columns: [{ name: "amount", unit: "HKD" }] }] } });
  expect(container.textContent).toContain("Settings saved");
});

it("warns when certificate checks are off and reports an invalid path before sending", async () => {
  await act(async () => { container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
  expect(container.textContent).toContain("could impersonate Dremio");
  expect(container.textContent).not.toContain("Private CA certificate");
  await click("Add table");
  await fill(label("Full path"), "Sales.");
  await save();
  expect(container.textContent).toContain("not a valid Dremio path");
  expect(fetchMock).not.toHaveBeenCalled();
});
