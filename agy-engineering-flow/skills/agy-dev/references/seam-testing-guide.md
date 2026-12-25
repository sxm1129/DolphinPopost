# Seam Testing Selection & PostgreSQL Sandbox Guide

## 1. Vertical vs Horizontal Testing

- **Forbidden (Horizontal Bulk Testing)**: Writing 15 speculative unit tests upfront before any implementation exists. Bulk tests lock in imagined internal shapes and miss real edge cases discovered during implementation.
- **Required (Vertical Tracer-Bullet Cycles)**:
  - Cycle 1: 1 failing seam test for core happy path → minimal code to pass.
  - Cycle 2: 1 failing seam test for key invariant / boundary / idempotency replay → minimal code to pass.
  - Cycle 3: 1 failing seam test for failure/rollback/negative path → minimal code to pass.

## 2. PostgreSQL Deferred-Constraint Sandbox Pattern

Many high-severity bugs in database-backed systems hide inside `DEFERRABLE INITIALLY DEFERRED` triggers (which only fire at `COMMIT` time, never during individual `INSERT/UPDATE` statements) or PL/pgSQL function default-parameter overloads.

Whenever modifying SQL migrations, triggers, functions, or check constraints, run a zero-residue dry-run against a real local/test Postgres instance:

```bash
psql "$DATABASE_URL" -v ON_ERROR_STOP=1 <<'SQL'
BEGIN;

-- 1. Load migration / function / trigger under test
\i path/to/migration_or_snippet.sql

-- 2. Exercise positive & invariant-check scenarios
-- (e.g. multi-step pointer switch or version insert within same transaction)

-- 3. Force all deferred triggers/constraints to fire BEFORE rolling back!
SET CONSTRAINTS ALL IMMEDIATE;

-- 4. Verify zero ambiguous function overloads (incl. default-arg overloads, excluding extension functions)
SELECT n.nspname AS schema_name,
       p.proname,
       COUNT(*) AS overload_count,
       array_agg(
         format('%s (defaults=%s)', pg_catalog.pg_get_function_identity_arguments(p.oid), p.pronargdefaults)
         ORDER BY p.pronargs
       ) AS signatures
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
WHERE n.nspname IN ('public', 'catalog', 'pricing', 'billing', 'ops')
  AND NOT EXISTS (
    SELECT 1 FROM pg_catalog.pg_depend d
    WHERE d.objid = p.oid AND d.deptype = 'e'
  )
GROUP BY n.nspname, p.proname
HAVING COUNT(*) > 1
ORDER BY n.nspname, p.proname;

ROLLBACK;
SQL
```

## 3. Good vs Bad Seam Test Quick Check

- **Ask**: *"If I completely rewrite the internal algorithm or split one private class into three without changing observable outputs, does this test stay green unmodified?"*
  - **Yes** → True behavioral seam test. Keep it.
  - **No** → Implementation-coupled test. Move the assertion up to the public seam.
