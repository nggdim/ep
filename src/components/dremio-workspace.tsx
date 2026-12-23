"use client";

import { Plus, X } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from "react";
import {
  dremioPathKey, dremioStarterQuestions, DREMIO_SESSION_HOURS, isDremioPath, MAX_DREMIO_TABLES,
  type DremioLink, type DremioSessionStatus, type DremioTableInfo,
} from "@/lib/dremio";
import { dremioApi, DremioApiError, type DremioTableRef } from "@/lib/dremio-api";
import { needsDremioConnection, sendModelChat } from "@/lib/model-chat-stream";
import type { UseCase } from "@/lib/types";
import { DremioExplorer, ROOT, type DremioTree } from "./dremio-explorer";
import { DremioLinks } from "./dremio-links";
import { DremioSheet, DremioTableDetail } from "./dremio-table-detail";
import { ModelChat } from "./model-chat";

const SELECTION_KEY = "insightful.dremio.selection";
const RECENT_KEY = "insightful.dremio.recent";
const MAX_RECENT = 6;
const NO_FOLDERS: ReadonlySet<string> = new Set();
const dotted = (path: string[]) => path.join(".");

function readStored(storage: "localStorage" | "sessionStorage", key: string): unknown {
  try { return JSON.parse(window[storage].getItem(key) ?? "null"); } catch { return null; }
}
/** Storage can be full or blocked; remembering tables is only a convenience. */
function writeStored(storage: "localStorage" | "sessionStorage", key: string, value: unknown) {
  try {
    if (value === null) window[storage].removeItem(key);
    else window[storage].setItem(key, JSON.stringify(value));
  } catch { /* ignored */ }
}
function paths(value: unknown, limit: number): string[][] {
  return (Array.isArray(value) ? value : []).filter(isDremioPath).slice(0, limit);
}
function storedLinks(value: unknown): DremioLink[] {
  const valid = (side: unknown) => Boolean(side) && typeof side === "object" && typeof (side as DremioLink["left"]).table === "string" && typeof (side as DremioLink["left"]).column === "string";
  return (Array.isArray(value) ? value : []).filter((item): item is DremioLink => Boolean(item) && valid(item.left) && valid(item.right));
}

function ConnectForm({ compact = false, notice, onConnect }: { compact?: boolean; notice?: string; onConnect: (token: string) => Promise<void> }) {
  const id = useId();
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function submit(event: FormEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      // Browsers drop the Secure session cookie on plain HTTP, so the token is not sent there at all.
      if (window.isSecureContext === false) throw new Error("Open this site over HTTPS to connect to Dremio.");
      await onConnect(token);
    } catch (reason) {
      setError(reason instanceof DremioApiError && reason.status === 401
        ? "Dremio did not accept this token. Check that you copied all of it and that it has not expired."
        : reason instanceof Error ? reason.message : "Could not connect to Dremio.");
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit} className={compact ? "pb-2" : "border border-slate-700 bg-slate-900 p-5 md:p-6"}>
      {notice && <p role="status" className="mb-3 text-sm text-amber-400">{notice}</p>}
      <label htmlFor={id} className="text-sm text-slate-300">Dremio personal access token</label>
      <div className="mt-2 flex flex-col gap-2 sm:flex-row">
        <input
          id={id} type="password" autoComplete="off" required value={token} disabled={busy} onChange={(event) => setToken(event.target.value)}
          aria-describedby={`${id}-help`} className="min-h-10 min-w-0 flex-1 border border-slate-600 bg-slate-950 px-3 text-sm text-white placeholder:text-slate-500 disabled:opacity-50"
        />
        <button type="submit" disabled={busy} className="min-h-10 shrink-0 border border-sky-500 bg-sky-500/10 px-4 text-sm text-sky-300 transition hover:bg-sky-500/20 hover:text-white disabled:opacity-50">{busy ? "Connecting..." : "Connect"}</button>
      </div>
      {error && <p role="alert" className="mt-3 text-sm text-rose-300">{error}</p>}
      <p id={`${id}-help`} className="mt-3 text-xs leading-relaxed text-slate-500">
        This device stays connected for {DREMIO_SESSION_HOURS} hours, then asks again. You see only what your Dremio account can see.
        {!compact && " To create a token in Dremio, open Account Settings, then Personal Access Tokens."}
      </p>
    </form>
  );
}

