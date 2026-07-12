// The contracts tsconfig uses classic `moduleResolution: "node"`, which
// cannot see the `exports`-map subpath `@ardrive/turbo-sdk/node`. Node itself
// resolves the subpath fine at runtime (`require` → lib/cjs/node); this shim
// only points the type checker at the same declarations the subpath maps to.
declare module "@ardrive/turbo-sdk/node" {
  export * from "@ardrive/turbo-sdk/lib/types/node/index";
}
