import { iconRoles } from "@alexandria/ui-tokens/icons";
import dynamicIconImports from "lucide-react/dynamicIconImports";
import { expect, it } from "vitest";

it("can resolve every web icon role in the installed Lucide catalog", () => {
  const missing = Object.values(iconRoles).filter(({ lucide }) => !(lucide in dynamicIconImports));
  expect(missing).toEqual([]);
});
