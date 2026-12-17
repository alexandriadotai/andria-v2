import type { ModelCatalogEntry, ModelCredential } from "@alexandria/contracts";
import type { ConnectedModelChoice } from "@alexandria/core";
import { connectedModelChoices } from "@alexandria/core";
import { localizeModelEntry } from "@alexandria/i18n/model-provider";

export { modelOptionKey, parseModelOptionKey } from "@alexandria/core";

/** The models the connected credentials can run, as one list for a picker. */
export function connectedModelOptions(
  credentials: ModelCredential[],
  catalog: ModelCatalogEntry[],
): ConnectedModelChoice[] {
  return connectedModelChoices(credentials, catalog.map(localizeModelEntry));
}
