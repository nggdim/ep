"use client";

import type { ReactNode } from "react";
import type { ConnectionTestResult } from "@/lib/connections";

export type Notice = { error: string } | { saved: true } | ConnectionTestResult;
export const inputClass = "mt-2 w-full border border-slate-700 bg-slate-950 px-3 py-2.5 text-sm text-white placeholder:text-slate-500";
export const buttonClass = "min-h-10 border border-slate-600 px-4 text-sm text-slate-200 transition hover:border-sky-400 hover:text-white disabled:cursor-wait disabled:opacity-50";

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <label className="block min-w-0 text-sm text-slate-300">
      {label}
      {children}
      {hint && <span className="mt-1.5 block text-xs leading-relaxed text-slate-500">{hint}</span>}
    </label>
  );
}

export function Feedback({ notice }: { notice?: Notice }) {
  return (
    <div aria-live="polite" aria-atomic="true">
      {notice && (
        <div className={`mt-5 border-l-2 p-3 text-sm ${"error" in notice ? "border-rose-600 bg-rose-600/5 text-rose-300" : "border-emerald-600 bg-emerald-600/5 text-emerald-300"}`}>
          {"error" in notice ? notice.error : "saved" in notice ? "Settings saved on the server. Saving does not verify connectivity." : (
            <>
              <div className="flex flex-wrap justify-between gap-2">
                <span>{notice.message}</span>
                <span className="font-mono text-xs">{notice.durationMs} ms</span>
              </div>
              <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed">{notice.feedback}</pre>
              <p className="mt-2 text-xs">Tested the current form values. Save separately to persist them.</p>
            </>
          )}
        </div>
      )}
    </div>
  );
}

export async function settingsRequest<T>(token: string, url: string, method: string, body?: unknown, signal?: AbortSignal, timeoutMs = 40000): Promise<T> {
  const response = await fetch(url, {
    method,
    headers: { Authorization: `Bearer ${token}`, ...(body ? { "Content-Type": "application/json" } : {}) },
    ...(body ? { body: JSON.stringify(body) } : {}),
    cache: "no-store",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
  });
  let result;
  try { result = await response.json(); } catch {
    throw new Error(`Server returned HTTP ${response.status} without a JSON response.`);
  }
  if (!response.ok) throw new Error(typeof result.error === "string" ? result.error : `Request failed (HTTP ${response.status}).`);
  return result as T;
}
