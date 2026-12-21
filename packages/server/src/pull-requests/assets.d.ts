/** sem-jiff's WebAssembly grammars, which Bun embeds in the compiled binary and imports as a path. */
declare module "*.wasm" {
  const path: string;

  export default path;
}
