# SSA Wasm Forge

A zero-dependency browser workbench that lowers a small i32 language to SSA
form, optimizes it, and emits a real WebAssembly module you can download and
run. Every compiled function is checked by running it in two engines: the
built-in SSA interpreter and the browser's own WebAssembly runtime, with the
results compared on screen.

**Live demo:** [https://aariv.me/ssa-wasm-forge/](https://aariv.me/ssa-wasm-forge/)

## The pipeline

1. **Lexer and parser** turn the source into an AST. The language has `let`,
   assignment, `if` / `else`, `while`, `return`, function calls, arithmetic,
   comparisons, bitwise and logical operators, and `export` markers.
2. **CFG builder** lowers the AST to basic blocks of three-address
   instructions with explicit terminators.
3. **SSA construction** computes dominators, immediate dominators and
   dominance frontiers, places phi functions at iterated frontiers, and
   renames variables to versioned names (`x_1`, `x_2`, ...). A verifier
   checks every use is dominated by its definition and every phi argument
   comes from a real predecessor.
4. **Optimization** runs constant propagation and folding, copy propagation
   (every `mov` is aliased away), and dead code elimination. Statistics are
   shown under the Optimized tab.
5. **Emission** lowers the optimized SSA to a WebAssembly binary: LEB128
   integers, deduplicated type section, export section, and a code section
   where structured control flow maps to `block`, `loop`, `if`/`else`, `br`
   and `br_if`. Phi nodes become parallel copies at the end of each
   predecessor arm. A WAT rendering of the same code is shown beside the hex
   dump.

## The studio

- Seven stage views: CFG, SSA, Optimized, WAT, and Binary hex dump, all
  keyboard navigable.
- The run panel evaluates any exported function in both engines and reports
  whether the results match.
- A verify badge continuously replays a fixed grid of inputs through both
  engines after every compile.
- Six presets cover folding, join phis, loop phis, recursion, Euclid's gcd,
  and nested branches.
- Exports: `module.wasm`, `module.wat`, and a JSON compile report.

## Language notes

- All values are i32. Functions return i32; falling off the end returns 0.
- `let x` without an initializer defines x as 0. A variable first defined
  inside a loop body reads as 0 on the pre-loop edge, matching wasm local
  semantics.
- `/` and `%` trap on a zero divisor; `INT_MIN / -1` traps too, while
  `INT_MIN % -1` evaluates to 0, matching the WebAssembly spec.
- `&&` and `||` normalize operands before combining so results are always
  0 or 1, never a bitwise mask.
- Single-key shortcuts can be toggled off (WCAG 2.1.4) and focus is always
  visible (WCAG 2.4.7). The page runs fully offline under a strict CSP.

## Tests

```
npm test
```

`node --test` over the `test/` directory: lexer, parser, CFG, dominators,
phi placement, SSA verification, optimization passes, LEB128 and binary
emission, `WebAssembly.validate`, differential IR-vs-wasm runs, a DOM
harness that boots the real page, and hygiene checks.
