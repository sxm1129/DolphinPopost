# Cross-Layer Seam Tracing & Optional Code-Smell Footnotes (v2.10.0)

## Part 1: Dynamic Cross-Layer Seam Tracing (Repository Pack First!)

1. **Use the Mounted Repository Pack's Seams First**:
   - If the repository defines its own seam checklist (for example, `new-api/.agents/skills/code-review/SKILL.md`'s 5 seams across `web/ -> router/middleware/controller -> relay/relaykit/jsplugin -> service/model GORM 3-DB -> billing`, or `DolphinLitePark`'s 6 seams across `UI -> api.ts -> Controller/DTO -> Service -> PG triggers -> L1/L2 cache`), trace **those exact repository seams**!
   - If no repository seam checklist exists, trace the touched call chain end-to-end from **Caller/UI Payload → Router/Auth/Validator → Core Service/Protocol Adaptor → Transaction/DB/Migration → Post-Write Cache/Async Worker**.
2. **Always Cross-Check Untouched Parallel Callers (`callers_path` / `review-<sha>-<hash>.callers.md`)**:
   - Open relevant `[EXTERNAL CALLER]` files via `read_file` to check sibling paths: sync vs streaming (SSE/WebSocket), multi-protocol channel adaptors, task plugins, single vs batch endpoints, and forward write vs reverse refund/restore paths.
   - Verify opposite-side code before reporting any cross-layer mismatch so false positives are eliminated upfront.

---

## Part 2: Fowler Code Smells (Strictly Optional `[Opt]`, Never Mixed with `P0–P2`)

Documented repository rules always override generic smell heuristics (for example, if a repo's `AGENTS.md` forbids extracting single-caller helper functions, NEVER suggest extracting one!). Mention structural cleanups **ONLY** in Section 4 (`Opt`, max 3 high-ROI items) when they materially reduce bug/drift surface; skip anything enforced by formatters/linters.
