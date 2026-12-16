import { z } from "zod";

const label = z.string().trim().min(1).max(120);
const numbers = z.array(z.number()).min(1).max(100);
const series = z.strictObject({
  label,
  data: numbers,
  type: z.enum(["bar", "line"]).optional(),
  yAxisID: z.enum(["y", "y1"]).optional(),
});
const axis = { title: label, subtitle: label.optional(), unit: label.optional() };
const categories = {
  ...axis,
  labels: z.array(label).min(1).max(100),
  targetValue: z.number().optional(),
  targetLabel: label.optional(),
  partialDayIndex: z.number().int().nonnegative().optional(),
  annotations: z
    .array(z.strictObject({ label, dateOrIndex: z.union([label, z.number().int().nonnegative()]) }))
    .max(10)
    .optional(),
};
export const ReplyChartSchema = z
  .union([
    z.strictObject({
      ...categories,
      type: z.enum(["bar", "horizontalBar", "line", "waterfall", "funnel", "doughnut"]),
      values: numbers,
    }),
    z.strictObject({
      ...categories,
      type: z.enum(["bar", "line", "combo", "stackedBar"]),
      secondaryUnit: label.optional(),
      datasets: z.array(series).min(1).max(6),
    }),
    z.strictObject({
      ...axis,
      type: z.literal("scatter"),
      xLabel: label.optional(),
      yLabel: label.optional(),
      xUnit: label.optional(),
      points: z
        .array(z.strictObject({ label, x: z.number(), y: z.number() }))
        .min(1)
        .max(100),
    }),
  ])
  .refine(
    (chart) =>
      chart.type === "scatter" ||
      ((chart.partialDayIndex ?? 0) < chart.labels.length &&
        ("values" in chart ? [chart.values] : chart.datasets.map((d) => d.data)).every(
          (values) => values.length === chart.labels.length,
        )),
    "Every series must match the labels and the partial day must be in range.",
  );
const short = z.string().trim().min(1).max(60);
export const ReplyActionsSchema = z
  .strictObject({
    actions: z
      .array(
        z.strictObject({
          id: z.string().regex(/^[a-zA-Z0-9_-]{1,32}$/),
          label: short,
          entity: short,
          impact: short,
          kind: z.enum(["pause", "scale", "fix", "investigate"]),
        }),
      )
      .max(2)
      .optional(),
    routine: z
      .strictObject({
        label: short.optional(),
        cadence: short,
        prompt: z.string().trim().min(1).max(140),
      })
      .optional(),
  })
  .refine(
    ({ actions = [], routine }) =>
      (actions.length > 0 || !!routine) &&
      new Set(actions.map((a) => a.id)).size === actions.length,
    "Provide distinct action IDs or a routine.",
  );
export const ReplyPresentationSchema = z.strictObject({
  chart: ReplyChartSchema.optional(),
  buttons: ReplyActionsSchema.optional(),
});
export type ReplyPresentation = z.infer<typeof ReplyPresentationSchema>;
