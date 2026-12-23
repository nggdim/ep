"use client";

import { useState } from "react";
import { diagnosticSummary, formatDiagnosticReport, type DiagnosticReport, type DiagnosticStatus } from "@/lib/diagnostics";
import { buttonClass } from "./settings-form";

const STATUS: Record<DiagnosticStatus, { label: string; className: string }> = {
  ok: { label: "OK", className: "text-emerald-300" },
  warning: { label: "Warning", className: "text-amber-400" },
  failed: { label: "Failed", className: "text-rose-300" },
  skipped: { label: "Skipped", className: "text-slate-500" },
};

export function DiagnosticResults({ report }: { report: DiagnosticReport }) {
  const [copied, setCopied] = useState<"" | "done" | "failed">("");
  const text = formatDiagnosticReport(report);
  async function copy() {
    try { await navigator.clipboard.writeText(text); setCopied("done"); } catch { setCopied("failed"); }
  }
  return (
    <section aria-label={report.title} className="mt-5 border border-slate-700">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-700 px-4 py-3">
        <p role="status" className="text-sm font-medium text-white">{diagnosticSummary(report)}</p>
        <button type="button" className={buttonClass} onClick={() => void copy()}>{copied === "done" ? "Copied" : "Copy report"}</button>
      </div>
      <ol className="divide-y divide-slate-700">
        {report.steps.map((step) => (
          <li key={step.label} className="grid gap-x-4 gap-y-1 px-4 py-3 text-sm sm:grid-cols-[5rem_1fr]">
            <span className={`text-xs font-semibold leading-5 ${STATUS[step.status].className}`}>{STATUS[step.status].label}</span>
            <div className="min-w-0 [overflow-wrap:anywhere]">
              <p className="font-medium text-slate-200">{step.label}</p>
              <p className="mt-0.5 text-slate-400">{step.detail}</p>
              {step.fix && <p className="mt-1 text-slate-200"><span className="font-medium">What to do: </span>{step.fix}</p>}
            </div>
          </li>
        ))}
      </ol>
      {/* The clipboard is unavailable over plain HTTP, which is one of the problems this report can describe. */}
      {copied === "failed" && <textarea readOnly aria-label="Report text" rows={8} value={text} onFocus={(event) => event.currentTarget.select()} className="w-full border-t border-slate-700 bg-slate-950 p-3 font-mono text-xs text-slate-200" />}
      <p className="border-t border-slate-700 px-4 py-2 text-xs text-slate-500">The report contains addresses and settings, but no passwords, keys or tokens.</p>
    </section>
  );
}
