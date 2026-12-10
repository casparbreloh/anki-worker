declare module "*.wasm" {
  const wasm: WebAssembly.Module;
  export default wasm;
}
declare module "*?url&inline" {
  const url: string;
  export default url;
}
