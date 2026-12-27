import { buildConfig } from "../src/config/policy";
import { QMConfig } from "../src/core/types";

/** A policy equal to the v1.1 defaults, so engine tests don't depend on deployments/. */
export const TEST_POLICY = {
  labels: [
    { name: "Receipts", archive: false, description: "Purchase receipts, invoices, order/shipping/delivery confirmations, bills." },
    { name: "Newsletters", archive: true, description: "Editorial newsletters and digests the user subscribed to." },
    { name: "Alerts", archive: false, description: "Account, security, service-status or calendar notifications." },
    { name: "Promotions", archive: true, description: "Marketing from companies the user has a relationship with." },
    { name: "Social", archive: true, description: "Notifications from social networks, forums and communities." },
  ],
};

function build(policy: unknown): QMConfig {
  const r = buildConfig(policy);
  if (!r.config) throw new Error(r.problems.join("\n"));
  return r.config;
}

export const TEST_CONFIG: QMConfig = build(TEST_POLICY);

export function configWith(policyOverrides: Record<string, unknown>): QMConfig {
  return build({ ...TEST_POLICY, ...policyOverrides });
}
