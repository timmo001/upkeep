/**
 * Files Shepherd imports as text or as a path, which Bun reads and embeds in
 * the compiled worker: the fixing skill and sem-jiff's WebAssembly grammars.
 */
declare module "*.md" {
  const text: string;

  export default text;
}

declare module "*.wasm" {
  const path: string;

  export default path;
}
