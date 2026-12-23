"use client";

import { X } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { dremioApi } from "@/lib/dremio-api";
import { formatDremioPath, type DremioPreview, type DremioTableInfo } from "@/lib/dremio";

/** A side sheet built on the native dialog, which provides focus trapping, Escape and the backdrop. */
export function DremioSheet({ title, side, onClose, children, footer }: { title: string; side: "left" | "right"; onClose: () => void; children: ReactNode; footer?: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const element = dialog.current;
    if (element && !element.open) element.showModal();
    return () => element?.close();
  }, []);
  return (
    <dialog
      ref={dialog} aria-labelledby={titleId} onCancel={(event) => { event.preventDefault(); onClose(); }}
      onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
      className={`fixed inset-y-0 m-0 h-dvh max-h-none border-slate-700 bg-slate-900 text-slate-200 backdrop:bg-black/50 ${side === "right" ? "left-auto right-0 w-full max-w-2xl border-l" : "left-0 right-auto w-[min(22rem,90vw)] max-w-none border-r"}`}
    >
      <div className="flex h-full min-h-0 flex-col">
        <div className="flex shrink-0 items-start justify-between gap-3 border-b border-slate-700 px-4 py-3">
          <h2 id={titleId} className="min-w-0 break-words text-lg font-semibold text-white">{title}</h2>
          <button type="button" aria-label="Close" className="flex size-10 shrink-0 items-center justify-center text-slate-400 hover:text-white" onClick={onClose}><X aria-hidden="true" className="size-4" /></button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-4">{children}</div>
        {footer && <div className="shrink-0 border-t border-slate-700 px-4 py-3">{footer}</div>}
      </div>
    </dialog>
  );
}

export function DremioTableDetail({ table, selected, full, onToggle, onClose, onError }: {
  table: DremioTableInfo; selected: boolean; full: boolean; onToggle: () => void; onClose: () => void; onError: (error: unknown) => string;
}) {
  const [preview, setPreview] = useState<DremioPreview | null>(null);
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  const report = useRef(onError);
  useEffect(() => { report.current = onError; });
  // Closing the sheet aborts the request, which also cancels the Dremio query.
  useEffect(() => {
    const controller = new AbortController();
    dremioApi.preview(table.path, controller.signal).then(
      (value) => { if (!controller.signal.aborted) setPreview(value); },
      (reason: unknown) => { if (!controller.signal.aborted) setError(report.current(reason)); },
    );
    return () => controller.abort();
  }, [table.path, attempt]);
  return (
    <DremioSheet
      title={table.title ?? table.path.at(-1)!} side="right" onClose={onClose}
      footer={
        <div className="flex flex-wrap items-center gap-3">
          <button type="button" disabled={!selected && full} onClick={() => { onToggle(); onClose(); }} className="min-h-10 border border-sky-500 bg-sky-500/10 px-4 text-sm text-sky-300 transition hover:bg-sky-500/20 hover:text-white disabled:cursor-not-allowed disabled:opacity-50">
            {selected ? "Remove from this chat" : "Use this table"}
          </button>
          {!selected && full && <span className="text-xs text-amber-400">Remove a table first; five can be used at once.</span>}
        </div>
      }
    >
      <p className="break-words font-mono text-xs text-slate-400">{formatDremioPath(table.path)}</p>
      {table.description && <p className="mt-3 text-sm leading-relaxed text-slate-300">{table.description}</p>}
      <h3 className="meta mt-6 text-slate-500">First rows</h3>
      {preview ? preview.rows.length ? (
        <>
          <div role="region" aria-label="First rows" tabIndex={0} className="mt-2 max-h-80 overflow-auto border border-slate-700">
            <table className="w-max min-w-full text-xs">
              <thead className="sticky top-0 bg-slate-800"><tr>{preview.columns.map((name) => <th key={name} scope="col" className="whitespace-nowrap px-3 py-2 text-left font-medium text-slate-300">{name}</th>)}</tr></thead>
              <tbody>
                {preview.rows.map((row, index) => (
                  <tr key={index} className="border-t border-slate-700">
                    {preview.columns.map((name) => <td key={name} className="max-w-60 truncate px-3 py-1.5 text-slate-200" title={row[name] ?? undefined}>{row[name] ?? <span className="text-slate-500">empty</span>}</td>)}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="mt-2 text-xs text-slate-500">{preview.truncated ? `Showing the first ${preview.rows.length} rows.` : `Showing all ${preview.rows.length} rows.`}</p>
        </>
      ) : <p className="mt-2 text-sm text-slate-400">This table has no rows.</p>
        : error ? <p role="alert" className="mt-2 text-sm text-rose-300">{error} <button type="button" className="underline hover:text-white" onClick={() => { setError(""); setAttempt((value) => value + 1); }}>Try again</button></p>
          : <p role="status" className="mt-2 text-sm text-slate-400"><span className="research-shimmer">Loading rows from Dremio...</span></p>}
      <h3 className="meta mt-6 text-slate-500">Columns ({table.columns.length})</h3>
      <ul className="mt-2 divide-y divide-slate-700 border-y border-slate-700">
        {table.columns.map((column) => (
          <li key={column.name} className="flex justify-between gap-4 py-1.5 text-[13px]"><span className="min-w-0 break-words text-slate-200">{column.name}{(column.description || column.unit) && <span className="block text-xs text-slate-400">{[column.description, column.unit && `Unit: ${column.unit}`].filter(Boolean).join(" · ")}</span>}</span><span className="shrink-0 font-mono text-[11px] text-slate-500">{column.type}</span></li>
        ))}
      </ul>
    </DremioSheet>
  );
}
