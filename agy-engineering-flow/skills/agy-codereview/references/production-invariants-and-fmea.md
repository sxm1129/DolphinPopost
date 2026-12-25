# Fallback Production Invariants, UX Boundaries & FMEA Reference (v2.10.0)

> **Usage Rule (v2.10.0)**:
> 1. **Repository Domain Pack Always Wins**: When a repository provides `.agents/skills/code-review/SKILL.md`, `*-quality-review/SKILL.md`, or domain rules (such as `.agents/rules/billing.md`), execute **that repository pack's seams, redlines, and severity tiers in full**.
> 2. **Diff-Relevant Subset Only**: Use the items below **only to supplement gaps or when a repository has no domain pack**, selecting **ONLY checks that match the repository's actual stack and touched diff** (e.g., do NOT run UI checks on pure backend diffs, and do NOT apply single-DB trigger rules to GORM multi-DB repos). Never render a boilerplate PASS table of irrelevant items.

---

## Part 1: Diff-Scoped Product & Interaction Boundaries (Only When UI / Config / User API Is Touched)

1. **Multi-Entry Stale Snapshot & Entity-Switch Reset**:
   - If an entity can be edited from multiple drawers/views, verify saving field B from view 1 does not overwrite a newer field A saved in view 2, and switching entity IDs resets local state/locks (`finally` unlock on error).
2. **Empty / Error / Retry & Zero-Config Usability**:
   -Preserve user input and unlock submit controls on error; ensure optional env/whitelist settings do not break main flows when left at default empty values, and clearing a previously set config takes effect immediately.
3. **No "Placebo UI" & Cross-Surface Parity**:
   - Every exposed UI config/toggle must have an active runtime consumer; preview, settlement, list summary, and export must share consistent units, bounds, locales, and timezones.
4. **Forward & Reverse Lifecycle Symmetry**:
   - Enable/disable, bind/unbind, pre-consume/refund, and revoke/restore paths must close cleanly without circular state deadlocks.

---

## Part 2: Stack-Neutral Production Invariants (Apply Relevant Items Only)

1. **AuthN/AuthZ, Tenant/User Isolation & Secret Redaction**:
   - Enforce server-side authorization (OWASP ASVS / Casbin / role guards), fail-closed resource ownership, SSRF protection on credentialed outbound calls, and zero secret/token leakage in logs or 5xx responses.
2. **Transaction Boundaries, Locking & Multi-Replica Safety**:
   - Zero external network I/O or global flush inside DB transactions; acquire row locks in deterministic order using the repo's canonical lock primitive (e.g. `lockForUpdate(tx)` in GORM v2, `FOR UPDATE` DAG in SQL) rather than in-memory `sync.Mutex`/`Map` across multi-replica deployments.
3. **Atomic State Transitions & Idempotency**:
   - Guard state transitions via atomic `WHERE status = expected` CAS or locked checks; ensure retries, webhooks, task polling, and settlement recovery are idempotent without double-charging or double-refunding.
4. **Billing / Financial Safety & Arithmetic Bounds**:
   - Bound every user- or upstream-controlled multiplier (`n`, `max_tokens`, `duration`/`seconds`, batch counts, unsigned `*uint` wraparounds, passthrough `Extra`/`metadata`/multipart fields) before quota/cost math; prevent negative charges, integer overflow, or IEEE-754 float drift.
5. **Streaming, Async Tasks & Disconnect Resilience**:
   - Handle SSE intermediate frames, client aborts, and unknown upstream task submission outcomes safely without leaking reservations or allowing client abort to under-bill completed upstream work.
6. **Database Dialect, Online DDL, Migration Isolation & Rolling-Deploy Compatibility**:
   - Respect the repository's database contract (e.g., SQLite + MySQL + PostgreSQL dialect parity & idempotent startup migrations in multi-DB repos; immutable historical migration checksums & `Expand -> Contract` rolling compatibility in single-DB repos).
   - For online DDL on active production tables: verify `SET LOCAL lock_timeout`, non-blocking index creation (`CONCURRENTLY`), two-step `NOT NULL` constraints, and **manifest isolation** (never sweep unrelated pending migrations into a scoped release).
   - For multi-replica rolling deploys (`v1+v2` coexisting): ensure Redis cache serialization, queue/BullMQ job payloads, DB schema changes, and API response shapes remain backward-compatible during mixed-version windows.
