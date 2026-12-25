# Construction Spec & Vertical-Slice Task Graph Template (v2.0)

```markdown
# <Feature / Refactor Title> — Technical & Product Construction Spec (v1)

- **Date**: YYYY-MM-DD
- **Baseline**: Branch `<branch>` @ `<commit-sha>`
- **Glossary / ADRs**: `Docs/GLOSSARY.md`
- **Status**: Ready for Audit (`/agy-codereview`) | Approved for `/agy-dev`

---

## 1. Problem Statement, User Value & Success Outcomes
- **Problem**: <User, product, or operational pain point>
- **Target Outcome**: <Observable end-to-end behavior & measurable acceptance bar>
- **Core Scenarios**:
  1. As `<actor/role>`, when `<trigger>`, system `<behavior>` so that `<outcome>`.

## 2. Current-State Code Evidence & Architecture Design
- **Current Flow** (exact `file:line` references): ...
- **State Flow & Parallel-Entry `grep` Baseline**:
  - Producers / Writers: `<exact file:line list>`
  - Consumers / Readers / Cron / Exports: `<exact file:line list>`
- **Proposed Architecture, Data Model & Contract Impact** (Schema, Triggers, OpenAPI, Lock DAG, Idempotency, Cache, Ledger/Decimal Precision): ...

## 3. Product Usability, UX & Failure-Mode Matrix
| Dimension | Design & Edge-Case Behavior |
| :--- | :--- |
| **Empty / Loading / Error / Retry** | <Distinguish empty DB vs empty filter vs error; preserve form input & unlock UI on failure> |
| **URL Query / Filter & Entity-Switch Reset** | <Query param persistence; state/ref reset on `id` change> |
| **Forward & Reverse Lifecycle Symmetry** | <Enable/disable, bind/unbind, archive/restore without activation deadlocks> |
| **Cross-View / Timezone / Export Parity** | <Preview vs settlement vs list vs CSV export consistency> |
| **Actor / Role / Tenant Isolation** | <JWT user vs API Key (`userId=null`) vs Admin/Ops fail-closed rules> |

## 4. Pre-Agreed Testing Seams
| Seam Target | Interface Boundary | Behaviors & Traps Locked | Verification Mode |
| :--- | :--- | :--- | :--- |
| `<Module / Endpoint>` | `<Public method / HTTP route / SQL trigger>` | `<Happy path + parallel entry + FMEA edge case>` | `Red->Green TDD` / `PG Sandbox` / `Playwright` |

## 5. Tracer-Bullet Vertical-Slice DAG (or Expand-Contract Graph)
| Slice ID | End-to-End Behavior | Blocked by | Touched File Domain | Seam Test & DoD | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **S00** | *[Optional]* Schema migration & OpenAPI contract baseline | None | `supabase/migrations/`, `openapi/` | PG `SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` + typegen | `[ ]` |
| **S01** | `<First narrow end-to-end slice>` | S00 | `<explicit paths>` | Failing public seam test -> green + `tsc` clean | `[ ]` |
| **S02** | `<Independent parallel slice>` | S00 | `<disjoint paths>` | Failing public seam test -> green + `tsc` clean | `[ ]` |

## 6. Explicit Non-Goals (Scope Guard)
- <Items consciously excluded to prevent scope creep>

## 7. Rollout Compatibility & Fast Rollback Plan
- **Rolling Deploy (`v_old` + `v_new`) Compatibility**: ...
- **Fast Rollback Steps**: ...
```
