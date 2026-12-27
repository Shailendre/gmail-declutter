import { QMConfig, retentionCategories } from "./types";
import { MailProvider } from "./provider/MailProvider";
import { markLabels } from "./teach";

export function requiredLabels(c: QMConfig): string[] {
  const names = [
    ...c.categories.map((x) => x.label),
    c.labels.processed,
    c.labels.approveDelete,
    c.labels.rescue,
    ...Object.keys(markLabels(c)),
    ...(retentionCategories(c).length ? [c.labels.expiring] : []),
  ];
  return Array.from(new Set(names));
}

/** Every label this system owns sits under the prefix (used to tell user labels apart). */
export function isSystemOwnedLabel(name: string, prefix: string): boolean {
  return name === prefix.replace(/\/$/, "") || name.startsWith(prefix);
}

export function ensureAndVerifyLabels(provider: MailProvider, c: QMConfig) {
  return provider.ensureLabels(requiredLabels(c));
}