export function DremioWorkspace({ uc, initialDraft = "" }: { uc: UseCase; initialDraft?: string }) {
  const [session, setSession] = useState<DremioSessionStatus | null>(null);
  const [loadError, setLoadError] = useState("");
  const [loadAttempt, setLoadAttempt] = useState(0);
  const [notice, setNotice] = useState("");
  const [tables, setTables] = useState<DremioTableInfo[]>([]);
  const [links, setLinks] = useState<DremioLink[]>([]);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(new Set());
  const [recent, setRecent] = useState<string[][]>([]);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [tree, setTree] = useState<DremioTree>({});
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(NO_FOLDERS);
  const [detail, setDetail] = useState<DremioTableInfo | null>(null);
  const [message, setMessage] = useState("");
  const [started, setStarted] = useState(false);
  const [panelOpen, setPanelOpen] = useState(true);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [chatRevision, setChatRevision] = useState(0);
  // Saved choices are written only after they have been restored, so a slow restore cannot erase them.
  const [ready, setReady] = useState(false);
  // Responses that arrive after a connection ends belong to the previous user and are dropped.
  const connection = useRef(0);
  const latestOpen = useRef(0);
  const touched = useRef(false);
  const account = useRef<string | undefined>(undefined);
  const connected = session?.connected === true;

  const forgetConversation = useCallback(() => {
    setTables([]);
    setLinks([]);
    setDismissed(new Set());
    setStarted(false);
    setChatRevision((value) => value + 1);
  }, []);

  /** Forgets everything browsed with the token. The conversation stays so the same person can reconnect and continue. */
  const endConnection = useCallback((reason: string, forgetAll = false) => {
    connection.current++;
    setSession({ configured: true, connected: false });
    setNotice(reason);
    setTree({});
    setExpanded(NO_FOLDERS);
    setPending(new Set());
    setDetail(null);
    setDrawerOpen(false);
    setRecent([]);
    setMessage("");
    setReady(false);
    writeStored("localStorage", RECENT_KEY, null);
    writeStored("sessionStorage", SELECTION_KEY, null);
    if (forgetAll) forgetConversation();
  }, [forgetConversation]);

  const describeError = useCallback((error: unknown): string => {
    if (error instanceof DremioApiError && error.status === 401) endConnection("Your Dremio connection has ended. Connect again to continue.");
    return error instanceof Error ? error.message : "The Dremio request failed.";
  }, [endConnection]);

  const loadFolder = useCallback(async (id: string, pageToken?: string) => {
    const current = connection.current;
    setTree((value) => ({ ...value, [id]: { items: value[id]?.items ?? [], nextPageToken: value[id]?.nextPageToken, loading: true } }));
    try {
      const page = await dremioApi.catalog(id || undefined, pageToken);
      if (connection.current !== current) return;
      setTree((value) => ({ ...value, [id]: { items: pageToken ? [...value[id]?.items ?? [], ...page.items] : page.items, nextPageToken: page.nextPageToken, loading: false } }));
    } catch (error) {
      if (connection.current !== current) return;
      const text = describeError(error);
      if (connection.current !== current) return;
      setTree((value) => ({ ...value, [id]: { items: value[id]?.items ?? [], nextPageToken: pageToken, loading: false, error: text } }));
    }
  }, [describeError]);

  const begin = useCallback(async (status: DremioSessionStatus, restore: boolean) => {
    const current = ++connection.current;
    if (account.current !== undefined && account.current !== status.account) forgetConversation();
    account.current = status.account;
    setSession(status);
    setNotice("");
    void loadFolder(ROOT);
    touched.current = false;
    if (!restore) return setReady(true);
    setRecent(paths(readStored("localStorage", RECENT_KEY), MAX_RECENT));
    const saved = readStored("sessionStorage", SELECTION_KEY) as { tables?: unknown; links?: unknown } | null;
    const restored = await Promise.all(paths(saved?.tables, MAX_DREMIO_TABLES).map((path) => dremioApi.table({ path }).catch(() => null)));
    if (connection.current !== current) return;
    // A choice made while the saved tables were loading replaces them, together with their links.
    if (!touched.current) {
      const available = restored.filter((table) => table !== null);
      const keys = new Set(available.map((table) => dremioPathKey(table.path)));
      setTables(available);
      setLinks(storedLinks(saved?.links).filter((link) => keys.has(link.left.table) && keys.has(link.right.table)));
    }
    setReady(true);
  }, [loadFolder, forgetConversation]);

  useEffect(() => {
    const controller = new AbortController();
    dremioApi.status(controller.signal).then((status) => {
      if (controller.signal.aborted) return;
      if (status.connected) return begin(status, true);
      // The connection may have ended while this page was closed.
      writeStored("localStorage", RECENT_KEY, null);
      writeStored("sessionStorage", SELECTION_KEY, null);
      setSession(status);
    }).catch((error: unknown) => { if (!controller.signal.aborted) setLoadError(error instanceof Error ? error.message : "Could not load Dremio Research."); });
    return () => controller.abort();
  }, [begin, loadAttempt]);

  const expiresAt = session?.connected ? session.expiresAt : undefined;
  useEffect(() => {
    if (!expiresAt) return;
    const timer = setTimeout(() => endConnection(`Your ${DREMIO_SESSION_HOURS}-hour Dremio connection has ended. Connect again to continue.`), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt, endConnection]);

  useEffect(() => {
    if (ready) writeStored("sessionStorage", SELECTION_KEY, { tables: tables.map((table) => table.path), links });
  }, [ready, tables, links]);

  function remove(table: DremioTableInfo) {
    const key = dremioPathKey(table.path);
    setTables((current) => current.filter((item) => item !== table));
    setLinks((current) => current.filter((link) => link.left.table !== key && link.right.table !== key));
  }
  const selected = useMemo(() => new Set(tables.map((table) => dotted(table.path))), [tables]);
  const full = tables.length >= MAX_DREMIO_TABLES;

  function add(table: DremioTableInfo) {
    touched.current = true;
    setTables((current) => current.length >= MAX_DREMIO_TABLES || current.some((item) => dremioPathKey(item.path) === dremioPathKey(table.path)) ? current : [...current, table]);
    // The visible list keeps its order until the next visit, so rows never move while tables are being chosen.
    const stored = paths(readStored("localStorage", RECENT_KEY), MAX_RECENT);
    writeStored("localStorage", RECENT_KEY, [table.path, ...stored.filter((path) => dotted(path) !== dotted(table.path))].slice(0, MAX_RECENT));
  }
  /** Loads a table's exact path and columns before it is used or opened. */
  async function load(table: DremioTableRef, onLoaded: (info: DremioTableInfo) => void) {
    const key = "path" in table ? dotted(table.path) : `${table.schema}.${table.name}`;
    const current = connection.current;
    setMessage("");
    setPending((value) => new Set(value).add(key));
    try {
      const info = await dremioApi.table(table);
      if (connection.current === current) onLoaded(info);
    } catch (error) {
      if (connection.current !== current) return;
      const text = describeError(error);
      if (connection.current === current) setMessage(text);
    } finally {
      setPending((value) => { const next = new Set(value); next.delete(key); return next; });
    }
  }
  function toggle(table: DremioTableRef) {
    const key = "path" in table ? dotted(table.path) : `${table.schema}.${table.name}`;
    const existing = tables.find((item) => dotted(item.path) === key);
    if (existing) remove(existing);
    else void load(table, add);
  }
  function open(table: DremioTableRef) {
    // Only the most recently opened table may show its details, however long earlier ones take.
    const request = ++latestOpen.current;
    void load(table, (info) => { if (latestOpen.current === request) { setDrawerOpen(false); setDetail(info); } });
  }
  function toggleFolder(id: string) {
    const opening = !expanded.has(id);
    setExpanded((current) => { const next = new Set(current); if (opening) next.add(id); else next.delete(id); return next; });
    if (opening && !tree[id]) void loadFolder(id);
  }
  async function connect(token: string) {
    const status = await dremioApi.connect(token);
    await begin(status, false);
  }
  async function disconnect() {
    try { await dremioApi.disconnect(); } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not disconnect. Try again.");
      return;
    }
    endConnection("", true);
  }
  function showTables() {
    if (window.matchMedia?.("(min-width: 80rem)").matches) setPanelOpen(true);
    else setDrawerOpen(true);
  }
  const suggested = session?.suggested ?? [];
  const otherRecent = recent.filter((path) => !suggested.some((item) => dotted(item.path) === dotted(path)));
  const reportStarted = useCallback((value: boolean) => setStarted(value), []);

  const explorer = (wide: boolean) => (
    <DremioExplorer
      wide={wide} tree={tree} expanded={expanded} suggested={suggested} recent={otherRecent} selected={selected} pending={pending} full={full}
      onToggle={toggle} onOpen={open} onToggleFolder={toggleFolder} onLoad={(id, token) => void loadFolder(id, token)} onError={describeError}
    />
  );
  const heading = (
    <div>
      <div className="meta text-slate-500">{uc.persona}</div>
      <h1 className="mt-2 text-2xl font-semibold tracking-tight text-white md:text-3xl">{uc.name}</h1>
      <p className="mt-3 text-sm leading-relaxed text-slate-400">{connected ? "Choose up to five tables, then ask about them. Select a name to see its columns and first rows." : uc.scenario}</p>
    </div>
  );

  if (!session || !session.configured || (!connected && !started)) {
    return (
      <div data-research-workspace className="flex min-h-0 w-full flex-1 flex-col overflow-y-auto bg-slate-950">
        <div className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center gap-6 px-4 py-10 md:px-6">
          {heading}
          {loadError ? <p role="alert" className="text-sm text-rose-300">{loadError} <button type="button" className="underline hover:text-white" onClick={() => { setLoadError(""); setLoadAttempt((value) => value + 1); }}>Try again</button></p>
            : !session ? <p role="status" className="text-sm text-slate-400"><span className="research-shimmer">Checking your Dremio connection...</span></p>
              : !session.configured ? <p className="border border-slate-700 bg-slate-900 p-5 text-sm leading-relaxed text-slate-300">Dremio is not set up yet. An administrator can add its address in <Link href="/config" className="text-sky-300 underline">Configuration</Link>.</p>
                : <ConnectForm notice={notice} onConnect={connect} />}
        </div>
      </div>
    );
  }

  const composer = !connected ? <ConnectForm compact notice={notice} onConnect={connect} /> : (
    <div className="pb-1">
      <div className="flex flex-wrap items-center gap-2">
        <span className="meta text-slate-500">Using</span>
        {tables.length === 0 && <span className="text-xs text-slate-400">No tables chosen</span>}
        {tables.map((table) => {
          const name = table.title ?? table.path.at(-1)!;
          return (
            <span key={dremioPathKey(table.path)} className="flex min-w-0 max-w-full items-center border border-slate-600 bg-slate-900 text-xs text-slate-200">
              <button type="button" title={dotted(table.path)} className="min-h-8 truncate pl-2.5 hover:text-white" onClick={() => { latestOpen.current++; setDetail(table); }}>{name}</button>
              <button type="button" aria-label={`Remove ${name}`} className="flex size-8 shrink-0 items-center justify-center text-slate-400 hover:text-white" onClick={() => remove(table)}><X aria-hidden="true" className="size-3" /></button>
            </span>
          );
        })}
        {started && !full && <button type="button" className="flex min-h-8 items-center gap-1 px-1 text-xs text-sky-300 hover:underline" onClick={showTables}><Plus aria-hidden="true" className="size-3" />Add tables</button>}
        {pending.size > 0 && <span role="status" className="text-xs text-slate-400"><span className="research-shimmer">Loading table...</span></span>}
      </div>
      {message && <p role="alert" className="mt-2 text-xs text-rose-300">{message}</p>}
      <DremioLinks
        tables={tables} links={links} dismissed={dismissed} disabled={false}
        onChange={setLinks} onDismiss={(pair) => setDismissed((current) => new Set(current).add(pair))}
      />
    </div>
  );

  return (
    <div data-research-workspace className="flex min-h-0 w-full flex-1">
      {connected && started && panelOpen && (
        <aside aria-label="Dremio tables" className="hidden w-72 shrink-0 flex-col border-r border-slate-700 bg-slate-900 xl:flex">
          <div className="flex shrink-0 items-center justify-between gap-2 px-4 pb-2 pt-4">
            <span className="text-sm font-semibold text-white">Tables</span>
            <button type="button" className="min-h-8 text-xs text-slate-400 hover:text-white" onClick={() => setPanelOpen(false)}>Hide</button>
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">{explorer(false)}</div>
        </aside>
      )}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col">
        {connected && (
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-x-4 border-b border-slate-700 bg-slate-900 px-4 py-1.5 text-xs text-slate-400 md:px-6">
            <span>Connected to Dremio until {new Date(session.expiresAt!).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}</span>
            <button type="button" className="min-h-8 hover:text-white" onClick={() => void disconnect()}>Disconnect</button>
          </div>
        )}
        <ModelChat
          key={chatRevision}
          model="Server-configured research model" baseUrl="" disabled={false} unsavedChanges={false} agentMode initialDraft={initialDraft}
          agentLabel={uc.name} exportTitle={uc.name}
          intro={<div className="space-y-6">{heading}{explorer(true)}</div>}
          suggestions={dremioStarterQuestions(tables)} suggestionsNearInput
          composerHeader={composer}
          sendDisabled={!connected || !tables.length}
          placeholder={!connected ? "Connect to Dremio to ask another question" : tables.length ? "Ask about these tables..." : "Choose a table first"}
          onStartedChange={reportStarted}
          onSend={async (messages, signal, onText, onReasoning, onTools) => {
            try {
              return await sendModelChat(undefined, messages, signal, onText, onReasoning, {
                api: "/api/hkex/chat", onTools, useCaseId: uc.id, dremio: { tables: tables.map((table) => table.path), links },
              });
            } catch (error) {
              if (needsDremioConnection(error)) endConnection("");
              throw error;
            }
          }}
          onExplain={(explanationId, signal, onText, onReasoning) => sendModelChat(undefined, [], signal, onText, onReasoning, { api: "/api/hkex/chat", explanationId })}
        />
      </div>
      {drawerOpen && <DremioSheet title="Tables" side="left" onClose={() => setDrawerOpen(false)}>{explorer(false)}</DremioSheet>}
      {detail && (
        <DremioTableDetail
          key={dremioPathKey(detail.path)} table={detail} full={full} selected={selected.has(dotted(detail.path))}
          onToggle={() => { const existing = tables.find((table) => dremioPathKey(table.path) === dremioPathKey(detail.path)); if (existing) remove(existing); else add(detail); }}
          onClose={() => setDetail(null)} onError={describeError}
        />
      )}
    </div>
  );
}
