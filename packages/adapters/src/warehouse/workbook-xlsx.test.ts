import ExcelJS from "exceljs";
import { expect, it } from "vitest";
import { buildVerifiedXlsxWorkbook, buildXlsxWorkbook } from "./workbook-xlsx.js";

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

it("flags repeated non-zero constant numeric columns across 3+ rows while ignoring varying data or zeros", async () => {
  const { verification } = await buildVerifiedXlsxWorkbook("demo", [
    {
      name: "Angles",
      rows: [
        { angle: "A", spend: 100, ltv: 435, zeroCol: 0 },
        { angle: "B", spend: 250, ltv: 435, zeroCol: 0 },
        { angle: "C", spend: 400, ltv: 435, zeroCol: 0 },
      ],
    },
  ]);
  expect(verification.constantNumericColumns).toEqual([
    { sheet: "Angles", column: "ltv", value: 435 },
  ]);
});

it("rejects object cells and partial totals", async () => {
  for (const value of [{ formula: "1+2" }, null]) {
    await expect(
      buildXlsxWorkbook("demo", [{ name: "One", rows: [{ n: value }], sum_columns: ["n"] }]),
    ).rejects.toThrow();
  }
});

it("labels column A as Total and aligns SUM formulas under each totalled column", async () => {
  const bytes = await buildXlsxWorkbook("demo", [
    {
      name: "Angles",
      rows: [
        { Angle: "A", Month: "April", Spend: 100, Signups: 2 },
        { Angle: "B", Month: "April", Spend: 210, Signups: 3 },
      ],
      sum_columns: ["Spend", "Signups"],
    },
  ]);
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(Uint8Array.from(bytes).buffer);
  const sheet = book.worksheets[0]!;
  expect(sheet.getCell("A4").value).toBe("Total");
  expect(sheet.getCell("C4").value).toEqual({ formula: "SUM(C2:C3)", result: 310 });
  expect(sheet.getCell("D4").value).toEqual({ formula: "SUM(D2:D3)", result: 5 });
});
