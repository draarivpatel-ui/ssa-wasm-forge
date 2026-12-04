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

## 60-second judge demo script

1. Open the live demo and load the GCD preset. Compile it and run the dual-engine check.
2. Toggle optimization passes and switch among O0, O1, and O2 while pointing to the savings bar.
3. Open the Passes view and show one before-and-after IR diff.
4. Open Graph, select a phi-bearing block, and show predecessors, dominance data, and lowered edge copies.
5. Open WAT and Binary to connect the readable output with the emitted bytes.
6. Open Verify and re-run the O0/O1/O2 matrix. Finish by opening the committed video and captured proof artifact in the repository.

## Verification story

The test suite covers the lexer, parser, CFG construction, dominator analysis, SSA verification, individual optimization passes, trap-safety cases, graph rendering data, report determinism, browser behavior, static integrity, and real WebAssembly execution. The README states the current Node-version-specific result instead of blurring portability claims.

## AI assistance disclosure

AI assistance was used to help draft implementation, test, documentation, and demo artifacts. The author directed the design, reviewed the result, and remains responsible for the submitted artifact and its correctness claims.
