import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { buildXlsxWorkbook } from "./workbook-xlsx.js";

it("round trips typed cells, literal formulas, missing data and additive totals", async () => {
  const bytes = await buildXlsxWorkbook("demo", [
    {
      name: "Summary",
      rows: [
        { amount: 20, label: "=external()", ltv: null },
        { amount: 35, label: "second", ltv: null },
      ],
      sum_columns: ["amount"],
    },
    { name: "Detail", summary: { orders: 2 } },
  ]);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  expect(book.worksheets.map((s) => s.name)).toEqual(["Summary", "Detail"]);
  const sheet = book.worksheets[0]!;
  expect(sheet.getCell("A4").value).toEqual({ formula: "SUM(A2:A3)", result: 55 });
  expect(sheet.getCell("B2").value).toBe("=external()");
  expect(sheet.getCell("C2").value).toBeNull();
  expect(book.worksheets[1]!.getCell("A2").value).toBe(2);
});

it("rejects object cells and partial totals", async () => {
  for (const value of [{ formula: "1+2" }, null]) {
    await expect(
      buildXlsxWorkbook("demo", [{ name: "One", rows: [{ n: value }], sum_columns: ["n"] }]),
    ).rejects.toThrow();
  }
});