7. **Supply-Chain, Container & Performance Trigger Guards (Only When Touched)**:
   - When touching `package.json`/lockfiles/`go.mod`/`Dockerfile`/`.github/workflows`: verify pinned/trusted base images, non-root runtime user, zero leaked secrets in build args/layers, and no unexpected privilege escalation.
   - When touching hot SQL queries, streaming pipelines, or frontend entry bundles: check for provable N+1 loops, missing indexes on filtered/joined columns, unbounded in-memory stream buffering, or large eager client-bundle imports.
8. **Observability, Alert Dedupe & Client-4xx Suppression (When Touching Error / Dispatch / Alert Paths)**:
   - Verify client/validation 4xx errors (`400`/`403`/`404`) do NOT trigger upstream outage/exhaustion alerts or trip circuit breakers/failover; verify alert dedupe keys are released on delivery failure rather than swallowed, and attempt/error logs preserve structured HTTP status + canonical error codes.
9. **Large-Table Data Backfill & One-Off SQL Repair Playbook (When Writing `snippets/` or Data Migrations)**:
   - Require `SET LOCAL lock_timeout`, chunked/bounded batching on large tables (avoiding long table locks or replication lag), explicit pre-condition and post-condition row-count assertions inside `DO $$ ... $$`, mandatory `BEGIN; ... SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` sandbox dry-run before `COMMIT`, and a documented rollback/compensation path.
10. **Queues, Schedulers & Webhook Idempotency / DLQ Matrix (When Touching Async Workers / Cron / Webhooks)**:
   - Verify distributed lock lease renewal & owner-token release in `finally` (zero split-brain dual-leader schedulers), bounded retry + poison-pill DLQ handling, atomic CAS before re-enqueueing, and out-of-order/duplicate webhook idempotency.

---

## Part 3: FMEA Mental Fault Walkthroughs (For High-Risk Touched Paths)

1. Upstream timeout / hang + early client disconnect during streaming or async task submission.
2. Concurrent duplicate requests / retries hitting pre-consume, settlement, or webhook endpoints simultaneously.
3. Process crash right after external side effect before local DB commit (`outcome_unknown` / reconciliation).
4. Cache miss / eviction or delayed async flush co-existing with live balance/config reads.
5. Boundary / adversarial payloads: `0` vs omitted optional pointers (`*int`/`*bool`), wrapped huge `*uint`, negative/NaN multipliers, non-standard upstream JSON envelopes, or `>65KB` text on MySQL `TEXT`.

---

## Part 4: Reachability-Based Severity Rule (Never Downgrade Financial/Security Bugs on `0 Hits`!)

- **`P0` (Blocker)**: Reachable financial loss (double charge, under-charge, negative charge/credit overflow), auth/permission bypass, deadlock/data corruption, or startup/migration failure on any supported database.
- **`P1` (High)**: Broken main-path behavior, broken untouched parallel caller/adaptor, cross-layer payload mismatch, stale-cache corruption of core state, or broken independent module build.
- **`P2` (Medium)**: Bounded non-main-path edge case, missing error/i18n feedback, or secondary defensive guard gap.
- **`Opt` (Optional Polish, Strictly Separated)**: High-ROI deduplication or module cleanup (max 3 items; never mixed into `P0–P2`).
- **Live Read-Only DB Hit Rule**: Query live DB hit counts **ONLY** when explicitly required by the repository gate AND authorized in the current session, strictly to scope historical data repair or demote **unreachable dead-code** hypotheses. **`0 live hits` MUST NEVER downgrade a reachable `P0/P1` defect to `P2`!**
