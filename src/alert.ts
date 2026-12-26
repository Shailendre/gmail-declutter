import { RunReport } from "./types";

export function shouldAlert(report: RunReport): boolean {
  return report.errors.length > 0;
}

export function formatAlert(report: RunReport): { subject: string; body: string } {
  const subject = `[QuarantineMail] ${report.errors.length} error(s) in run ${report.runId}`;
  const body = [
    `Run: ${report.runId}${report.dryRun ? " (DRY RUN)" : ""}`,
    `Started: ${report.startedAt}  Duration: ${Math.round(report.durationMs / 1000)}s`,
    "",
    "Errors:",
    ...report.errors.map((e) => `  - ${e}`),
    "",
    report.warnings.length ? "Warnings:" : "",
    ...report.warnings.map((w) => `  - ${w}`),
    "",
    "Counters:",
    ...Object.entries(report.counters).map(([k, v]) => `  ${k}: ${v}`),
    "",
    "No mail was deleted because of this error. Failed threads were labelled AI/Needs-Review",
    "and will be retried next run. Full details: Apps Script > Executions.",
  ];
  return { subject, body: body.join("\n") };
}

export function formatFatalAlert(runId: string, err: unknown): { subject: string; body: string } {
  const msg = err instanceof Error ? `${err.message}\n\n${err.stack ?? ""}` : String(err);
  return {
    subject: `[QuarantineMail] run ${runId} crashed`,
    body: `The run stopped with an unhandled exception. No mail was deleted by this failure.\n\n${msg}`,
  };
}
