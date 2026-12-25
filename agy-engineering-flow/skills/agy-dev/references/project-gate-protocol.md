# Universal Repository Gate, Domain-Pack & Toolchain Mounting Protocol (v2.10.0)

Global `agy-*` / `$codex-*` / `/grok-*` skills provide **host orchestration**, while each repository's `AGENTS.md` and `.agents/` hold **authoritative domain seams, redlines, severity rules, and toolchain commands**. Repository gates unconditionally override global defaults.

---

## 1. Exact Mounting Order (Dual-Repo Safe, Zero Wildcard Over-Loading)

At the start of any skill inside a workspace:

1. **Read Root `AGENTS.md` First (+ Triggered Rules & Subdir `AGENTS.md`)**:
   - Always read root `AGENTS.md` (and `.agents/rules/workspacerules.md` if present).
   - **Read Path/Domain-Triggered Rules in Full**: Whenever root `AGENTS.md` defines conditional mandatory read gates, check the diff and read every triggered file in full (e.g., in `new-api`: read `.agents/rules/billing.md` when touching billing/quota/pricing/usage paths, `web/AGENTS.md` + `shadcn-ui` when touching `web/`, `docs/plugin-api/v1.md` when touching `plugins/tasks/`; in `DolphinLitePark`: read `Docs/GLOSSARY.md` and `Docs/agents-incident-playbooks.md` when touching §8.3–§8.5 / §16.5 surfaces).
2. **Mount This Phase's Exact Gate Skill + Flow Skill (Do NOT Load Unrelated `*review*` Files!)**:
   - If root `AGENTS.md` defines an explicit task routing table (e.g., `DolphinLitePark/AGENTS.md §17.2`), load **the single matched Gate Skill (`*-<phase>`) + the single matched Flow Skill for the current risk tier** (e.g., `dlp-quality-review` + `code-review`, adding `code-review-pro` ONLY for financial/high-concurrency/pre-release; ignore legacy `global_*` wrappers).
   - Otherwise, check `.agents/skills/` in exact phase order and mount what exists:

| Global Skill | Repository Skill Lookup (Mount Existing Gate + Phase Skill) | Governed By Repository Pack |
| :--- | :--- | :--- |
| `*-codereview` | `.agents/skills/code-review/SKILL.md` AND/OR `.agents/skills/*-quality-review/SKILL.md` *(+ `code-review-pro` only when repo `AGENTS.md` routes high-risk changes there)* | Repo's own N seams, redlines, & severity tiers; Round 2 does opposite-side falsification |
| `*-bugfix` | `.agents/skills/bugfix/SKILL.md` AND/OR `.agents/skills/*-bugfix/SKILL.md` *(+ `hotfix/SKILL.md` for batch fixes if present)* | Repo's root-cause proof, parallel-seam sweep, & native post-patch verification gates |
| `*-dev` / `*-refact` | `.agents/skills/feature-dev/SKILL.md` AND/OR `.agents/skills/*-feature-dev/SKILL.md` | Repo's coding conventions, module boundaries, & test consolidation rules |
| `*-design` | `.agents/skills/*-change-design/SKILL.md` (if present) + root `AGENTS.md` doc rules | Respect repo's doc-creation policy (never create `docs/` if `AGENTS.md` forbids unrequested docs!) |
| `*-test` | `.agents/skills/*-verification/SKILL.md` / `e2e-test/SKILL.md` + root `AGENTS.md` test rules | Run ONLY the repository's real stack commands (see Section 3) |

3. **Precedence & Anti-Downgrade Laws**:
   - **Gate Wins on Conflict**: Root `AGENTS.md` and the mounted Gate Skill govern severity, seams, and redlines. Reachable financial loss, negative/double charge, auth bypass, data corruption, or startup/migration failure is **ALWAYS `P0/P1`** — never let any flow skill or `0 live DB hits` rule downgrade it to `P2`.
   - **No Duplicate Subagent Axes or Unrequested Docs**: If a repository flow skill mentions combining with `agy-*` dual subagents or writing review docs, global `v2.10.0` governs subagent spawning and chat-only delivery (never spawn a second duplicate pair of axes, and never write `Docs/` or `docs/` unless explicitly requested by the user AND permitted by `AGENTS.md`).
   - **Truth-Source Hierarchy & Historical-Doc Hygiene**:
     - **Tier 1 (Live Machine Truth)**: Live source code + latest applied migrations + canonical schema/OpenAPI (`schema.prisma`, `openapi/openapi.yaml`) + compact cheat-sheets (`Docs/GLOSSARY.md`, `.agents/references/db-schema-cheat-sheet.md`).
     - **Tier 2 (Architecture Design Docs — Targeted Reads ONLY)**: ADRs (`Docs/adr/`) & large design docs (`>150KB` SQL/OpenAPI/MD bundles) — locate only the touched section via `grep -n` and read a bounded window; **NEVER blind full-read multi-MB design bundles!** If Tier 2 conflicts with Tier 1, check `git log` to distinguish doc lag from code drift rather than blindly regressing live migrations.
     - **Tier 3 (Historical Process Docs — NEVER Treat as Active Spec)**: `Docs/archive/**`, superseded `*-v1..v(N-1).md` versions when `v_max` exists, and closed `code-review-*` / `handoff-*` snapshots. Always exclude `Docs/` & `references/` from code `git grep` searches.

---

## 2. Fallback Rule (Repositories Without a Local `.agents/` Pack)

Only when a repository has **no** matching skill/rules in `.agents/`, pull ** strictly the subset of items relevant to the repository's stack and current diff** from `production-invariants-and-fmea.md`. Never emit irrelevant rows for technologies the repo does not use.

---

## 3. Stack-Adaptive Toolchain Resolution (Zero Foreign Stack Commands!)

Never run `pnpm`, `tsc`, `eslint`, `prisma`, or PostgreSQL `SET CONSTRAINTS` in a repository that does not use them! Detect from `AGENTS.md` + lockfiles/manifests:

- **Go (`go.mod` / `go.work`)**: `go test` on affected packages, `gofmt`, independent submodule builds (`GOWORK=off go build ./...` & `go test ./...` inside submodules like `relaykit/` or `tokenkit/` when touched), and multi-DB matrix (`SQLite` + `MySQL` + `PostgreSQL`) when `AGENTS.md` requires it (report explicit blocker if a DB engine is unavailable locally — never claim unverified DB compatibility).
- **Frontend / JS / TS**: Choose runner strictly by `AGENTS.md` & lockfile (`bun.lock`/`bun.lockb` → `bun`; `pnpm-lock.yaml` → `pnpm`; `yarn.lock` → `yarn`; `package-lock.json` → `npm`). Run only scripts defined in the touched `package.json`.
- **Prisma / Dual OpenAPI / PG Triggers**: Run `prisma generate`, OpenAPI SHA-256 parity, or PG `BEGIN; ... SET CONSTRAINTS ALL IMMEDIATE; ROLLBACK;` **ONLY** when those files exist in the repo and are touched by the change. Mark inapplicable gates as skipped/omitted.
