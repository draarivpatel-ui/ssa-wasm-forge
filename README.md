# SSA Wasm Forge

**Problem in one sentence:** Compiler optimizations are easy to write but
hard to trust, so SSA Wasm Forge treats every emitted WebAssembly module as
evidence that must be differentially checked against the SSA semantics that
produced it.

A zero-dependency browser workbench that lowers a small i32 language to SSA
form, optimizes it, and emits a real WebAssembly module you can download and
run. Every exported function is checked on a fixed sample grid by running it
in two engines: the built-in SSA interpreter and the browser's own WebAssembly
runtime, with the results compared on screen.

**Live demo:** [https://aariv.xyz/ssa-wasm-forge/](https://aariv.xyz/ssa-wasm-forge/)

## Demo and proof artifacts

- [Narrated demo video](demo/ssa-wasm-forge-demo.mp4): committed 1080p
  walkthrough of compilation, optimization, graph inspection, exports, and
  verification.
- [Demo script and reproduction pipeline](demo/SCRIPT.md): exact narration,
  timing, capture, and local reproduction notes.
- [Captured verification proof](demo/test-proof.txt): recorded test-suite
  and audit output shown in the video.
- [On-screen proof card](demo/proof.html): rendered verification evidence
  used by the capture pipeline.
- [Companion captions](demo/ssa-wasm-forge-demo.srt): upload-ready captions
  for the narrated video.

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
4. **Optimization** runs a registry of individually toggleable passes:
   constant propagation and folding, copy propagation (every `mov` is
   aliased away), algebraic simplification (identities, annihilators,
   self-comparisons, safe only where a trap could not be skipped), and a
   dominator-scoped common subexpression elimination that never merges
   calls or hoists a trapping op past a guard. Statistics and per-pass
   before/after IR snapshots are recorded for every pass.
5. **Emission** lowers the optimized SSA to a WebAssembly binary: LEB128
   integers, deduplicated type section, export section, and a code section
   where structured control flow maps to `block`, `loop`, `if`/`else`, `br`
   and `br_if`. Phi nodes become parallel copies at the end of each
   predecessor arm. A WAT rendering of the same code is shown beside the hex
   dump.

## The studio

- Eight stage views: CFG, SSA, Optimized, WAT, Binary hex dump, Passes,
  Graph, and Verify, all keyboard navigable.
- **Pass bar.** Every optimization pass is a labeled toggle; a level
  selector applies O0, O1, O2, or a custom mask. A savings bar reports
  exact instruction-count and emitted `.wasm` byte-size reductions versus
  the unoptimized baseline.
- **Passes tab.** A per-pass before/after IR listing rendered as a line
  diff, one card per pass, so each transformation is inspectable on its
  own.
- **Graph tab.** An SVG control-flow graph per function: clickable basic
  blocks, branch-kind edges, a dominator-tree mode, and phi-bearing block
  markers. Selecting a block shows its predecessors, successors,
  immediate dominator, dominance frontier, its instructions, and the phi
  edge copies lowered to `local.get`/`local.set` byte sequences that point
  into the emitted binary.
- **Verify tab.** A real `WebAssembly.instantiate()` differential matrix:
  the same source compiled at O0, O1 and O2 runs on a fixed input grid in
  the browser engine and every result is compared to the O0 SSA
  interpreter. Rows show run counts, fingerprints and byte sizes.
- The run panel evaluates any exported function in both engines and
  reports whether the results match.
- Six presets cover folding, join phis, loop phis, recursion, Euclid's
  gcd, and nested branches.
- **Run 30s Judge Demo.** One click compiles all six presets at O2, waits
  for each real O0/O1/O2 `WebAssembly.instantiate` verifier matrix, and
  adds up what happened: programs compiled, instructions and wasm bytes
  removed, WebAssembly runs checked, and mismatches. The tour steps
  through the stage views while it runs, then restores the source and
  pass selection that were on screen before it started. Every total is
  summed from compile results and verifier rows produced during the
  tour.
- The URL hash encodes source, pass selection and active tab, so a
  compiler state restores exactly on reload or share.
- Exports: `module.wasm`, `module.wat`, a JSON compile report, and a
  deterministic JSON compilation proof (function table, per-level
  fingerprints, savings and the verify matrix).

## Language notes

- All values are i32. Functions return i32; falling off the end returns 0.
- `let x` without an initializer defines x as 0. A variable first defined
  inside a loop body reads as 0 on the pre-loop edge, matching wasm local
  semantics.
- `/` and `%` trap on a zero divisor; `INT_MIN / -1` traps too, while
  `INT_MIN % -1` evaluates to 0, matching the WebAssembly spec.
- `&&` and `||` normalize operands before combining so results are always
  0 or 1, never a bitwise mask.
- Operator precedence is intentionally custom and not JavaScript or C order:
  unary operators bind first; `*`, `/`, `%`, bitwise operators, `&&`, and `||`
  share one left-associative tier; `+` and `-` are lower; comparisons are lower
  still. For example `1 + 2 && 0` means `1 + (2 && 0)` and evaluates to 1.
- `&&` and `||` are eager, not short-circuiting. Both operands are always
  evaluated, so `0 && (1 / 0)` traps. Parentheses are recommended whenever
  mixing arithmetic, bitwise, and logical operators.
- Single-key shortcuts can be toggled off (WCAG 2.1.4) and focus is always
  visible (WCAG 2.4.7). The page runs fully offline under a strict CSP.

## AI assistance disclosure

AI assistance was used to help draft implementation, test, documentation,
and demo artifacts. The author directed the design, reviewed the result, and
remains responsible for the submitted artifact and its correctness claims.

## Tests

```
npm test
```

`node scripts/run-tests.mjs` passes every `test/*.test.mjs` file explicitly
to Node's test runner. Node 22 or newer is the supported target. The
current suite is **456 tests, all passing** when run on Node 26; no separate
Node 22 portability run is claimed here.
Coverage includes lexer, parser, CFG, dominators, phi placement, SSA
verification, every optimization pass (including trap-safety and
sibling-isolation cases), per-pass traces, the CFG/dominator graph API,
phi edge-copy byte encodings, line diffs, O0/O1/O2 semantic equivalence
on real `WebAssembly.instantiate` runs across recursive, looping and
branching programs, binary-size monotonicity, export determinism, URL
hash recovery, a DOM harness that boots the real page, and hygiene
checks.
