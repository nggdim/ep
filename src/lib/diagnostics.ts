/** Step-by-step checks an administrator can run from Configuration, without access to the server. */
export type DiagnosticStatus = "ok" | "warning" | "failed" | "skipped";
export type DiagnosticStep = {
  label: string;
  status: DiagnosticStatus;
  /** What was observed. */
  detail: string;
  /** What to change. */
  fix?: string;
};
export type DiagnosticReport = { title: string; startedAt: string; durationMs: number; steps: DiagnosticStep[] };

export function diagnosticSummary(report: DiagnosticReport): string {
  const count = (status: DiagnosticStatus) => report.steps.filter((step) => step.status === status).length;
  const [failed, warnings, skipped] = [count("failed"), count("warning"), count("skipped")];
  if (failed) return `${failed} ${failed === 1 ? "problem" : "problems"} found. Fix the first one, then run this again.`;
  const notes = [warnings ? `${warnings} ${warnings === 1 ? "warning" : "warnings"}` : "", skipped ? `${skipped} skipped` : ""].filter(Boolean);
  return notes.length ? `No failures; ${notes.join(", ")}.` : "All checks passed.";
}

/** Plain text for a support ticket. Reports never contain credentials. */
export function formatDiagnosticReport(report: DiagnosticReport): string {
  return [
    report.title, `${report.startedAt} (${report.durationMs} ms)`, diagnosticSummary(report), "",
    ...report.steps.flatMap((step) => [`[${step.status.toUpperCase()}] ${step.label}`, `  ${step.detail}`, ...(step.fix ? [`  Fix: ${step.fix}`] : [])]),
  ].join("\n");
}
