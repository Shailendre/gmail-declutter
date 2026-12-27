import { Op } from "./types";
import { MailProvider } from "./provider/MailProvider";

export interface ExecResult {
  applied: number;
  skippedDryRun: number;
  failures: Array<{ op: Op; message: string }>;
}

export function describeOp(op: Op): string {
  switch (op.type) {
    case "addLabel":
      return `+${op.label}`;
    case "removeLabel":
      return `-${op.label}`;
    case "trash":
      return op.reason === "expired" ? "TRASH(retention)" : "TRASH";
    default:
      return op.type;
  }
}

/** Applies ops through the provider. In dry run, nothing is changed (Constitution VI). */
export function executeOps(provider: MailProvider, ops: Op[], dryRun: boolean): ExecResult {
  const result: ExecResult = { applied: 0, skippedDryRun: 0, failures: [] };
  for (const op of ops) {
    if (dryRun) {
      result.skippedDryRun++;
      continue;
    }
    try {
      switch (op.type) {
        case "addLabel":
          provider.addLabel(op.threadId, op.label);
          break;
        case "removeLabel":
          provider.removeLabel(op.threadId, op.label);
          break;
        case "archive":
          provider.archive(op.threadId);
          break;
        case "moveToInbox":
          provider.moveToInbox(op.threadId);
          break;
        case "markUnread":
          provider.markUnread(op.threadId);
          break;
        case "trash":
          provider.trashThread(op.threadId, op.approvalLabel);
          break;
      }
      result.applied++;
    } catch (e) {
      result.failures.push({ op, message: e instanceof Error ? e.message : String(e) });
    }
  }
  return result;
}
