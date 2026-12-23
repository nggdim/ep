"use client";

import { ChevronRight, FileText, Folder, Search, Table2 } from "lucide-react";
import { cn } from "cn";
import { useId, useRef, useState, type FormEvent } from "react";
import { dremioApi, type DremioTableRef } from "@/lib/dremio-api";
import { formatDremioPath, type DremioCatalogItem, type DremioSearchResult, type DremioSuggestedTable } from "@/lib/dremio";

export type DremioFolderState = { items: DremioCatalogItem[]; nextPageToken?: string; loading: boolean; error?: string };
/** Loaded folders by id; the top level is stored under ROOT. */
export type DremioTree = Record<string, DremioFolderState | undefined>;
export const ROOT = "";

const dotted = (table: DremioTableRef) => "path" in table ? table.path.join(".") : `${table.schema}.${table.name}`;

type TableActions = {
  selected: ReadonlySet<string>;
  pending: ReadonlySet<string>;
  full: boolean;
  onToggle: (table: DremioTableRef) => void;
  onOpen: (table: DremioTableRef) => void;
};

function TableRow({ table, name, detail, actions }: { table: DremioTableRef; name: string; detail?: string; actions: TableActions }) {
  const key = dotted(table);
  const checked = actions.selected.has(key);
  return (
    <div className={cn("flex min-w-0 items-center gap-2 pr-2 transition hover:bg-slate-800/60", checked && "bg-slate-800/60")}>
      <label className="flex size-9 shrink-0 cursor-pointer items-center justify-center">
        <input
          type="checkbox" className="size-4 accent-sky-500 disabled:opacity-40" aria-label={`Use ${name}`} checked={checked}
          disabled={actions.pending.has(key) || (!checked && actions.full)} onChange={() => actions.onToggle(table)}
        />
      </label>
      <button type="button" title={key} className="flex min-h-9 min-w-0 flex-1 items-center gap-2 text-left text-[13px] text-slate-200 hover:text-white" onClick={() => actions.onOpen(table)}>
        <Table2 aria-hidden="true" className="size-3.5 shrink-0 text-slate-500" />
        <span className="min-w-0">
          <span className="block truncate">{name}</span>
          {detail && <span className="block truncate text-[11px] text-slate-500">{detail}</span>}
        </span>
      </button>
    </div>
  );
}

function FolderContents({ id, tree, expanded, onToggleFolder, onLoad, actions }: {
  id: string; tree: DremioTree; expanded: ReadonlySet<string>; onToggleFolder: (id: string) => void; onLoad: (id: string, pageToken?: string) => void; actions: TableActions;
}) {
  const state = tree[id];
  if (!state) return null;
  return (
    <>
      {state.items.length > 0 && (
        <ul className={cn(id !== ROOT && "ml-4 border-l border-slate-700")}>
          {state.items.map((item) => (
            <li key={item.id}>
              {item.kind === "folder" ? (
                <>
                  <button
                    type="button" aria-expanded={expanded.has(item.id)} onClick={() => onToggleFolder(item.id)}
                    className="flex min-h-9 w-full min-w-0 items-center gap-2 px-2 text-left text-[13px] text-slate-300 transition hover:bg-slate-800/60 hover:text-white"
                  >
                    <ChevronRight aria-hidden="true" className={cn("size-3.5 shrink-0 text-slate-500 transition-transform", expanded.has(item.id) && "rotate-90")} />
                    <Folder aria-hidden="true" className="size-3.5 shrink-0 text-slate-500" />
                    <span className="truncate">{item.name}</span>
                  </button>
                  {expanded.has(item.id) && <FolderContents id={item.id} tree={tree} expanded={expanded} onToggleFolder={onToggleFolder} onLoad={onLoad} actions={actions} />}
                </>
              ) : item.kind === "table" ? (
                <TableRow table={{ path: item.path }} name={item.name} actions={actions} />
              ) : (
                <p className="flex min-h-9 min-w-0 items-center gap-2 px-2 pl-11 text-[13px] text-slate-500" title="This file has not been set up as a table in Dremio.">
                  <FileText aria-hidden="true" className="size-3.5 shrink-0" />
                  <span className="truncate">{item.name}</span>
                  <span className="shrink-0 text-[11px]">Not a table</span>
                </p>
              )}
            </li>
          ))}
        </ul>
      )}
      {state.loading && <p role="status" className="px-3 py-2 text-xs text-slate-400"><span className="research-shimmer">Loading...</span></p>}
      {state.error && (
        <p role="alert" className="px-3 py-2 text-xs text-rose-300">
          {state.error} <button type="button" className="underline hover:text-white" onClick={() => onLoad(id, state.nextPageToken)}>Try again</button>
        </p>
      )}
      {!state.loading && !state.error && !state.items.length && <p className="px-3 py-2 text-xs text-slate-500">Nothing here that your account can see.</p>}
      {!state.loading && !state.error && state.nextPageToken && (
        <button type="button" className="min-h-9 px-3 text-xs text-sky-300 hover:underline" onClick={() => onLoad(id, state.nextPageToken)}>Show more</button>
      )}
    </>
  );
}

