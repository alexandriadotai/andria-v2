import type { RunActivityRow } from "@alexandria/contracts";
import type { ActivityListFilters } from "@alexandria/core/activity-filters";
import {
  filterActivityRuns as filterRuns,
  runMatchesActivityFilters as matchesFilters,
} from "@alexandria/core/activity-filters";
import { activityPreview } from "@alexandria/i18n/activity";

export type { ActivityListFilters, ActivityStatusFilter } from "@alexandria/core/activity-filters";
export {
  activityFiltersActive,
  clearActivityFilterField,
  emptyActivityFilters,
} from "@alexandria/core/activity-filters";

export function runMatchesActivityFilters(run: RunActivityRow, filters: ActivityListFilters) {
  return matchesFilters(run, filters, activityPreview);
}

export function filterActivityRuns(runs: RunActivityRow[], filters: ActivityListFilters) {
  return filterRuns(runs, filters, activityPreview);
}
