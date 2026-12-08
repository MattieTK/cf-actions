// Everything a shard needs at run time, bundled once into the farm Worker (see
// cli/build-harness.mjs) and given to every Dynamic Worker as `harness.js`. Test bundles import
// both `vitest` and the shard entrypoint from it, so they carry only test code.
export * from "./vitest-shim";
export { shardHandler } from "./run-shard";
