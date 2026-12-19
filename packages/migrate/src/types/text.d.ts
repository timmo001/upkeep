/** The switch's landing bundles `spec/automations.md` as text, so the compiled binary carries the catalogue. */
declare module "*.md" {
  const text: string;
  export default text;
}
