/** Markdown imported as text, which Bun inlines into the build. */
declare module "*.md" {
  const text: string;
  export default text;
}
