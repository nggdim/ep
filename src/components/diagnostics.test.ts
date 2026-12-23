// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DEFAULT_CONNECTIONS } from "@/lib/connections";
import type { DiagnosticReport } from "@/lib/diagnostics";
import { ConnectionSettings } from "./connection-settings";

const report: DiagnosticReport = {
  title: "Deployment check", startedAt: "2026-01-01T00:00:00.000Z", durationMs: 5,
  steps: [{ label: "Settings storage", status: "failed", detail: "Cannot write (EACCES).", fix: "Change the owner." }, { label: "Runtime", status: "ok", detail: "Node.js" }],
};
let root: Root;
let container: HTMLDivElement;
let loadError: string | undefined;
const fetchMock = vi.fn(async (url: string, init: RequestInit = {}) => {
  if (url === "/api/config" && init.method === "GET") {
    return Response.json({ api: { ...DEFAULT_CONNECTIONS.api, useModelCatalog: false, hasApiKey: false }, database: { ...DEFAULT_CONNECTIONS.database, host: "db.internal", hasPassword: true }, ...(loadError ? { loadError } : {}) });
  }
  if (url === "/api/config/test") return Response.json(report);
  throw new Error(`Unexpected ${url}`);
});
const button = (text: string, within: Element = container) => [...within.querySelectorAll("button")].find((item) => item.textContent === text)!;
const click = (element: HTMLElement) => act(async () => { element.click(); });

beforeEach(async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("fetch", fetchMock);
  loadError = "Could not read or write PostgreSQL configuration (ECONNREFUSED).";
  container = document.createElement("div");
  document.body.append(container);
  await act(async () => { root = createRoot(container); root.render(createElement(ConnectionSettings)); });
  await act(async () => { container.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true })); });
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("opens when model settings cannot be loaded, blocks saving defaults over them, and recovers on retry", async () => {
  const alert = container.querySelector('[role="alert"]')!;
  expect(alert.textContent).toContain("ECONNREFUSED");
  expect(container.querySelector<HTMLInputElement>('input[placeholder^="db.example.com"]')!.value).toBe("db.internal");
  const saves = () => [...container.querySelectorAll<HTMLButtonElement>("button")].filter((item) => item.textContent === "Save settings").map((item) => item.disabled);
  expect(saves()).toEqual([true, false, false]);
  loadError = undefined;
  await click(button("Try again", alert));
  expect(container.querySelector('[role="alert"]')).toBeNull();
  expect(saves()).toEqual([false, false, false]);
});

it("shows each finding with its fix and copies a plain-text report", async () => {
  const writeText = vi.fn().mockResolvedValue(undefined);
  vi.stubGlobal("navigator", { ...navigator, clipboard: { writeText } });
  await click(button("Check deployment"));
  const results = container.querySelector('[aria-label="Deployment check"]')!;
  expect(results.textContent).toContain("1 problem found");
  expect(results.textContent).toContain("What to do: Change the owner.");
  await click(button("Copy report"));
  expect(writeText.mock.calls[0][0]).toContain("[FAILED] Settings storage\n  Cannot write (EACCES).\n  Fix: Change the owner.");
});
