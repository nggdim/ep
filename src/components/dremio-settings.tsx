"use client";

import { useRef, useState } from "react";
import type { DremioSettings, DremioTable } from "@/lib/connections";
import type { DiagnosticReport } from "@/lib/diagnostics";
import { formatDremioPath, parseDremioPath, type DremioColumn } from "@/lib/dremio";
import { DiagnosticResults } from "./diagnostic-report";
import { buttonClass, Feedback, Field, inputClass, settingsRequest, type Notice } from "./settings-form";

type ColumnDraft = { name: string; type?: string; description: string; unit: string };
type TableDraft = { id: number; path: string; title: string; description: string; notes: string; questions: string; columns: ColumnDraft[]; error?: string;
  /** Newly added tables start open; the browser tracks the state after that. */
  added?: boolean };

const lines = (value: string) => value.split("\n").map((line) => line.trim()).filter(Boolean);

function draftOf(table: DremioTable, id: number): TableDraft {
  return {
    id, path: formatDremioPath(table.path), title: table.title, description: table.description,
    notes: table.notes?.join("\n") ?? "", questions: table.questions?.join("\n") ?? "",
    columns: table.columns?.map((column) => ({ name: column.name, description: column.description, unit: column.unit ?? "" })) ?? [],
  };
}

/** Dremio address and optional table descriptions. Test tokens stay in this form and are never saved. */
export function DremioSettingsForm({ token, saved, loadError }: { token: string; saved?: DremioSettings; loadError?: string }) {
  const nextId = useRef(saved?.tables.length ?? 0);
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? "");
  const [verifySsl, setVerifySsl] = useState(saved?.verifySsl ?? true);
  const [caCertificate, setCaCertificate] = useState(saved?.caCertificate ?? "");
  const [trustEnv, setTrustEnv] = useState(saved?.trustEnv ?? false);
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  const [tables, setTables] = useState<TableDraft[]>(() => saved?.tables.map(draftOf) ?? []);
  const [testToken, setTestToken] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [dirty, setDirty] = useState(false);
  const [notice, setNotice] = useState<Notice | undefined>(loadError ? { error: loadError } : undefined);

  function edited() { setDirty(true); setNotice(undefined); setReport(null); }
  function update(id: number, change: Partial<TableDraft>) {
    setTables((current) => current.map((table) => table.id === id ? { ...table, error: undefined, ...change } : table));
  }
  function settings(): DremioSettings {
    return {
      baseUrl, verifySsl, trustEnv, caCertificate: verifySsl ? caCertificate : "",
      tables: tables.map((table) => {
        const path = parseDremioPath(table.path);
        if (!path) throw new Error(`"${table.path || "Empty path"}" is not a valid Dremio path. Use a form such as Sales.Europe.orders, with double quotes around names that contain dots.`);
        return {
          path, title: table.title, description: table.description, notes: lines(table.notes), questions: lines(table.questions),
          columns: table.columns.filter((column) => column.description.trim() || column.unit.trim()).map(({ name, description, unit }) => ({ name, description, unit })),
        };
      }),
    };
  }
  async function run(action: "test" | "save") {
    setBusy(action);
    setNotice(undefined);
    setReport(null);
    try {
      if (action === "test") {
        setReport(await settingsRequest<DiagnosticReport>(token, "/api/config/test", "POST", { kind: "dremio", settings: settings(), token: testToken }, undefined, 95000));
      } else {
        const result = await settingsRequest<{ dremio: DremioSettings }>(token, "/api/config", "PUT", { kind: "dremio", settings: settings() });
        setBaseUrl(result.dremio.baseUrl);
        setDirty(false);
        setNotice({ saved: true });
      }
    } catch (error) { setNotice({ error: error instanceof Error ? error.message : "The Dremio request failed." }); } finally { setBusy(null); }
  }
  async function loadColumns(table: TableDraft) {
    setBusy(`columns-${table.id}`);
    update(table.id, {});
    try {
      const path = parseDremioPath(table.path);
      if (!path) throw new Error("Enter the table's full path first, for example Sales.Europe.orders.");
      if (!testToken.trim()) throw new Error("Enter a personal access token above to load columns.");
      const result = await settingsRequest<{ columns: DremioColumn[] }>(token, "/api/config/dremio/table", "POST", { settings: { baseUrl, verifySsl, trustEnv, caCertificate: verifySsl ? caCertificate : "" }, token: testToken, path });
      const known = new Map(table.columns.map((column) => [column.name, column]));
      update(table.id, { columns: result.columns.map((column) => ({ ...column, description: known.get(column.name)?.description ?? "", unit: known.get(column.name)?.unit ?? "" })) });
    } catch (error) { update(table.id, { error: error instanceof Error ? error.message : "Could not load columns." }); } finally { setBusy(null); }
  }

  return (
    <form onSubmit={(event) => { event.preventDefault(); void run("save"); }} className="border border-slate-700 bg-slate-950 p-5 md:p-6">
      <fieldset disabled={!!busy} aria-busy={!!busy}>
        <legend className="meta text-slate-500">03 / Dremio</legend>
        <h2 className="mt-2 text-xl font-semibold text-white">Dremio</h2>
        <p className="mb-6 mt-2 text-sm leading-relaxed text-slate-400">
          Lets people research Dremio tables with their own personal access token. Dremio decides what each person can read, so give those accounts read-only roles. No Dremio token is stored here.
        </p>
        <div className="grid gap-5">
          <Field label="Dremio URL" hint="The address of your self-hosted Dremio server. HTTPS is required.">
            <input className={inputClass} type="url" required value={baseUrl} onChange={(event) => { setBaseUrl(event.target.value); edited(); }} placeholder="https://dremio.example.com" />
          </Field>
          <div>
            <label className="flex items-center gap-3 text-sm text-slate-300">
              <input type="checkbox" checked={verifySsl} onChange={(event) => { setVerifySsl(event.target.checked); edited(); }} className="size-4 accent-sky-500" />
              Verify Dremio&apos;s certificate (recommended)
            </label>
            {!verifySsl && <p className="mt-2 text-xs text-amber-400">Verification is off. Someone on the network could impersonate Dremio and collect users&apos; access tokens. Add the CA certificate instead when you can.</p>}
          </div>
          {verifySsl && (
            <Field label="Private CA certificate (optional)" hint="PEM format. Leave blank unless Dremio uses a certificate from your own certificate authority.">
              <textarea className={`${inputClass} font-mono text-xs`} rows={3} value={caCertificate} onChange={(event) => { setCaCertificate(event.target.value); edited(); }} placeholder="-----BEGIN CERTIFICATE-----" />
            </Field>
          )}
          <label className="flex items-start gap-3 text-sm text-slate-300">
            <input type="checkbox" checked={trustEnv} onChange={(event) => { setTrustEnv(event.target.checked); edited(); }} className="mt-0.5 size-4 accent-sky-500" />
            <span>Connect through the server&apos;s proxy<span className="mt-1 block text-xs text-slate-500">Uses HTTPS_PROXY, HTTP_PROXY and NO_PROXY from the deployment. Leave off for a Dremio server on the same network.</span></span>
          </label>
          <Field label="Personal access token for testing" hint="Used only by Test connection and Load columns, and never saved. Without it, the test checks only the address and certificate.">
            <input className={inputClass} type="password" autoComplete="off" value={testToken} onChange={(event) => setTestToken(event.target.value)} />
          </Field>
        </div>

        <h3 className="mt-8 text-base font-semibold text-white">Suggested tables (optional)</h3>
        <p className="mt-1 text-sm leading-relaxed text-slate-400">People can choose any table their account can read. Tables described here are suggested first and give better answers.</p>
        <div className="mt-4 space-y-3">
          {tables.map((table) => (
            <details key={table.id} open={table.added} className="border border-slate-700 px-4 py-3">
              <summary className="cursor-pointer break-words text-sm text-slate-200">{table.title || table.path || "New table"}</summary>
              <div className="mt-4 grid gap-4 sm:grid-cols-2">
                <Field label="Full path" hint={'For example Sales.Europe.orders or Files."daily.v2".prices'}>
                  <input className={`${inputClass} font-mono text-xs`} required value={table.path} onChange={(event) => { update(table.id, { path: event.target.value }); edited(); }} />
                </Field>
                <Field label="Title"><input className={inputClass} maxLength={120} value={table.title} onChange={(event) => { update(table.id, { title: event.target.value }); edited(); }} /></Field>
                <div className="sm:col-span-2"><Field label="What it contains" hint="Say what one row represents."><textarea className={inputClass} rows={2} maxLength={2000} value={table.description} onChange={(event) => { update(table.id, { description: event.target.value }); edited(); }} /></Field></div>
                <Field label="Notes for the AI" hint="One per line, such as how to calculate a ratio."><textarea className={inputClass} rows={3} value={table.notes} onChange={(event) => { update(table.id, { notes: event.target.value }); edited(); }} /></Field>
                <Field label="Example questions" hint="One per line. Shown when the table is chosen."><textarea className={inputClass} rows={3} value={table.questions} onChange={(event) => { update(table.id, { questions: event.target.value }); edited(); }} /></Field>
              </div>
              {table.columns.length > 0 && (
                <div className="mt-4 max-h-80 overflow-y-auto border-y border-slate-700">
                  {table.columns.map((column, index) => {
                    const change = (value: Partial<ColumnDraft>) => { update(table.id, { columns: table.columns.map((item, position) => position === index ? { ...item, ...value } : item) }); edited(); };
                    return (
                      <div key={column.name} className="grid items-center gap-2 border-b border-slate-700 py-2 last:border-b-0 sm:grid-cols-[10rem_1fr_7rem]">
                        <span className="min-w-0 break-words font-mono text-xs text-slate-300">{column.name}{column.type && <span className="block text-[11px] text-slate-500">{column.type}</span>}</span>
                        <input aria-label={`Meaning of ${column.name}`} placeholder="Meaning" maxLength={500} className="min-h-9 min-w-0 border border-slate-700 bg-slate-950 px-2 text-xs text-white" value={column.description} onChange={(event) => change({ description: event.target.value })} />
                        <input aria-label={`Unit of ${column.name}`} placeholder="Unit" maxLength={60} className="min-h-9 min-w-0 border border-slate-700 bg-slate-950 px-2 text-xs text-white" value={column.unit} onChange={(event) => change({ unit: event.target.value })} />
                      </div>
                    );
                  })}
                </div>
              )}
              {table.error && <p role="alert" className="mt-3 text-sm text-rose-300">{table.error}</p>}
              <div className="mt-4 flex flex-wrap gap-3">
                <button type="button" className={buttonClass} onClick={() => void loadColumns(table)}>{busy === `columns-${table.id}` ? "Loading..." : "Load columns"}</button>
                <button type="button" className={buttonClass} onClick={() => { setTables((current) => current.filter((item) => item.id !== table.id)); edited(); }}>Remove table</button>
              </div>
            </details>
          ))}
          <button type="button" className={buttonClass} onClick={() => { setTables((current) => [...current, { id: nextId.current++, path: "", title: "", description: "", notes: "", questions: "", columns: [], added: true }]); edited(); }}>Add table</button>
        </div>

        <div className="mt-6 flex flex-wrap items-center gap-3">
          <button type="button" className={buttonClass} onClick={() => void run("test")}>{busy === "test" ? "Checking each step..." : "Test connection"}</button>
          <button type="submit" className={`${buttonClass} border-sky-500 text-sky-300`}>{busy === "save" ? "Saving..." : "Save settings"}</button>
          <span className="meta text-slate-500">{dirty ? "Unsaved changes" : "Current values"}</span>
        </div>
        <Feedback notice={notice} />
        {report && <DiagnosticResults key={report.startedAt} report={report} />}
      </fieldset>
    </form>
  );
}
