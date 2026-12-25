# Live Domain Glossary & Sparse ADR Specification

## 1. Directory Placement Rule

Respect the repository's `AGENTS.md` directory hygiene first:
- If root-level design docs are forbidden (e.g., repos using centralized `Docs/`), place the glossary at `Docs/GLOSSARY.md` (organized into `## Context: <Bounded Context>` sections) and ADRs at `Docs/adr/NNNN-<kebab-title>.md`.
- Otherwise, use `GLOSSARY.md` (or `docs/GLOSSARY.md`) and `docs/adr/NNNN-<kebab-title>.md`.
- Create files lazily only when the first canonical term or qualifying ADR is confirmed. Never overwrite existing ADRs unless superseding status (`Superseded by ADR-NNNN`).

## 2. `GLOSSARY.md` Purity Rules

`GLOSSARY.md` defines the **ubiquitous domain language** shared between humans and agents:
- **Zero implementation noise**: No file paths, TypeScript types, SQL column types, or framework class names. It is a domain dictionary, never a technical spec or scratchpad.
- **Disambiguate synonyms & overloaded words**: Explicitly note banned/ambiguous aliases (`Avoid: ...`) and contrast adjacent concepts.

### Entry Template

```markdown
## Context: <Bounded Context Name>

- **<Canonical Term>**: <1–3 sentence domain definition from the business/system perspective, including key invariants.> _Distinct from_: **<Adjacent Term>**. _Avoid_: `<ambiguous slang>`.
```

## 3. High-Bar ADR Filter & Template

Only propose writing an ADR when **ALL THREE** criteria hold:
1. **Hard to reverse**: Changing minds later carries significant migration or contract cost.
2. **Surprising without context**: A future engineer or agent would reasonably try the rejected alternative and wonder why it wasn't used.
3. **Genuine trade-off**: Real alternatives existed and one won for specific domain/system constraints.

### `NNNN-<slug>.md` Template

```markdown
# ADR-NNNN: <Short Decision Title>

- **Date**: YYYY-MM-DD
- **Status**: Accepted | Superseded by ADR-MMMM

## Context
<What forces, invariants, or constraints made this decision necessary?>

## Considered Alternatives
1. **<Option A (Chosen)>**: <Pros / Cons>
2. **<Option B (Rejected)>**: <Why rejected — specific failure mode or cost>

## Decision
<Clear statement of the binding architectural rule.>

## Consequences
<What becomes easier, what becomes constrained, and what invariants future changes must preserve.>
```
