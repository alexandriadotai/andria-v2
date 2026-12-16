/**
 * Eval-D: System-level Data Plane Integrity Gate.
 *
 * Verifies that raw connector syncs are lossless and population-complete
 * before any semantic enrichment or analytical query trusts the warehouse.
 */

export interface DataPlaneIntegrityInput {
  accountSpend: number;
  adLevelSpend: number;
  adRowCount: number;
  adActionsCount: number;
  rawCreativesFetched: number;
  spendingAdsCount: number;
  pagesFetched: number;
}

export interface DataPlaneIntegrityReport {
  passed: boolean;
  spendCoverageRatio: number;
  rawCreativePayloadRate: number;
  accountSpend: number;
  adLevelSpend: number;
  adRowCount: number;
  adActionsCount: number;
  pagesFetched: number;
  hardFails: string[];
}

export function evaluateDataPlaneIntegrity(
  input: DataPlaneIntegrityInput,
): DataPlaneIntegrityReport {
  const spendCoverageRatio =
    input.accountSpend > 0
      ? Math.round((input.adLevelSpend / input.accountSpend) * 1000) / 1000
      : 1;
  const rawCreativePayloadRate =
    input.spendingAdsCount > 0
      ? Math.round((input.rawCreativesFetched / input.spendingAdsCount) * 1000) / 1000
      : 0;

  const hardFails: string[] = [];
  if (input.accountSpend > 0 && spendCoverageRatio < 0.95) {
    hardFails.push(
      "Ad-level spend coverage is " +
        (spendCoverageRatio * 100).toFixed(1) +
        "% ($" +
        input.adLevelSpend.toFixed(2) +
        " / $" +
        input.accountSpend.toFixed(2) +
        ") — below 95% completeness gate.",
    );
  }
  if (input.accountSpend > 0 && input.adActionsCount === 0) {
    hardFails.push("Zero raw ad_actions rows stored despite positive account spend.");
  }

  return {
    passed: hardFails.length === 0,
    spendCoverageRatio,
    rawCreativePayloadRate,
    accountSpend: Math.round(input.accountSpend * 100) / 100,
    adLevelSpend: Math.round(input.adLevelSpend * 100) / 100,
    adRowCount: input.adRowCount,
    adActionsCount: input.adActionsCount,
    pagesFetched: input.pagesFetched,
    hardFails,
  };
}
