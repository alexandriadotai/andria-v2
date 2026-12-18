export const message =
  "Do not hand-style a raw <label> for form fields in the web app. Use Field and FieldLabel from @alexandria/ui-web so form rhythm and alignment stay consistent.";

export const include = ["apps/web/src/**/*.{ts,tsx}"];

export const exclude = ["**/*.{test,spec}.*"];

export const pattern = /<label[\s>]/g;
