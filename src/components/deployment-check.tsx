"use client";

import { useState } from "react";
import type { DiagnosticReport } from "@/lib/diagnostics";
import { DiagnosticResults } from "./diagnostic-report";
import { buttonClass, settingsRequest } from "./settings-form";

export function DeploymentCheck({ token }: { token: string }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [report, setReport] = useState<DiagnosticReport | null>(null);
  async function run() {
    setBusy(true);
    setError("");
    setReport(null);
    try { setReport(await settingsRequest<DiagnosticReport>(token, "/api/config/test", "POST", { kind: "deployment" })); } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The deployment check could not run.");
    } finally { setBusy(false); }
  }
  return (
    <section aria-labelledby="deployment-check" className="border border-slate-700 bg-slate-950 p-5 md:p-6">
      <h2 id="deployment-check" className="text-xl font-semibold text-white">Deployment check</h2>
      <p className="mt-2 text-sm leading-relaxed text-slate-400">Checks HTTPS, environment variables and whether settings can be saved here. Run it first after a new deployment, then test each connection below.</p>
      <button type="button" className={`${buttonClass} mt-4`} disabled={busy} onClick={() => void run()}>{busy ? "Checking..." : "Check deployment"}</button>
      {error && <p role="alert" className="mt-4 text-sm text-rose-300">{error}</p>}
      {report && <DiagnosticResults key={report.startedAt} report={report} />}
    </section>
  );
}
