# Security policy

## Reporting a vulnerability

Use the private GitHub Security Advisory form at [Report a vulnerability](https://github.com/draarivpatel-ui/ssa-wasm-forge/security/advisories/new). Do not open a public issue, pull request or discussion with exploit details.

Never include a live secret, token, cookie, private key, victim hostname or proprietary payload in a report. Use synthetic values and redacted transcripts.

## Supported versions

| Version | Status |
| --- | --- |
| latest `main` | Supported |

Security fixes are applied to the latest state of the default branch.

## Scope

This policy covers the static SSA Wasm Forge browser application, including compiler input handling, SSA verification, optimization passes, WebAssembly emission, URL state, compile reports, proof exports and browser rendering.

In scope:

- A cross-site scripting or HTML injection path through source text, compiler diagnostics, graph labels, URL state, imported text or report output.
- A URL-state decoder or serialization flaw that bypasses validation, corrupts another compiler state, or executes attacker-controlled code.
- A WebAssembly emission or validation flaw that permits unsafe behavior outside the documented i32 compiler semantics.
- A JSON, WAT or binary export flaw that makes generated output execute a script or unintended code when opened or processed.
- A browser storage or offline-serving flaw that leaks sensitive user input or serves attacker-controlled application code across an update.

Out of scope:

- Browser vulnerabilities, WebAssembly engine vulnerabilities, operating system compromise or physical access to the machine.
- Damage caused by modified copies of the static application that do not come from this repository.
- Documented compiler-language limitations, unless a report shows a specific validation, verification or output integrity failure.

## Coordinated disclosure

- Acknowledgment: within 3 business days.
- Initial triage: within 14 calendar days.
- Fix or mitigation target: within 90 calendar days for confirmed reports.
- Coordinated public disclosure: up to 90 days by default, adjusted by mutual agreement when exploitation or user risk requires a different date.
