# Wayfinder Decision Map Template (Multi-Session Foggy Initiatives)

Use Wayfinder ONLY when an initiative is too large and uncertain to spec in one session. Wayfinder produces **decisions, not production code**.

Save as `Docs/wayfinder-<topic>-<YYYYMMDD>-v1.md` (increment `-v2` on major structural revisions; update ticket status in-place as individual decisions resolve, or sync to GitHub/Linear issues if the project configures an external tracker).

## Map Structure

```markdown
# Wayfinder Map: <Initiative Name>

- **Created**: YYYY-MM-DD
- **Status**: Charting | In Progress | Ready for Spec Synthesis (`/agy-design` Step 4)

## Destination
<1–2 sentences defining what "clear route achieved" looks like — e.g., a buildable spec for X.>

## Standing Notes & Constraints
- Domain glossary: `Docs/GLOSSARY.md`
- Applicable project gates: `<e.g. dlp-change-design>`

## Decisions So Far (Index Only)
- [x] **D01 — <Decision Title>**: <One-line gist of the settled answer and link to ADR/prototype if any.>

## Open Decision Tickets (Work Only Unblocked Frontier, 1 HITL Ticket / Session)
- [ ] **D02 — [Grilling | Research | Prototype | Task] <Sharp Question Title>**
  - **Blocked by**: None (Frontier)
  - **Question**: <Exact decision or primary-source fact to resolve cleanly in one focused pass.>
- [ ] **D03 — [Grilling] <Dependent Question Title>**
  - **Blocked by**: D02
  - **Question**: <Question unlocked once D02 settles.>

## Not Yet Specified (In-Scope Fog of War)
- <Coarse areas known to lie on the path to Destination, not yet sharp enough to phrase as a ticket. Graduate into Open Decision Tickets as frontier answers clear the fog.>

## Out of Scope
- <Work explicitly ruled beyond the Destination so future sessions never re-open it.>
```
