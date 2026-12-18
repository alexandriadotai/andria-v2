import { z } from "zod";
import { queryBrandWarehouseSql } from "./brand-warehouse.js";

const scalar = z.union([z.string().max(32767), z.number().finite(), z.boolean(), z.null()]);
const sheetSchema = z
  .object({
    name: z.string().trim().min(1).max(31),
    summary: z.record(z.string(), scalar).optional(),
    rows: z.array(z.record(z.string(), scalar)).min(1).max(1000).optional(),
    sql: z.string().trim().min(1).optional(),
    sum_columns: z.array(z.string()).default([]),
  })
  .refine(
    (sheet) => [sheet.rows, sheet.summary, sheet.sql].filter(Boolean).length === 1,
    "Choose exactly one of summary, rows or SQL per sheet",
  );
const sheetsSchema = z.array(sheetSchema).min(1).max(12);

export interface WorkbookVerification {
  sheetCount: number;
  totalRows: number;
  blankColumns: Array<{ sheet: string; column: string }>;
  constantNumericColumns: Array<{ sheet: string; column: string; value: number }>;
}

export async function buildVerifiedXlsxWorkbook(
  spaceId: string,
  input: unknown,
  secrets: readonly string[] = [],
): Promise<{ bytes: Buffer; verification: WorkbookVerification }> {
  const sheets = sheetsSchema.parse(input);
  const { default: ExcelJS } = await import("exceljs");
  const book = new ExcelJS.Workbook();
  let cells = 0;
  let totalRows = 0;
  const blankColumns: Array<{ sheet: string; column: string }> = [];
  const constantNumericColumns: Array<{ sheet: string; column: string; value: number }> = [];
  for (const spec of sheets) {
    const result = spec.sql
      ? await queryBrandWarehouseSql({ spaceId, sql: spec.sql, limit: 1000 })
      : undefined;
    if (result?.truncated)
      throw new Error("Sheet exceeds 1000 rows. Split it into ranges or aggregate.");
    const rows = result?.rows ?? spec.rows ?? (spec.summary ? [spec.summary] : []);
    totalRows += rows.length;
    const keys = result?.columns ?? [...new Set(rows.flatMap((row) => Object.keys(row)))];
    cells += keys.length * (1 + rows.length);
    if (!keys.length || keys.length > 128 || cells > 120000)
      throw new Error("Use 1–128 columns per sheet and at most 120000 cells.");
    if (spec.sum_columns.some((key) => !keys.includes(key)))
      throw new Error("Unknown total column.");
    const sheet = book.addWorksheet(spec.name, { views: [{ state: "frozen", ySplit: 1 }] });
    sheet.addRow(keys);
    const header = sheet.getRow(1);
    header.font = { bold: true, color: { argb: "FFFFFFFF" } };
    header.fill = { type: "pattern", pattern: "solid", fgColor: { argb: "FF173653" } };
    for (const row of rows) {
      // Cells from tools or SQL stay literal, including strings starting with '='.
      const values = keys.map((key) => (Object.hasOwn(row, key) ? scalar.parse(row[key]) : null));
      sheet.addRow(values);
    }
    sheet.autoFilter = {
      from: { row: 1, column: 1 },
      to: { row: rows.length + 1, column: keys.length },
    };
    const hasTotals = spec.sum_columns.length > 0;
    if (hasTotals && keys[0] && !spec.sum_columns.includes(keys[0])) {
      const labelCell = sheet.getCell(rows.length + 2, 1);
      labelCell.value = "Total";
      labelCell.font = { bold: true };
    }
    keys.forEach((key, i) => {
      const allBlank =
        rows.length > 0 &&
        rows.every((row) => {
          if (!Object.hasOwn(row, key)) return true;
          const value = row[key];
          return (
            value === null ||
            value === undefined ||
            (typeof value === "string" && value.trim() === "")
          );
        });
      if (allBlank) blankColumns.push({ sheet: spec.name, column: key });
      if (rows.length >= 3) {
        const first = rows[0]?.[key];
        if (
          typeof first === "number" &&
          first !== 0 &&
          rows.every((row) => Object.hasOwn(row, key) && row[key] === first)
        ) {
          constantNumericColumns.push({ sheet: spec.name, column: key, value: first });
        }
      }
      const column = sheet.getColumn(i + 1);
      const lengths = column.values.slice(1).map((value) => String(value ?? "").length + 3);
      column.width = Math.min(60, Math.max(14, ...lengths));
      if (!spec.sum_columns.includes(key)) return;
      const values = rows.map((row) => row[key]);
      if (!values.length || !values.every((v) => typeof v === "number"))
        throw new Error("Only complete numeric columns can be totalled.");
      const cell = sheet.getCell(rows.length + 2, i + 1);
      cell.value = {
        formula: "SUM(" + column.letter + "2:" + column.letter + (rows.length + 1) + ")",
        result: values.reduce((sum, v) => sum + v, 0),
      };
      cell.font = { bold: true };
    });
    const content = JSON.stringify([spec.name, keys, rows]);
    if (secrets.some((secret) => secret && content.includes(secret)))
      throw new Error("Cannot attach confidential values.");
  }
  const bytes = Buffer.from(await book.xlsx.writeBuffer());
  return {
    bytes,
    verification: {
      sheetCount: sheets.length,
      totalRows,
      blankColumns,
      constantNumericColumns,
    },
  };
}

export async function buildXlsxWorkbook(
  spaceId: string,
  input: unknown,
  secrets: readonly string[] = [],
) {
  const { bytes } = await buildVerifiedXlsxWorkbook(spaceId, input, secrets);
  return bytes;
}
