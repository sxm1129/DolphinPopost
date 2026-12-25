# Deep-Module Vocabulary & `Design-It-Twice` Protocol

Grounded in John Ousterhout's *A Philosophy of Software Design* and Michael Feathers' *Working Effectively with Legacy Code*.

## 1. The 7 Canonical Architecture Primitives

Use these exact terms (avoid vague substitutes like "component", "helper", or "boundary"):

1. **Module**: Any unit with an interface and an implementation (a function, class, NestJS domain module, or cross-package slice).
2. **Interface**: Everything a caller must know to use the module safely — type signatures, invariants, ordering constraints, error modes, and side effects.
3. **Depth**: Leverage at the interface — how much complex behavior a caller (or test) gets per unit of interface complexity they must learn.
   - **Deep Module** = Small, simple Interface + Rich, hidden Implementation.
   - **Shallow Module** = Wide, leaky Interface + Thin pass-through Implementation.
4. **Seam**: The exact point where behavior can be observed or substituted without editing the caller; the location where an Interface sits.
5. **Adapter**: A concrete implementation satisfying an Interface at a Seam (e.g., `PostgresLedgerRepo` vs `InMemoryLedgerFake`). *Rule: One adapter = hypothetical seam; two real adapters = justified seam. Never add abstract interfaces for 1:1 pass-through classes with no second adapter.*
6. **Leverage**: What callers gain from Depth (1 deep implementation serves N callers and M seam tests).
7. **Locality**: What maintainers gain from Depth (a domain rule change edits 1 module instead of shotgun-surgery across 8 files).

## 2. Diagnostic Tests

- **The Deletion Test**: Imagine deleting the suspect module and inlining it. If total complexity drops, it was a shallow middle-man — collapse it. If complexity explodes across N callers, it has real Depth.
- **The Seam Test-Surface Rule**: Callers and tests should cross the **exact same Seam**. If testing requires mocking 5 internal collaborators or reading private fields, the module seam is in the wrong place.

## 3. `Design-It-Twice` Parallel Subagent Prompt Pattern

Nobody's first interface design is optimal. For any significant deepening:
- **Subagent 1 Brief**: *"Design the narrowest possible caller interface for `<Module>` optimizing for zero caller configuration and maximum hidden orchestration. Show exact TypeScript signatures, invariants, and 1 caller example. Under 250 words."*
- **Subagent 2 Brief**: *"Design a radically different interface for `<Module>` optimizing for pure data transformation / explicit state representation with zero hidden I/O side effects. Show exact TypeScript signatures, invariants, and 1 caller example. Under 250 words."*
- Synthesize the best elements (or pick the clear winner) before writing code.
