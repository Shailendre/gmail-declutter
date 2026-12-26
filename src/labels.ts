import { QMConfig } from "./types";
import { MailProvider } from "./provider/MailProvider";
import { markLabels } from "./teach";

export function requiredLabels(c: QMConfig): string[] {
  const names = [
    ...c.categories.map((x) => x.label),
    c.labels.processed,
    c.labels.approveDelete,
    c.labels.rescue,
    ...Object.keys(markLabels(c)),
  ];
  return Array.from(new Set(names));
}

/** Every label this system owns (used to tell user labels apart). */
export function isSystemOwnedLabel(name: string): boolean {
  return name === "AI" || name.startsWith("AI/");
}

export function ensureAndVerifyLabels(provider: MailProvider, c: QMConfig) {
  return provider.ensureLabels(requiredLabels(c));
}