export function DremioExplorer({ tree, expanded, suggested, recent, wide = false, onToggleFolder, onLoad, onError, ...actions }: TableActions & {
  tree: DremioTree; expanded: ReadonlySet<string>; suggested: DremioSuggestedTable[]; recent: string[][];
  /** Shows suggestions as cards in the first-screen picker; the side panel uses a single column. */
  wide?: boolean;
  onToggleFolder: (id: string) => void;
  onLoad: (id: string, pageToken?: string) => void;
  /** Lets the workspace react to an ended session; returns the message to show. */
  onError: (error: unknown) => string;
}) {
  const inputId = useId();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState<{ query: string; loading: boolean; results: DremioSearchResult[]; truncated: boolean; error?: string } | null>(null);
  const active = useRef<AbortController | null>(null);

  // Each search runs a Dremio query, so it starts on submit rather than on every key press.
  async function submit(event: FormEvent) {
    event.preventDefault();
    const term = query.trim();
    if (!term) return clear();
    active.current?.abort();
    const controller = new AbortController();
    active.current = controller;
    setSearch({ query: term, loading: true, results: [], truncated: false });
    try {
      const found = await dremioApi.search(term, controller.signal);
      if (!controller.signal.aborted) setSearch({ query: term, loading: false, ...found });
    } catch (error) {
      if (!controller.signal.aborted) setSearch({ query: term, loading: false, results: [], truncated: false, error: onError(error) });
    }
  }
  function clear() {
    active.current?.abort();
    setQuery("");
    setSearch(null);
  }

  const heading = "meta mb-1 px-2 text-slate-500";
  return (
    <div className="flex min-w-0 flex-col gap-5">
      <form role="search" onSubmit={submit}>
        <label htmlFor={inputId} className="sr-only">Search tables</label>
        <div className="flex items-center border border-slate-600 bg-slate-950 transition focus-within:border-sky-500">
          <input
            id={inputId} type="search" maxLength={100} value={query} placeholder="Search tables, e.g. orders"
            className="min-h-10 min-w-0 flex-1 bg-transparent px-3 text-sm text-white placeholder:text-slate-500 focus-visible:outline-none"
            onChange={(event) => { setQuery(event.target.value); if (!event.target.value) clear(); }}
          />
          <button type="submit" aria-label="Search tables" className="flex size-10 shrink-0 items-center justify-center text-slate-400 hover:text-white">
            <Search aria-hidden="true" className="size-4" />
          </button>
        </div>
      </form>

      {search ? (
        <section aria-label="Search results">
          <div className="mb-1 flex items-center justify-between gap-2 px-2">
            <h2 className="meta truncate text-slate-500">Results for &ldquo;{search.query}&rdquo;</h2>
            <button type="button" className="min-h-8 shrink-0 text-xs text-sky-300 hover:underline" onClick={clear}>Clear search</button>
          </div>
          {search.loading && <p role="status" className="px-2 py-2 text-xs text-slate-400"><span className="research-shimmer">Searching Dremio...</span></p>}
          {search.error && <p role="alert" className="px-2 py-2 text-xs text-rose-300">{search.error}</p>}
          {!search.loading && !search.error && !search.results.length && <p className="px-2 py-2 text-xs text-slate-500">No tables matched. Try a shorter word, or browse the folders.</p>}
          {search.results.map((item) => <TableRow key={`${item.schema}.${item.name}`} table={item} name={item.name} detail={item.schema} actions={actions} />)}
          {search.truncated && <p className="px-2 py-2 text-xs text-slate-500">Showing the first {search.results.length} matches. Add another word to narrow them.</p>}
        </section>
      ) : (
        <>
          {suggested.length > 0 && (
            <section aria-label="Suggested tables">
              <h2 className={heading}>Suggested</h2>
              <div className={cn(wide && "grid gap-2 sm:grid-cols-2")}>
                {suggested.map((item) => (
                  <div key={formatDremioPath(item.path)} className={cn(wide && "border border-slate-700")}>
                    <TableRow table={{ path: item.path }} name={item.title} detail={item.description || formatDremioPath(item.path)} actions={actions} />
                  </div>
                ))}
              </div>
            </section>
          )}
          {recent.length > 0 && (
            <section aria-label="Recent tables">
              <h2 className={heading}>Recent</h2>
              <div className={cn(wide && "grid gap-x-2 sm:grid-cols-2")}>
                {recent.map((path) => <TableRow key={formatDremioPath(path)} table={{ path }} name={path.at(-1)!} detail={path.slice(0, -1).join(" / ")} actions={actions} />)}
              </div>
            </section>
          )}
          <section aria-label="Browse folders">
            <h2 className={heading}>Browse</h2>
            <FolderContents id={ROOT} tree={tree} expanded={expanded} onToggleFolder={onToggleFolder} onLoad={onLoad} actions={actions} />
          </section>
        </>
      )}
    </div>
  );
}
