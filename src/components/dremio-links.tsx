"use client";

import { useState } from "react";
import { dremioLinkPair, dremioPathKey, suggestDremioLinks, type DremioLink, type DremioTableInfo } from "@/lib/dremio";

const separator = "\n";
const action = "min-h-8 px-1 text-xs text-sky-300 hover:underline";

/** Lets the user confirm how selected tables relate. Only confirmed links are sent with a question. */
export function DremioLinks({ tables, links, dismissed, disabled, onChange, onDismiss }: {
  tables: DremioTableInfo[]; links: DremioLink[]; dismissed: ReadonlySet<string>; disabled: boolean;
  onChange: (links: DremioLink[]) => void; onDismiss: (pair: string) => void;
}) {
  const [editing, setEditing] = useState<{ original?: DremioLink; left: string; right: string } | null>(null);
  if (tables.length < 2) return null;
  const names = new Map(tables.map((table) => [dremioPathKey(table.path), table.title ?? table.path.at(-1)!]));
  const label = (link: DremioLink) => <><span className="break-all">{names.get(link.left.table)}.{link.left.column}</span> = <span className="break-all">{names.get(link.right.table)}.{link.right.column}</span></>;
  const linked = new Set(links.map(dremioLinkPair));
  const suggestions = suggestDremioLinks(tables).filter((link) => !linked.has(dremioLinkPair(link)) && !dismissed.has(dremioLinkPair(link)));
  const encode = (side: DremioLink["left"]) => `${side.table}${separator}${side.column}`;
  const decode = (value: string) => { const [table, column] = value.split(separator); return { table, column }; };
  const edit = (link?: DremioLink) => setEditing({ original: link, left: link ? encode(link.left) : "", right: link ? encode(link.right) : "" });
  const sameTable = Boolean(editing?.left && editing.right && decode(editing.left).table === decode(editing.right).table);

  function save() {
    if (!editing?.left || !editing.right || sameTable) return;
    const link = { left: decode(editing.left), right: decode(editing.right) };
    // Each pair of tables keeps one link, so a new choice replaces the old one.
    onChange([...links.filter((item) => item !== editing.original && dremioLinkPair(item) !== dremioLinkPair(link)), link]);
    setEditing(null);
  }
  const columnSelect = (side: "left" | "right", name: string) => (
    <select aria-label={name} className="min-h-9 min-w-0 flex-1 border border-slate-600 bg-slate-950 px-2 text-xs text-white" value={editing?.[side]} onChange={(event) => setEditing((current) => current && { ...current, [side]: event.target.value })}>
      <option value="">Choose a column</option>
      {tables.map((table) => (
        <optgroup key={dremioPathKey(table.path)} label={names.get(dremioPathKey(table.path))}>
          {table.columns.map((column) => <option key={column.name} value={encode({ table: dremioPathKey(table.path), column: column.name })}>{column.name}</option>)}
        </optgroup>
      ))}
    </select>
  );

  return (
    <fieldset disabled={disabled} aria-label="Table links" className="mt-2 space-y-1 text-xs text-slate-300">
      {links.map((link) => (
        <div key={dremioLinkPair(link)} className="flex flex-wrap items-center gap-x-3">
          <span><span className="meta mr-2 text-slate-500">Linked</span>{label(link)}</span>
          <span className="flex gap-2">
            <button type="button" className={action} onClick={() => edit(link)}>Change</button>
            <button type="button" className={action} onClick={() => { onChange(links.filter((item) => item !== link)); onDismiss(dremioLinkPair(link)); }}>Remove link</button>
          </span>
        </div>
      ))}
      {suggestions.map((link) => (
        <div key={dremioLinkPair(link)} className="flex flex-wrap items-center gap-x-3 border-l-2 border-amber-400/60 pl-2">
          <span>Link these tables? {label(link)}</span>
          <span className="flex gap-2">
            <button type="button" className={action} onClick={() => onChange([...links, link])}>Yes, link them</button>
            <button type="button" className={action} onClick={() => edit(link)}>Change</button>
            <button type="button" className={action} onClick={() => onDismiss(dremioLinkPair(link))}>Not related</button>
          </span>
        </div>
      ))}
      {editing ? (
        <div className="space-y-2 border border-slate-700 p-2">
          <div className="flex flex-wrap items-center gap-2">{columnSelect("left", "First column")}<span>=</span>{columnSelect("right", "Second column")}</div>
          {sameTable && <p role="alert" className="text-amber-400">Choose columns from two different tables.</p>}
          <p className="text-slate-400">Link columns that identify the same thing, such as a customer number. A wrong link can count amounts more than once.</p>
          <div className="flex gap-3">
            <button type="button" className={`${action} disabled:opacity-50`} disabled={!editing.left || !editing.right || sameTable} onClick={save}>Save link</button>
            <button type="button" className={action} onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </div>
      ) : linked.size < tables.length * (tables.length - 1) / 2 && !suggestions.length && (
        <p className="text-slate-500">
          {!links.length && "These tables are not linked, so each is queried separately. "}
          <button type="button" className={action} onClick={() => edit()}>Link tables</button>
        </p>
      )}
    </fieldset>
  );
}
