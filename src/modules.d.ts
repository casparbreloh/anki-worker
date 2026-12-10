declare module "*.wasm" {
  const wasm: WebAssembly.Module;
  export default wasm;
}
declare module "sql.js/dist/sql-wasm-browser.js" {
  import init from "sql.js";
  export default init;
}
