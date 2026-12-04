# SSA Wasm Forge Devpost Submission

## Tagline

A transparent SSA-to-WebAssembly compiler workbench that makes optimization correctness inspectable instead of assumed.

## Links

- Live demo: https://aariv.xyz/ssa-wasm-forge/
- Source code: https://github.com/draarivpatel-ui/ssa-wasm-forge
- Narrated demo video: [demo/ssa-wasm-forge-demo.mp4](demo/ssa-wasm-forge-demo.mp4)
- Captured verification proof: [demo/test-proof.txt](demo/test-proof.txt)
- Demo reproduction notes: [demo/SCRIPT.md](demo/SCRIPT.md)

## Problem

Compiler optimizations are easy to write but hard to trust: a pass can reorder, fold, merge, or delete code in a way that changes trap behavior or final results while still looking plausible in a listing.

## Solution

SSA Wasm Forge frames compiler correctness as differential SSA-to-Wasm verification. The workbench lowers a small i32 language through a control-flow graph and verified SSA form, runs individually toggleable optimization passes, emits a real WebAssembly binary, instantiates that binary in the browser, and compares O0, O1, and O2 results against the SSA interpreter on a fixed input grid.

The key evidence is visible rather than hidden in a test log. Judges can inspect the CFG, SSA dominance relationships, per-pass before-and-after IR, phi edge copies, WAT, binary bytes, optimization savings, and the verification matrix in one offline page.

## What judges should notice

1. SSA construction is not a cosmetic intermediate printout: the verifier checks definition-use dominance and phi predecessor structure.
2. Optimization passes are independently toggleable, with exact instruction-count and byte-size savings measured against the unoptimized baseline.
3. Trap-sensitive rules are explicit, including division, remainder, eager logical operators, and guard-sensitive simplification.
4. The emitted artifact is a real `.wasm` module, not a simulation of one; the browser instantiates it and compares behavior across optimization levels.
5. The repository commits the narrated video, captions, capture script, proof card, and captured proof text so the demo evidence can be audited and reproduced locally.

## One-click judge demo

The top of the page states the problem in one sentence next to a Run 30s Judge Demo button. One click compiles all six example programs at O2 through the real pipeline, waits for each cross-level verifier matrix, and steps through the stage views while a live proof card fills with real totals: programs compiled, instructions and WebAssembly bytes removed, WebAssembly runs checked across O0, O1 and O2, and mismatches. When the tour ends it restores the source and pass selection that were on screen before it started. No total is preset; each is summed from compile results and verifier rows produced during the tour, so a failing optimization level would show up as a mismatch instead of a pass.

## 60-second judge demo script

1. Open the live demo and press Run 30s Judge Demo. Let it run and read the totals on the live proof card when it finishes.
2. Load the GCD preset. Compile it and run the dual-engine check.
3. Toggle optimization passes and switch among O0, O1, and O2 while pointing to the savings bar.
4. Open the Passes view and show one before-and-after IR diff.
5. Open Graph, select a phi-bearing block, and show predecessors, dominance data, and lowered edge copies.
6. Open WAT and Binary to connect the readable output with the emitted bytes.
7. Open Verify and re-run the O0/O1/O2 matrix. Finish by opening the committed video and captured proof artifact in the repository.

## Verification story

The test suite covers the lexer, parser, CFG construction, dominator analysis, SSA verification, individual optimization passes, trap-safety cases, graph rendering data, report determinism, browser behavior, static integrity, and real WebAssembly execution. The README states the current Node-version-specific result instead of blurring portability claims.

## AI assistance disclosure

AI assistance was used to help draft implementation, test, documentation, and demo artifacts. The author directed the design, reviewed the result, and remains responsible for the submitted artifact and its correctness claims.
