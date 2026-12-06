/** A WebAssembly file imported as a file, which Bun embeds in the binary. */
declare module "*.wasm" {
  const path: string;
  export default path;
}
