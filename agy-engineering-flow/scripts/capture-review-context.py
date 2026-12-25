#!/usr/bin/env python3
"""
Repo-Agnostic Read-Only Diff Snapshot, Parallel-Caller Scanner & Session Ledger (v2.10.0).

v2.10.0 Design Guarantees:
1. Zero repo-specific hardcoded rule paths: generically reports existing `AGENTS.md` (root + ALL touched/tracked ancestor dirs), `.agents/rules/*.md`, `touched_dirs`, and ONLY `--phase`-matched `.agents/skills/*`.
2. Large-file (>=1000L / >100KB dense / >500KB) & polyglot outline support: emits proximity- or stride-ranked `outline:` anchors for TS/JS/TSX (incl. nested `const` handlers, plain class methods & sparse monolith-gap section/JSX landmarks), SQL DDL, `.prisma` models/enums, test `describe`/`it` suites, and large `.yaml`/`.json` contracts; preserves live contract `.yaml/.sql/.json/.prisma` under `Docs/` (outside `archive/`); flags dense `>100KB` files (`est_read_pages` vs 46KB `read_file` cap) and `>500KB` `[USE STRUCTURED SCRIPT, DO NOT INLINE-EDIT]`.
3. Byte- & line-bounded `recommended_shards` + byte-identical mirror dedup + accurate `dirty_code_count`: guarantees EVERY shard fits in ONE `read_file` page (`<=650` diff lines AND `<=36KB`, strictly under 800L/46KB), deduplicates byte-identical mirror diffs (and alerts on mirror drift), ignores untracked `Docs/`/`*.md` clutter when deciding working-tree vs `HEAD~1..HEAD` fallback (so historical docs never cause empty diffs or false `>40` dirty-tree stops), and drills `--audit-all` `>30`-file / `>15K`-LOC buckets into semantic sub-modules (isolating seed/data dumps from hand-written business monoliths).
4. High-signal caller blast-radius & secret hygiene: skips test-file symbol pollution when production files are touched; extracts cross-layer contract symbols from OpenAPI `.yaml` paths/schemas, `.prisma` models/enums/`@@map`, Next.js App Router `app/api/**/route.ts`, BullMQ `@Processor`/`@InjectQueue`, NestJS `@OnEvent`/`.emit(...)`, and `i18n/*.json` dotted keys; puts Top-35 ranked `[EXTERNAL CALLER]` files (with `hits: L...` + large-caller proximity `outline:`) FIRST in `callers.md ## 2.` so 46KB paging never truncates it; excludes `Docs/archive/**` / `docs/archive/**`, `references/**`, generated artifacts, SDKs, binaries, and sensitive files at BOTH git-grep and Python filter layers.
5. Persistent repo/branch-isolated `flock`-safe `session-ledger.json` across `/compact` / Mode E checkpoints, 1-commit empty-tree fallback, and pruned `os.walk` for untracked dirs.
"""

import argparse
import hashlib
import json
import math
import os
import posixpath
import re
import subprocess
import sys
import tempfile
import time
from pathlib import Path

try:
    import fcntl
except ImportError:  # Windows fallback
    fcntl = None

SKIP_DIRS = {
    "vendor", "node_modules", ".next", "dist", "build", ".git", "coverage", ".turbo",
}
SKIP_PREFIXES = ("web/dist/", "web/build/")
UNTRACKED_DOC_PREFIXES = ("docs/", "Docs/", "scratch/", ".tasks/")
SKIP_EXTS = {
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".pdf", ".zip", ".gz",
    ".tar", ".woff", ".woff2", ".ttf", ".mp4", ".mp3", ".lock", ".sqlite", ".db",
    ".xlsx", ".xls", ".docx", ".doc", ".pptx",
    ".jar", ".war", ".exe", ".so", ".dylib", ".dll", ".class", ".wasm", ".bin", ".pyc", ".pyo", ".o", ".a",
}
SAFE_ENV_SUFFIXES = {"example", "sample", "template", "dist", "defaults"}
SENSITIVE_EXTS = {".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx", ".p8", ".der", ".keystore"}
SENSITIVE_EXACT_NAMES = {".npmrc", ".netrc", ".pypirc"}
SENSITIVE_NAME_RE = re.compile(
    r"^(?:credentials.*\.json|.*service[-_]account.*\.json|secrets?.*\.(?:json|ya?ml))$",
    re.I,
)
SSH_PRIV_KEY_PREFIXES = ("id_rsa", "id_ed25519", "id_ecdsa", "id_dsa")
EMPTY_TREE_SHA = "4b825dc642cb6eb9a060e54bf8d69288fbee4904"
SHARD_MAX_FILES = 15
SHARD_MAX_DIFF_LINES = 650  # Strictly below read_file 800-line single-page cap
SHARD_MAX_BYTES = 36 * 1024  # 36 KiB — strictly below read_file 46,080B single-page cap
SHARD_SINGLE_FILE_HUNK_LINES = 450
SKIP_FILENAMES = {
    "pnpm-lock.yaml", "package-lock.json", "yarn.lock", "bun.lock", "bun.lockb", "go.sum", "Cargo.lock",
}

GIT_GREP_EXCLUDES = [
    ":(exclude)vendor/**",
    ":(exclude)**/vendor/**",
    ":(exclude)references/**",
    ":(exclude)**/references/**",
    ":(exclude)Docs/archive/**",
    ":(exclude)**/Docs/archive/**",
    ":(exclude)docs/archive/**",
    ":(exclude)**/docs/archive/**",
    ":(exclude)node_modules/**",
    ":(exclude)**/node_modules/**",
    ":(exclude)dist/**",
    ":(exclude)**/dist/**",
    ":(exclude)web/dist/**",
    ":(exclude)build/**",
    ":(exclude)**/build/**",
    ":(exclude).next/**",
    ":(exclude)**/.next/**",
    ":(exclude)coverage/**",
    ":(exclude)*.lock",
    ":(exclude)pnpm-lock.yaml",
    ":(exclude)package-lock.json",
    ":(exclude)go.sum",
    ":(exclude).env",
    ":(exclude)**/.env",
    ":(exclude).env.*",
    ":(exclude)**/.env.*",
    ":(exclude)*.pem",
    ":(exclude)**/*.pem",
    ":(exclude)*.key",
    ":(exclude)**/*.key",
    ":(exclude)*.p8",
    ":(exclude)**/*.p8",
    ":(exclude).npmrc",
    ":(exclude)**/.npmrc",
    ":(exclude).netrc",
    ":(exclude)**/.netrc",
]

PHASE_SKILL_PATTERNS = {
    "review": ("code-review", "*-quality-review"),
    "bugfix": ("bugfix", "hotfix", "*-bugfix"),
    "dev": ("feature-dev", "*-feature-dev"),
    "refact": ("feature-dev", "*-feature-dev"),
    "test": ("e2e-test", "*-verification", "*-e2e-test"),
    "design": ("*-change-design",),
    "retro": ("handoff", "*-handoff"),
}

ESCALATION_REVIEW_PATTERNS = ("code-review-pro", "*-review-pro")

# Strictly syntax keywords / tiny literals (keep real method names like execute/handle/verify in outline!)
OUTLINE_STOPWORDS = {
    "return", "async", "await", "const", "let", "var", "function", "class",
    "interface", "type", "enum", "export", "import", "from", "default",
    "true", "false", "null", "undefined", "string", "number", "boolean",
    "object", "any", "unknown", "never", "void", "Promise", "Record",
    "Partial", "Required", "Readonly", "Pick", "Omit", "Array", "Map", "Set",
    "Error", "Date", "Math", "JSON", "Object", "constructor", "super", "this",
    "new", "throw", "try", "catch", "finally", "if", "else", "switch", "case",
    "for", "while", "break", "continue", "self", "cls", "None", "True", "False",
    "describe", "it", "test", "expect", "beforeEach", "afterEach", "beforeAll", "afterAll",
}

STOPWORDS = OUTLINE_STOPWORDS | {
    "get", "set", "map", "filter", "reduce", "forEach", "find", "some", "every",
    "push", "pop", "shift", "slice", "splice", "join", "split", "replace", "trim",
    "jest", "fn", "mock", "spyOn", "console", "log", "warn", "error", "info", "debug",
    "select", "insert", "update", "delete", "where", "table", "index", "create",
    "alter", "drop", "begin", "commit", "rollback", "values", "into",
    "main", "init", "String", "Close", "Read", "Write", "Bytes", "Context",
    "TestMain", "sleep", "asset",
    "eval", "sync", "disconnect", "connect", "requested", "readEntry", "writeEntry",
    "handle", "execute", "apply", "run", "start", "stop", "open", "close",
    "load", "save", "read", "write", "send", "emit", "reset", "clear",
    "check", "parse", "format", "render", "build", "fetch", "query", "list",
    "remove", "count", "status", "result", "response", "request", "payload",
    "config", "options", "params", "data", "value", "item", "items", "name",
    "code", "kind", "mode", "state", "props", "args", "body", "head", "tail",
    "size", "length", "next", "prev", "done", "fail", "pass", "copy", "clone",
    "merge", "hash", "sign", "verify",
    "method", "contentType", "headers", "client", "service", "helper", "wrapper",
    "logger", "handler", "context", "utils", "common",
}

SECRET_PATTERNS = [
    (re.compile(r"(sk-[A-Za-z0-9_\-]{16,})"), "<REDACTED_KEY>"),
    (re.compile(r"(Bearer\s+[A-Za-z0-9._\-]{20,})", re.I), "Bearer <REDACTED_TOKEN>"),
    (re.compile(r"(postgres(?:ql)?://[^:\s]+:)([^@\s]+)(@)"), r"\1<REDACTED_PW>\3"),
    (re.compile(r"(mysql://[^:\s]+:)([^@\s]+)(@)"), r"\1<REDACTED_PW>\3"),
    (re.compile(r"((?:API_KEY|SECRET|PASSWORD|TOKEN)\s*[:=]\s*['\"]?)([A-Za-z0-9._\-/+=]{16,})(['\"]?)", re.I), r"\1<REDACTED>\3"),
]

RISK_SCAN_TOTAL_LINE_CAP = 20000

HIGH_RISK_RULES = {
    "billing_quota_ledger": re.compile(
        r"(billing|quota|wallet|ledger|invoice|payment|refund|credit|debit|charge|settle|pre_?consume|price_data|stripe|(?<![A-Za-z0-9])(?:reserve|capture)|(?<![A-Za-z0-9])ratio(?![A-Za-z0-9]))",
        re.I,
    ),
    "pricing_currency_tier": re.compile(
        r"(pricing|currency|sell_price|cost_tier|public_price|official_price|builtin_billing|modality|(?<![A-Za-z0-9])(?:usd|cny)(?![A-Za-z0-9]))",
        re.I,
    ),
    "gateway_relay_stream": re.compile(
        r"(relay|adaptor|channel|gateway|failover|fallback|upstream|jsplugin|webhook|event[-_]?stream|(?<![A-Za-z0-9])sse(?![A-Za-z0-9]))",
        re.I,
    ),
    "db_migration_lock_orm": re.compile(
        r"(migration|gorm|lockforupdate|automigrate|trigger|deferrable|pg_proc|prisma/schema|transaction|deadlock|mutex|(?<![A-Za-z0-9])sql(?![A-Za-z0-9]))",
        re.I,
    ),
    "auth_tenant_security": re.compile(
        r"(auth(?!or(?![Ii][sz]))|authz|casbin|owasp|webauthn|passkey|totp|oauth|session|token|api[-_]?key|tenant|(?<![A-Za-z0-9])(?:jwt|rbac|acl|csrf|ssrf)(?![A-Za-z0-9]))",
        re.I,
    ),
    "deploy_infra_compose": re.compile(
        r"(docker-compose|deploy-rolling|deploy-migrate|Dockerfile|server-deploy|\.github/workflows)",
        re.I,
    ),
    "queue_cron_cache_compat": re.compile(
        r"(bullmq|@cron\b|scheduler|redis|lock_timeout|concurrently|cascade|webhook)",
        re.I,
    ),
    "deps_supply_chain": re.compile(
        r"(package\.json|go\.mod|Dockerfile|\.github/workflows)",
        re.I,
    ),
}

TEST_PATH_DIRS = {"tests", "__tests__", "test", "fixtures", "__fixtures__", "mocks", "__mocks__"}
TEST_FILENAME_RE = re.compile(r"(\.test\.|\.spec\.|_test\.|_spec\.|^test_)", re.I)
GENERATED_FILENAME_RE = re.compile(r"(\.generated\.|\.gen\.|\.pb\.go$|_pb2\.py$|\.d\.ts$)", re.I)
GENERATED_PATH_PARTS = {"generated", "__generated__", "codegen", "sdks", "sdk"}
SEED_OR_DATA_PATH_RE = re.compile(
    r"(?:(?:^|/)[^/]*(?:_seed_|^seed_)[^/]*\.sql$|(?:^|/)public-catalog-data\.mjs$|(?:^|/)model-docs/data/_[^/]+\.json$)",
    re.I,
)
CONTRACT_DATA_EXTS = {".yaml", ".yml", ".sql", ".json", ".prisma"}
LARGE_FILE_LINE_THRESHOLD = 1000
LARGE_FILE_OUTLINE_CAP = 25
DENSE_FILE_BYTES = 100 * 1024  # 100 KiB — >2 read_file pages (46KB cap) even if <1000 lines
READ_FILE_PAGE_BYTES = 46_080  # 45 KiB read_file hard byte cap
STRUCTURED_PATCH_BYTES = 500 * 1024  # 500 KiB inline-edit guard threshold
SYMBOL_SCAN_CAP_BYTES = 2_097_152  # 2 MiB max for outline / enclosing-func scans
AUDIT_SHARD_DRILL_FILES = 30
AUDIT_SHARD_DRILL_LINES = 15_000

IDENT_RE = re.compile(r"^[A-Za-z_][A-Za-z0-9_]*$")


def redact(text: str) -> str:
    for pat, repl in SECRET_PATTERNS:
        text = pat.sub(repl, text)
    return text


class GitCommandError(RuntimeError):
    def __init__(self, step: str, returncode: int, stderr: str):
        super().__init__(stderr)
        self.step = step
        self.returncode = returncode
        self.stderr = stderr


def run_git(repo: Path, args: list[str], step: str = "git", allowed_codes: tuple[int, ...] = (0,)) -> str:
    res = subprocess.run(
        ["git", "-c", "core.quotepath=false", "-C", str(repo), *args],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
    )
    if res.returncode not in allowed_codes:
        err_msg = redact((res.stderr or res.stdout or f"git exited {res.returncode}").strip())
        raise GitCommandError(step=step, returncode=res.returncode, stderr=err_msg)
    return res.stdout


def parse_porcelain_z(raw: str) -> list[tuple[str, str]]:
    """Parse `git status --porcelain -z` safely for UTF-8, spaces, colons, and renames."""
    entries: list[tuple[str, str]] = []
    parts = raw.split("\0")
    i = 0
    while i < len(parts):
        tok = parts[i]
        if len(tok) >= 4:
            status = tok[:2]
            path = tok[3:]
            entries.append((status, path))
            if "R" in status or "C" in status:
                i += 1  # skip source path for rename/copy records
        i += 1
    return entries


def should_skip_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    if any(norm.startswith(pfx) for pfx in SKIP_PREFIXES):
        return True
    p = Path(norm)
    if p.name in SKIP_FILENAMES:
        return True
    if any(part in SKIP_DIRS for part in p.parts):
        return True
    if p.suffix.lower() in SKIP_EXTS:
        return True
    return False


def is_sensitive_filename(rel_path: str) -> bool:
    """Return True for credential/key files that must never be inlined or grepped."""
    p = Path(rel_path.replace("\\", "/"))
    name_l = p.name.lower()
    if name_l == ".env" or name_l in SENSITIVE_EXACT_NAMES:
        return True
    if name_l.startswith(".env."):
        suffix = name_l.split(".", 2)[2]
        if suffix not in SAFE_ENV_SUFFIXES:
            return True
    if p.suffix.lower() in SENSITIVE_EXTS:
        return True
    if SENSITIVE_NAME_RE.match(name_l):
        return True
    if any(name_l.startswith(pfx) for pfx in SSH_PRIV_KEY_PREFIXES) and not name_l.endswith(".pub"):
        return True
    return False


def _range_utf8_bytes(joined_body_lines: list[str], body_start_1b: int, body_end_1b: int) -> int:
    total = 0
    lo = max(0, body_start_1b - 1)
    hi = min(len(joined_body_lines), body_end_1b)
    for ln in joined_body_lines[lo:hi]:
        total += len(ln.encode("utf-8", errors="ignore")) + 1
    return total


def build_recommended_shards(
    block_line_spans: list[tuple[str, int, int]],
    header_total_lines: int,
    joined_body_lines: list[str],
    deferred_untracked_files: list[str],
) -> list[dict]:
    """Compute exact non-overlapping file or hunk-range shards guaranteed <=650L AND <=36KB (1 read_file page)."""
    shards: list[dict] = []
    cur_items: list[dict] = []
    cur_files = 0
    cur_lines = 0
    cur_bytes = 0

    def flush() -> None:
        nonlocal cur_items, cur_files, cur_lines, cur_bytes
        if cur_items:
            shards.append({
                "shard_id": len(shards) + 1,
                "kind": "file_group",
                "file_count": cur_files,
                "diff_lines": cur_lines,
                "est_bytes": cur_bytes,
                "ranges": cur_items,
            })
            cur_items = []
            cur_files = 0
            cur_lines = 0
            cur_bytes = 0

    def emit_bounded_hunk_slice(rel_f: str, seg_start_abs: int, seg_end_abs: int, h_part: int) -> int:
        """Split a single segment so EVERY emitted hunk_split obeys <=SHARD_SINGLE_FILE_HUNK_LINES AND <=SHARD_MAX_BYTES."""
        pos = seg_start_abs
        while pos <= seg_end_abs:
            max_end = min(seg_end_abs, pos + SHARD_SINGLE_FILE_HUNK_LINES - 1)
            acc_bytes = 0
            end_p = pos
            for abs_ln in range(pos, max_end + 1):
                b_idx = abs_ln - header_total_lines
                ln_bytes = len(joined_body_lines[b_idx].encode("utf-8", errors="ignore")) + 1 if 0 <= b_idx < len(joined_body_lines) else 1
                if abs_ln > pos and acc_bytes + ln_bytes > SHARD_MAX_BYTES:
                    break
                acc_bytes += ln_bytes
                end_p = abs_ln
            shards.append({
                "shard_id": len(shards) + 1,
                "kind": "hunk_split",
                "file_count": 1,
                "diff_lines": end_p - pos + 1,
                "est_bytes": acc_bytes,
                "ranges": [{"file": rel_f, "start_line": pos, "end_line": end_p, "part": h_part}],
            })
            pos = end_p + 1
            h_part += 1
        return h_part

    for rel_f, b_start, b_end in block_line_spans:
        abs_start = header_total_lines + b_start - 1
        abs_end = header_total_lines + b_end - 1
        span_len = max(1, b_end - b_start + 1)
        span_bytes = _range_utf8_bytes(joined_body_lines, b_start, b_end)
        if span_len > SHARD_SINGLE_FILE_HUNK_LINES or span_bytes > SHARD_MAX_BYTES:
            flush()
            # Split at `@@ ` hunk boundaries inside this single huge/dense diff block
            hunk_offsets = [
                b_start + rel_idx
                for rel_idx, ln in enumerate(joined_body_lines[b_start - 1 : b_end])
                if ln.startswith("@@ ")
            ]
            if len(hunk_offsets) <= 1:
                emit_bounded_hunk_slice(rel_f, abs_start, abs_end, 1)
            else:
                abs_hunks = [header_total_lines + ho - 1 for ho in hunk_offsets]
                segments: list[tuple[int, int, int]] = []
                for idx_h, h_start in enumerate(abs_hunks):
                    seg_start = abs_start if idx_h == 0 else h_start
                    seg_end = (abs_hunks[idx_h + 1] - 1) if (idx_h + 1) < len(abs_hunks) else abs_end
                    seg_b = _range_utf8_bytes(
                        joined_body_lines,
                        seg_start - header_total_lines + 1,
                        seg_end - header_total_lines + 1,
                    )
                    segments.append((seg_start, seg_end, seg_b))

                h_part = 1
                chunk_start: int | None = None
                chunk_end: int | None = None
                chunk_bytes = 0

                def flush_hunk_chunk() -> None:
                    nonlocal h_part, chunk_start, chunk_end, chunk_bytes
                    if chunk_start is not None and chunk_end is not None:
                        shards.append({
                            "shard_id": len(shards) + 1,
                            "kind": "hunk_split",
                            "file_count": 1,
                            "diff_lines": chunk_end - chunk_start + 1,
                            "est_bytes": chunk_bytes,
                            "ranges": [{"file": rel_f, "start_line": chunk_start, "end_line": chunk_end, "part": h_part}],
                        })
                        h_part += 1
                        chunk_start = None
                        chunk_end = None
                        chunk_bytes = 0

                for seg_start, seg_end, seg_b in segments:
                    seg_len = seg_end - seg_start + 1
                    if seg_len > SHARD_SINGLE_FILE_HUNK_LINES or seg_b > SHARD_MAX_BYTES:
                        flush_hunk_chunk()
                        h_part = emit_bounded_hunk_slice(rel_f, seg_start, seg_end, h_part)
                    elif chunk_start is not None and (
                        (seg_end - chunk_start + 1) > SHARD_SINGLE_FILE_HUNK_LINES
                        or (chunk_bytes + seg_b) > SHARD_MAX_BYTES
                    ):
                        flush_hunk_chunk()
                        chunk_start = seg_start
                        chunk_end = seg_end
                        chunk_bytes = seg_b
                    else:
                        if chunk_start is None:
                            chunk_start = seg_start
                            chunk_bytes = seg_b
                        else:
                            chunk_bytes += seg_b
                        chunk_end = seg_end
                flush_hunk_chunk()
        else:
            if cur_items and (
                cur_files + 1 > SHARD_MAX_FILES
                or cur_lines + span_len > SHARD_MAX_DIFF_LINES
                or cur_bytes + span_bytes > SHARD_MAX_BYTES
            ):
                flush()
            cur_items.append({"file": rel_f, "start_line": abs_start, "end_line": abs_end})
            cur_files += 1
            cur_lines += span_len
            cur_bytes += span_bytes

    for uf in deferred_untracked_files:
        if cur_items and cur_files + 1 > SHARD_MAX_FILES:
            flush()
        cur_items.append({"file": uf, "inlined": False})
        cur_files += 1

    flush()
    return shards


def is_doc_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    p = Path(norm)
    parts_l = [part.lower() for part in p.parts[:-1]]
    ext_l = p.suffix.lower()
    # Live contract files under Docs/ (e.g. Docs/gateway-control-plane-openapi.yaml, schema.sql)
    # are authoritative engineering contracts — NEVER hide them as prose docs (archive/ still excluded).
    if ext_l in CONTRACT_DATA_EXTS and "archive" not in parts_l and not any(
        part in {"references", "scratch", ".tasks"} for part in parts_l
    ):
        return False
    if any(norm.startswith(pfx) for pfx in UNTRACKED_DOC_PREFIXES):
        return True
    if any(part in {"docs", "references", "scratch", ".tasks"} for part in parts_l):
        return True
    return ext_l in {".md", ".txt"}


def is_untracked_doc_path(rel_path: str) -> bool:
    return is_doc_path(rel_path)


def is_test_or_fixture_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    p = Path(norm)
    if any(part.lower() in TEST_PATH_DIRS for part in p.parts[:-1]):
        return True
    if TEST_FILENAME_RE.search(p.name):
        return True
    return False


def is_generated_artifact(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    p = Path(norm)
    if GENERATED_FILENAME_RE.search(p.name):
        return True
    if any(part.lower() in GENERATED_PATH_PARTS for part in p.parts[:-1]):
        return True
    return False


def path_dir_prefix(rel_path: str) -> str:
    parts = Path(rel_path.replace("\\", "/")).parts[:-1]
    if len(parts) >= 2:
        return f"{parts[0]}/{parts[1]}/"
    if len(parts) == 1:
        return f"{parts[0]}/"
    return ""


def semantic_submodule_prefix(rel_path: str) -> str:
    """Return monorepo-aware semantic sub-module key when drilling into huge 2-level buckets."""
    parts = Path(rel_path.replace("\\", "/")).parts[:-1]
    if len(parts) >= 5 and parts[2] == "src" and parts[3] in {"modules", "common", "shared", "core", "domains"}:
        return "/".join(parts[:5]) + "/"
    if len(parts) >= 4 and parts[2] in {"app", "components", "lib", "pages", "src", "features"}:
        return "/".join(parts[:4]) + "/"
    if len(parts) >= 3:
        return "/".join(parts[:3]) + "/"
    return path_dir_prefix(rel_path) or "./"


def extract_outline_from_lines(
    src_lines: list[str],
    near_lines: set[int] | None = None,
    cap: int = LARGE_FILE_OUTLINE_CAP,
    is_sql: bool = False,
    rel_path: str = "",
) -> list[str]:
    """Return compact declaration anchors (`L123 symbolName`), prioritizing declarations nearest modified hunks.

    Supports SQL DDL, Prisma models/enums, Test `describe(...)` suites, OpenAPI/YAML paths & sections,
    large JSON top-level keys, TS/JS/TSX nested `const` handlers/closures, and plain class methods.
    """
    found: list[tuple[int, str]] = []
    seen: set[str] = set()
    ext_l = Path(rel_path).suffix.lower() if rel_path else (".sql" if is_sql else "")
    is_test_file = bool(rel_path) and is_test_or_fixture_path(rel_path)

    def _add(line_no: int, label: str) -> None:
        if not label or label in seen:
            return
        seen.add(label)
        found.append((line_no, label))

    if is_sql or ext_l == ".sql":
        sql_rx = re.compile(
            r"^\s*CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|TRIGGER|TABLE|VIEW|MATERIALIZED\s+VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_.\"]+)",
            re.I,
        )
        for idx0, ln in enumerate(src_lines):
            m = sql_rx.match(ln)
            if m:
                _add(idx0 + 1, m.group(1).strip().strip('"'))
    elif ext_l == ".prisma":
        prisma_rx = re.compile(r"^\s*(model|enum|type|view)\s+([A-Za-z_][A-Za-z0-9_]*)\s*\{")
        for idx0, ln in enumerate(src_lines):
            m = prisma_rx.match(ln)
            if m:
                _add(idx0 + 1, f"{m.group(1)}:{m.group(2)}")
    elif ext_l in {".yaml", ".yml"}:
        yaml_top_rx = re.compile(r"^([A-Za-z_][A-Za-z0-9_.-]{1,40}):\s*(?:#.*)?$")
        yaml_sub_rx = re.compile(r"^  ((?:/[^\s:#'\"{}]+)|(?:[A-Za-z_][A-Za-z0-9_.-]{2,48})):\s*(?:#.*)?$")
        yaml_schema_rx = re.compile(r"^    ([A-Z][A-Za-z0-9_.-]{2,56}):\s*(?:#.*)?$")
        for idx0, ln in enumerate(src_lines):
            m = yaml_top_rx.match(ln) or yaml_sub_rx.match(ln)
            if m:
                sym = m.group(1).strip()
                if sym not in OUTLINE_STOPWORDS:
                    _add(idx0 + 1, sym)
                continue
            m_sc = yaml_schema_rx.match(ln)
            if m_sc:
                _add(idx0 + 1, f"schema:{m_sc.group(1).strip()}")
    elif ext_l == ".json":
        json_top_rx = re.compile(r'^  "([^"]{2,60})"\s*:\s*[\{\[]')
        for idx0, ln in enumerate(src_lines):
            m = json_top_rx.match(ln)
            if m:
                _add(idx0 + 1, m.group(1).strip())
    elif is_test_file:
        desc_rx = re.compile(r"^\s*(?:(?:test\.)?describe(?:\.(?:only|skip))?)\(\s*['\"`]([^'\"`]{2,70})['\"`]")
        it_rx = re.compile(r"^\s*(?:it|test)(?:\.(?:only|skip))?\(\s*['\"`]([^'\"`]{2,70})['\"`]")
        go_test_rx = re.compile(r"^\s*func\s+(Test[A-Za-z0-9_]{2,})\s*\(")
        helper_rx = re.compile(r"^\s*(?:export\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]{3,})")
        last_it_line = -999
        for idx0, ln in enumerate(src_lines):
            m = desc_rx.match(ln)
            if m:
                lbl = "describe:" + re.sub(r"\s+", " ", m.group(1).strip())[:48]
                _add(idx0 + 1, lbl)
                last_it_line = idx0 + 1
                continue
            m2 = go_test_rx.match(ln) or helper_rx.match(ln)
            if m2 and m2.group(1) not in OUTLINE_STOPWORDS:
                _add(idx0 + 1, m2.group(1))
                last_it_line = idx0 + 1
                continue
            if (idx0 + 1) - last_it_line >= 220:
                m3 = it_rx.match(ln)
                if m3:
                    lbl = "it:" + re.sub(r"\s+", " ", m3.group(1).strip())[:48]
                    _add(idx0 + 1, lbl)
                    last_it_line = idx0 + 1
    else:
        decl_rx = re.compile(
            r"^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?(?:class|interface|enum|type|async\s+function|function|def|func(?:\s+\([^)]+\))?|pub(?:\([^)]+\))?\s+(?:async\s+)?(?:fn|struct|enum|trait))\s+([A-Za-z_][A-Za-z0-9_]{2,})"
        )
        method_rx = re.compile(
            r"^\s*(?:public\s+|private\s+|protected\s+|static\s+|override\s+|async\s+)+([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:<[^>]+>)?\s*\("
        )
        plain_method_rx = re.compile(
            r"^  (?:  )?([a-z][A-Za-z0-9_]{3,})\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?::\s*[^{=;]+)?\{"
        )
        nested_const_fn_rx = re.compile(
            r"^\s*(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*(?::[^=]+)?=\s*(?:async\s*)?(?:\(|useCallback\s*\(|useMemo\s*\()"
        )
        for idx0, ln in enumerate(src_lines):
            m = decl_rx.match(ln) or method_rx.match(ln) or plain_method_rx.match(ln) or nested_const_fn_rx.match(ln)
            if not m:
                continue
            sym = m.group(1).strip()
            if sym in OUTLINE_STOPWORDS:
                continue
            _add(idx0 + 1, sym)

        # Sparse fallback landmarks ONLY inside >400-line gaps of >=1000-line monolith methods / JSX render blocks
        if len(src_lines) >= LARGE_FILE_LINE_THRESHOLD:
            sec_comment_rx = re.compile(
                r"^\s*(?://|/\*)\s*(?:={3,}|-{3,}|(?:Phase|Step|Section|Stage)\s+\d+[:.\s-]|\d+\.\s+)\s*([^\n*]{3,42})",
                re.I,
            )
            jsx_landmark_rx = re.compile(
                r"^\s*(?:return\s*\(?\s*)?<(?:TabsContent|section|Dialog|Drawer|Modal)\b[^>]*(?:value|id|aria-label)=['\"]([^'\"]{2,36})['\"]"
            )
            boundaries = [1, *(ln_no for ln_no, _ in found), len(src_lines)]
            extras: list[tuple[int, str]] = []
            for g_i in range(len(boundaries) - 1):
                g_lo, g_hi = boundaries[g_i], boundaries[g_i + 1]
                if g_hi - g_lo < 400:
                    continue
                last_pick = g_lo
                for ln_no in range(g_lo + 1, g_hi):
                    if ln_no - last_pick < 220:
                        continue
                    raw_ln = src_lines[ln_no - 1]
                    ms = sec_comment_rx.match(raw_ln)
                    if ms:
                        lbl = "sec:" + re.sub(r"[-=\s*]+$", "", ms.group(1).strip())[:36]
                        if len(lbl) > 5 and lbl not in seen:
                            seen.add(lbl)
                            extras.append((ln_no, lbl))
                            last_pick = ln_no
                        continue
                    mj = jsx_landmark_rx.match(raw_ln)
                    if mj:
                        lbl = "jsx:" + mj.group(1).strip()[:36]
                        if lbl not in seen:
                            seen.add(lbl)
                            extras.append((ln_no, lbl))
                            last_pick = ln_no
            if extras:
                found = sorted(found + extras, key=lambda x: x[0])

    if len(found) <= cap:
        return [f"L{ln} {sym}" for ln, sym in found]

    if not near_lines:
        # Evenly-spaced stride anchors across the entire file (preserving head & tail)
        if cap <= 1:
            return [f"L{found[0][0]} {found[0][1]}"]
        step = (len(found) - 1) / float(cap - 1)
        picked: list[tuple[int, str]] = []
        seen_idx: set[int] = set()
        for k in range(cap):
            i = min(len(found) - 1, round(k * step))
            if i not in seen_idx:
                seen_idx.add(i)
                picked.append(found[i])
        return [f"L{ln} {sym}" for ln, sym in picked]

    # Keep the file's primary anchor (first class/header) + declarations closest to modified hunk lines
    selected: dict[int, str] = {found[0][0]: found[0][1]}
    ranked = sorted(
        found[1:],
        key=lambda item: (min(abs(item[0] - nl) for nl in near_lines), item[0]),
    )
    for ln, sym in ranked:
        if len(selected) >= cap:
            break
        selected[ln] = sym
    return [f"L{ln} {sym}" for ln, sym in sorted(selected.items())]


def _norm_repo_rel(raw_path: str) -> str:
    s = raw_path.replace("\\", "/").strip()
    if not s:
        return ""
    norm = posixpath.normpath(s).lstrip("/")
    return "" if norm == "." else norm


def matches_path_filter(rel_path: str, path_filters: list[str]) -> bool:
    if not path_filters:
        return True
    norm = _norm_repo_rel(rel_path)
    for pf in path_filters:
        clean_pf = _norm_repo_rel(pf)
        if not clean_pf or norm == clean_pf or norm.startswith(clean_pf + "/"):
            return True
    return False


def detect_stack(repo: Path) -> dict:
    return {
        "go": (repo / "go.mod").is_file() or (repo / "go.work").is_file(),
        "bun": (repo / "bun.lock").is_file() or (repo / "bun.lockb").is_file() or (repo / "web/bun.lock").is_file() or (repo / "web/bun.lockb").is_file(),
        "pnpm": (repo / "pnpm-lock.yaml").is_file(),
        "prisma": (repo / "prisma/schema.prisma").is_file() or any(repo.glob("apps/*/prisma/schema.prisma")),
        "supabase_migrations": (repo / "supabase/migrations").is_dir(),
    }


def parse_tracked_diff_by_file(diff_body: str) -> list[tuple[str, list[str]]]:
    """Split unified git diff into [(rel_path, lines), ...] blocks."""
    blocks: list[tuple[str, list[str]]] = []
    cur_file = ""
    cur_lines: list[str] = []
    for ln in diff_body.splitlines():
        if ln.startswith("diff --git "):
            if cur_file and cur_lines:
                blocks.append((cur_file, cur_lines))
            m = re.search(r" b/(.+)$", ln)
            cur_file = m.group(1).strip().strip('"') if m else "unknown"
            cur_lines = [ln]
        else:
            if cur_file:
                cur_lines.append(ln)
    if cur_file and cur_lines:
        blocks.append((cur_file, cur_lines))
    return blocks


HUNK_HEADER_RE = re.compile(r"^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@(?:\s+(.*))?$")
CTRL_DECO_RE = re.compile(r"@Controller\(\s*(.+?)\s*\)")
PROCESSOR_DECO_RE = re.compile(r"@Processor\(\s*['\"]([A-Za-z0-9_.:-]{4,64})['\"]")
INJECT_QUEUE_RE = re.compile(r"@InjectQueue\(\s*['\"]([A-Za-z0-9_.:-]{4,64})['\"]")
ON_EVENT_DECO_RE = re.compile(r"@OnEvent\(\s*['\"]([A-Za-z0-9_.:-]{5,64})['\"]")
EVENT_EMIT_RE = re.compile(r"\.emit(?:Async)?\(\s*['\"]([A-Za-z0-9_.:-]{5,64})['\"]")
I18N_JSON_PATH_RE = re.compile(r"(?:^|/)(?:i18n|locales?)/[^/]+\.json$", re.I)
QUOTED_STR_RE = re.compile(r"['\"]([^'\"]+)['\"]")
HTTP_DECO_RE = re.compile(r"@(?:Get|Post|Put|Patch|Delete)\(\s*['\"]?([^'\")]*)['\"]?\s*\)")
GO_GROUP_DEF_RE = re.compile(r"\b([A-Za-z_]\w*)\s*(?::=|=)\s*([A-Za-z_]\w*)\.Group\(\s*['\"]([^'\"]+)['\"]")
GO_GROUP_USE_RE = re.compile(r"\b([A-Za-z_]\w*)\.(?:GET|POST|PUT|PATCH|DELETE|Any|Handle)\(\s*['\"]([^'\"]+)['\"]")
MULTILINE_METHOD_START_RE = re.compile(
    r"^\s*(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|async\s+)*([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:<[^>]+>)?\s*\([^)]*$"
)
SRC_FUNC_PATTERNS = [
    re.compile(r"^\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:\[[^\]]+\])?\s*\("),
    re.compile(r"^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]{3,})"),
    re.compile(r"^\s*(?:public\s+|private\s+|protected\s+|static\s+|readonly\s+|override\s+|async\s+)+([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:<[^>]+>)?\s*\("),
    re.compile(r"^\s*([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:<[^>]+>)?\s*\([^;]*\)\s*(?::\s*[^{=]+)?\{"),
    re.compile(r"^\s*(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*=\s*(?:async\s*)?\("),
    re.compile(r"^\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*\("),
    re.compile(r"^\s*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]{3,})"),
]


def extract_controller_prefixes(line: str) -> list[str]:
    """Parse @Controller('v1/x'), @Controller(['v1/batch', 'v1/batches']), or @Controller({ path: ... })."""
    m = CTRL_DECO_RE.search(line)
    if not m:
        return []
    inner = m.group(1).strip()
    if inner.startswith("{"):
        pm = re.search(r"\bpath\s*:\s*(\[[^\]]+\]|['\"][^'\"]+['\"])", inner)
        if not pm:
            return []
        inner = pm.group(1)
    prefixes = []
    for raw in QUOTED_STR_RE.findall(inner):
        cleaned = "/" + raw.strip("/") if raw.strip("/") else ""
        if cleaned and cleaned not in prefixes:
            prefixes.append(cleaned)
    return prefixes


def _indent_width(line: str) -> int:
    expanded = line.expandtabs(4)
    return len(expanded) - len(expanded.lstrip())


def _match_src_func(line: str, src_lines: list[str] | None = None, line_idx: int = -1) -> str:
    for pat in SRC_FUNC_PATTERNS:
        m = pat.search(line)
        if m:
            sym = m.group(1).strip()
            if sym not in STOPWORDS:
                return sym
    if src_lines is not None and line_idx >= 0:
        mm = MULTILINE_METHOD_START_RE.match(line)
        if mm:
            sym = mm.group(1).strip()
            if sym not in STOPWORDS and sym not in OUTLINE_STOPWORDS:
                # Confirm closing `)` + `{` within the next 10 lines (Prettier multiline method signature)
                lookahead = "\n".join(src_lines[line_idx : min(len(src_lines), line_idx + 12)])
                if re.search(r"\)\s*(?::\s*[^{=;]+)?\{", lookahead):
                    return sym
    return ""


def _add_candidate(
    candidates: dict[str, int], sym: str, weight: int, *, allow_dotted: bool = False
) -> None:
    sym = sym.strip()
    base = sym.split(".")[-1].strip("/")
    if not sym or sym in STOPWORDS:
        return
    if allow_dotted:
        if len(sym) < 4:
            return
    else:
        if base in STOPWORDS or len(base) < 4:
            return
    if base.startswith("Test") and len(base) > 4:
        candidates[sym] = candidates.get(sym, 0) + 1
    else:
        candidates[sym] = candidates.get(sym, 0) + weight


def _extract_i18n_dotted_keys(
    src_lines: list[str],
    mod_new_lines: set[int],
    del_keys_at_line: dict[int, list[tuple[int, str]]],
    max_keys: int = 12,
) -> list[str]:
    """Recover enclosing dotted JSON keys (e.g. 'billingGuard.title') for edited/deleted lines in i18n/*.json."""
    if (not mod_new_lines and not del_keys_at_line) or not src_lines:
        return []
    key_rx = re.compile(r'^(\s*)"([A-Za-z0-9_.-]{1,64})"\s*:\s*(.*)$')
    close_rx = re.compile(r"^(\s*)\},?\s*$")
    stack: list[tuple[int, str]] = []
    out: list[str] = []
    seen: set[str] = set()
    max_target = max([*(mod_new_lines or {0}), *(del_keys_at_line.keys() or {0})])

    def _push_key(full_k: str) -> None:
        if (("." in full_k and len(full_k) >= 6) or (len(full_k) >= 10 and full_k not in STOPWORDS)) and full_k not in seen:
            seen.add(full_k)
            out.append(full_k)

    for idx0, ln in enumerate(src_lines):
        ln_no = idx0 + 1
        if ln_no > max_target and not del_keys_at_line.get(ln_no):
            break
        if ln_no in del_keys_at_line:
            for d_ind, d_key in del_keys_at_line[ln_no]:
                pfx = [k for s_ind, k in stack if s_ind < d_ind]
                _push_key(".".join([*pfx, d_key]))
                if len(out) >= max_keys:
                    return out
        cm = close_rx.match(ln)
        if cm:
            c_ind = len(cm.group(1).expandtabs(2))
            while stack and stack[-1][0] >= c_ind:
                stack.pop()
            continue
        m = key_rx.match(ln)
        if not m:
            continue
        ind = len(m.group(1).expandtabs(2))
        kname = m.group(2)
        rhs = m.group(3).strip()
        while stack and stack[-1][0] >= ind:
            stack.pop()
        if rhs.startswith("{") and not rhs.rstrip(",").endswith("}"):
            stack.append((ind, kname))
            if ln_no in mod_new_lines and len(stack) >= 2:
                _push_key(".".join(k for _, k in stack))
        elif ln_no in mod_new_lines:
            _push_key(".".join([*(k for _, k in stack), kname]))
        if len(out) >= max_keys:
            break
    return out


def _camel_prisma_accessor(model_name: str) -> str:
    if not model_name or len(model_name) < 2:
        return ""
    return model_name[0].lower() + model_name[1:]


def _derive_nextjs_api_route(rel_path: str) -> str:
    """Derive static Next.js App Router API route prefix (e.g. apps/admin-web/app/api/admin/keys/[id]/route.ts -> /api/admin/keys)."""
    norm = rel_path.replace("\\", "/")
    m = re.search(r"(?:^|/)app(/api(?:/[^/]+)*)/route\.(?:ts|tsx|js|jsx|mjs)$", norm)
    if not m:
        return ""
    segs = [s for s in m.group(1).split("/") if s]
    static_segs: list[str] = []
    for s in segs:
        if s.startswith("[") or s.startswith("("):
            break
        static_segs.append(s)
    route = "/" + "/".join(static_segs)
    return route if len(route) >= 8 else ""


def extract_symbols_from_blocks(
    repo: Path, blocks: list[tuple[str, list[str]]], max_symbols: int
) -> tuple[list[str], dict[str, set[int]]]:
    candidates: dict[str, int] = {}
    file_mod_lines: dict[str, set[int]] = {}
    has_prod_blocks = any(
        not is_test_or_fixture_path(rp) and not rp.lower().endswith((".md", ".txt"))
        for rp, _ in blocks
    )
    patterns = [
        (re.compile(r"^[+-]\s*func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]{3,})\s*(?:\[[^\]]+\])?\s*\("), 6),
        (re.compile(r"^[+-]\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z_][A-Za-z0-9_]{3,})"), 5),
        (re.compile(r"^[+-]\s*(?:export\s+)?(?:abstract\s+)?(?:class|interface|type|enum)\s+([A-Za-z_][A-Za-z0-9_]{3,})"), 5),
        (re.compile(r"^[+-]\s*(?:public|private|protected|async)\s+([A-Za-z_][A-Za-z0-9_]{4,})\s*\("), 4),
        (re.compile(r"^[+-]\s*(?:export\s+)?const\s+([A-Za-z_][A-Za-z0-9_]{4,})\s*=\s*(?:async\s*)?\("), 4),
        (re.compile(r"^[+-]\s*(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]{3,})\s*\("), 5),
        (re.compile(r"^[+-]\s*(?:pub(?:\([^)]+\))?\s+)?(?:async\s+)?(?:fn|struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]{3,})"), 5),
        (re.compile(r"CREATE\s+(?:OR\s+REPLACE\s+)?(?:FUNCTION|TRIGGER|TABLE|VIEW)\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_.]{4,})", re.I), 5),
        # Routes require leading `/` and length >= 6 so `@Post('videos')` never degrades into bare `videos`
        (re.compile(r"@(?:Get|Post|Put|Patch|Delete)\(\s*['\"](/[^'\"]{5,})['\"]\s*\)"), 4),
        (re.compile(r"\.(?:GET|POST|PUT|PATCH|DELETE)\(\s*['\"](/[^'\"]{5,})['\"]\s*,"), 4),
    ]
    openapi_path_diff_rx = re.compile(r"^[+-]\s{1,4}(/(?:v\d+|admin|internal|api|oauth|auth|webhook)[^\s:#'\"{}]*(?:/[^\s:#'\"]+)*):\s*$")
    openapi_schema_diff_rx = re.compile(r"^[+-]\s{4}([A-Z][A-Za-z0-9_]{4,56}):\s*$")
    prisma_decl_rx = re.compile(r"^\s*(?:model|enum|type|view)\s+([A-Za-z_][A-Za-z0-9_]{2,})\s*\{")
    prisma_map_rx = re.compile(r"@@map\(\s*['\"]([A-Za-z0-9_]{4,})['\"]\s*\)")

    for rel_path, lines in blocks:
        if rel_path.lower().endswith((".md", ".txt")):
            continue
        is_test_block = is_test_or_fixture_path(rel_path)
        skip_sym_extract = has_prod_blocks and is_test_block
        ext_l = Path(rel_path).suffix.lower()
        is_i18n_json = ext_l == ".json" and bool(I18N_JSON_PATH_RE.search(rel_path.replace("\\", "/")))
        i18n_del_key_rx = re.compile(r'^-(\s*)"([A-Za-z0-9_.-]{1,64})"\s*:\s*([^{\s].*)$')
        del_i18n_keys: dict[int, list[tuple[int, str]]] = {}

        mod_new_lines: set[int] = set()
        cur_new_ln: int | None = None
        for line in lines:
            hm = HUNK_HEADER_RE.match(line)
            if hm:
                cur_new_ln = int(hm.group(3))
                if not skip_sym_extract:
                    hunk_ctx = (hm.group(5) or "").strip()
                    if hunk_ctx:
                        ctx_fn = _match_src_func(hunk_ctx)
                        if ctx_fn:
                            _add_candidate(candidates, ctx_fn, 3)
                continue
            if cur_new_ln is not None:
                if line.startswith("+") and not line.startswith("+++"):
                    mod_new_lines.add(cur_new_ln)
                    cur_new_ln += 1
                elif line.startswith("-") and not line.startswith("---"):
                    if is_i18n_json and not skip_sym_extract:
                        dm_i18n = i18n_del_key_rx.match(line)
                        if dm_i18n:
                            del_i18n_keys.setdefault(max(1, cur_new_ln), []).append(
                                (len(dm_i18n.group(1).expandtabs(2)), dm_i18n.group(2))
                            )
                    else:
                        mod_new_lines.add(max(1, cur_new_ln))
                elif not line.startswith("\\"):
                    cur_new_ln += 1
            if skip_sym_extract or not (line.startswith("+") or line.startswith("-")) or line.startswith("+++") or line.startswith("---"):
                continue
            if ext_l in {".yaml", ".yml"}:
                mp = openapi_path_diff_rx.match(line)
                if mp:
                    raw_rt = mp.group(1).strip()
                    static_rt = raw_rt.split("{", 1)[0].rstrip("/") or raw_rt
                    if len(static_rt) >= 6:
                        _add_candidate(candidates, static_rt, 5)
                    continue
                ms = openapi_schema_diff_rx.match(line)
                if ms:
                    _add_candidate(candidates, ms.group(1).strip(), 4)
                    continue
            elif ext_l == ".prisma":
                mm = prisma_map_rx.search(line)
                if mm:
                    _add_candidate(candidates, mm.group(1).strip(), 4)
            elif is_i18n_json:
                continue
            else:
                for pat, weight in patterns:
                    for m in pat.finditer(line):
                        _add_candidate(candidates, m.group(1), weight)
                for rx, w, req_sep in (
                    (PROCESSOR_DECO_RE, 5, False),
                    (INJECT_QUEUE_RE, 5, False),
                    (ON_EVENT_DECO_RE, 5, False),
                    (EVENT_EMIT_RE, 4, True),
                ):
                    for em in rx.finditer(line):
                        val = em.group(1).strip()
                        if req_sep and not any(ch in val for ch in ".-_:"):
                            continue
                        _add_candidate(candidates, val, w, allow_dotted=True)

        if mod_new_lines:
            file_mod_lines[rel_path] = mod_new_lines
        if skip_sym_extract:
            continue

        # Derive Next.js App Router BFF route prefix (e.g. apps/admin-web/app/api/admin/keys/route.ts -> /api/admin/keys)
        bff_rt = _derive_nextjs_api_route(rel_path)
        if bff_rt:
            _add_candidate(candidates, bff_rt, 5)

        fp = repo / rel_path
        # Recover modified/deleted dotted i18n keys (e.g. 'billingGuard.title') so callers.md finds React t('...') callers
        # Cap at 4 keys/file with cross-layer weight 7 so mixed 25-file UI commits don't starve i18n seams (nor vice versa).
        if is_i18n_json and (mod_new_lines or del_i18n_keys) and fp.is_file():
            try:
                if fp.stat().st_size <= SYMBOL_SCAN_CAP_BYTES:
                    src_lines = fp.read_text(encoding="utf-8", errors="replace").splitlines()
                    for dk in _extract_i18n_dotted_keys(src_lines, mod_new_lines, del_i18n_keys, max_keys=4):
                        _add_candidate(candidates, dk, 7, allow_dotted=True)
            except Exception:
                pass

        # Recover enclosing Prisma model/enum or OpenAPI path when edits land inside an existing block
        if mod_new_lines and fp.is_file() and ext_l in {".prisma", ".yaml", ".yml"}:
            try:
                if fp.stat().st_size <= SYMBOL_SCAN_CAP_BYTES:
                    src_lines = fp.read_text(encoding="utf-8", errors="replace").splitlines()
                    if ext_l == ".prisma":
                        for ml in sorted(mod_new_lines):
                            for k in range(min(ml - 1, len(src_lines) - 1), max(-1, ml - 160), -1):
                                mp = prisma_decl_rx.match(src_lines[k])
                                if mp:
                                    mname = mp.group(1).strip()
                                    _add_candidate(candidates, mname, 5)
                                    camel = _camel_prisma_accessor(mname)
                                    if camel and camel != mname:
                                        _add_candidate(candidates, camel, 4)
                                    break
                    else:
                        oa_path_src_rx = re.compile(r"^  (/(?:v\d+|admin|internal|api|oauth|auth|webhook)[^\s:#'\"]+):\s*$")
                        for ml in sorted(mod_new_lines):
                            for k in range(min(ml - 1, len(src_lines) - 1), max(-1, ml - 200), -1):
                                mo = oa_path_src_rx.match(src_lines[k])
                                if mo:
                                    raw_rt = mo.group(1).strip()
                                    static_rt = raw_rt.split("{", 1)[0].rstrip("/") or raw_rt
                                    if len(static_rt) >= 6:
                                        _add_candidate(candidates, static_rt, 5)
                                    break
            except Exception:
                pass

        # Recover enclosing outer function (indent-aware with brace-bounded col-0 template fallback) & attached HTTP decorators / Go route groups
        if mod_new_lines and fp.is_file() and ext_l in {".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".rs"}:
            try:
                if fp.stat().st_size <= SYMBOL_SCAN_CAP_BYTES:
                    src_lines = fp.read_text(encoding="utf-8", errors="replace").splitlines()
                    ctrl_scopes: list[tuple[int, list[str]]] = []
                    proc_scopes: list[tuple[int, str]] = []
                    go_groups: dict[str, str] = {}
                    touched_go_groups: set[str] = set()
                    for idx0, sl in enumerate(src_lines):
                        c_pfxs = extract_controller_prefixes(sl)
                        if c_pfxs:
                            ctrl_scopes.append((idx0, c_pfxs))
                        pm_proc = PROCESSOR_DECO_RE.search(sl)
                        if pm_proc:
                            proc_scopes.append((idx0, pm_proc.group(1).strip()))
                        gm = GO_GROUP_DEF_RE.search(sl)
                        if gm:
                            g_var, g_parent, g_tail = gm.groups()
                            go_groups[g_var] = go_groups.get(g_parent, "").rstrip("/") + "/" + g_tail.lstrip("/")
                            if (idx0 + 1) in mod_new_lines:
                                touched_go_groups.add(g_var)
                    if touched_go_groups:
                        for sl in src_lines:
                            um = GO_GROUP_USE_RE.search(sl)
                            if um and um.group(1) in touched_go_groups:
                                full_rt = go_groups[um.group(1)].rstrip("/") + "/" + um.group(2).lstrip("/")
                                if full_rt.startswith("/") and len(full_rt) >= 6:
                                    _add_candidate(candidates, full_rt, 4)
                    seen_enclosing_fns: set[str] = set()
                    for ml in sorted(mod_new_lines):
                        if ml < 1 or ml > len(src_lines):
                            continue
                        target_line = src_lines[ml - 1]
                        if not target_line.strip():
                            continue
                        cur_ind = _indent_width(target_line)
                        own_fn = _match_src_func(target_line, src_lines, ml - 1)
                        decl_idx = (ml - 1) if own_fn else -1
                        if not own_fn:
                            for k in range(ml - 2, -1, -1):
                                cand_line = src_lines[k]
                                if not cand_line.strip() or cand_line.lstrip().startswith(("#", "//", "/*", "*")):
                                    continue
                                if _indent_width(cand_line) < cur_ind:
                                    fn_name = _match_src_func(cand_line, src_lines, k)
                                    if fn_name:
                                        own_fn = fn_name
                                        decl_idx = k
                                        break
                        if not own_fn and cur_ind == 0:
                            # Fallback for col-0 lines inside multi-line template strings / raw SQL blocks;
                            # stop immediately if brace depth closes out of the enclosing block so top-level
                            # imports/constants are never misattributed to the preceding function.
                            brace_balance = 0
                            for k in range(ml - 2, max(-1, ml - 250), -1):
                                cand_line = src_lines[k]
                                stripped_c = cand_line.lstrip()
                                if not stripped_c or stripped_c.startswith(("#", "//", "/*", "*")):
                                    continue
                                if _indent_width(cand_line) == 0 and stripped_c.startswith(("import ", "export ", "const ", "let ", "var ")) and "`" not in cand_line and not stripped_c.startswith(("export function ", "export async function ", "export default function ")):
                                    break
                                fn_name = _match_src_func(cand_line, src_lines, k)
                                if fn_name:
                                    own_fn = fn_name
                                    decl_idx = k
                                    break
                                brace_balance += cand_line.count("}") - cand_line.count("{")
                                if brace_balance > 0 and stripped_c.startswith("}") and _indent_width(cand_line) == 0:
                                    break
                        if own_fn and own_fn not in seen_enclosing_fns:
                            seen_enclosing_fns.add(own_fn)
                            _add_candidate(candidates, own_fn, 5)
                            # Find nearest preceding @Controller(...) prefixes for decl_idx
                            active_prefixes = [""]
                            for c_idx, c_pfxs in ctrl_scopes:
                                if c_idx <= decl_idx:
                                    active_prefixes = c_pfxs
                                else:
                                    break
                            # Attach nearest preceding @Processor('queue-name') when editing inside a BullMQ worker method
                            active_proc = ""
                            for p_idx, p_name in proc_scopes:
                                if p_idx <= decl_idx:
                                    active_proc = p_name
                                else:
                                    break
                            if active_proc:
                                _add_candidate(candidates, active_proc, 7, allow_dotted=True)
                            # Check contiguous decorators immediately above decl_idx (e.g. NestJS @Post('videos'), @OnEvent('...'))
                            d_idx = decl_idx - 1
                            while d_idx >= 0 and src_lines[d_idx].lstrip().startswith("@"):
                                dm = HTTP_DECO_RE.search(src_lines[d_idx])
                                if dm:
                                    sub_p = dm.group(1).strip("/")
                                    for c_pfx in active_prefixes:
                                        full_p = (c_pfx.rstrip("/") + "/" + sub_p).rstrip("/") if sub_p else c_pfx
                                        if not full_p.startswith("/"):
                                            full_p = "/" + full_p
                                        if len(full_p) >= 6:
                                            _add_candidate(candidates, full_p, 6)
                                oev = ON_EVENT_DECO_RE.search(src_lines[d_idx])
                                if oev:
                                    _add_candidate(candidates, oev.group(1).strip(), 7, allow_dotted=True)
                                d_idx -= 1
            except Exception:
                pass

    ranked = sorted(candidates.items(), key=lambda kv: (-kv[1], kv[0]))
    return [sym for sym, _ in ranked[:max_symbols]], file_mod_lines


def discover_repo_context(
    repo: Path, touched_files: list[str], phase: str
) -> tuple[list[str], list[str], list[str], list[str]]:
    """Generic repo rule & phase-skill discovery (zero hardcoded repo-specific filenames)."""
    existing_rules: list[str] = []
    if (repo / "AGENTS.md").is_file():
        existing_rules.append(str(repo / "AGENTS.md"))

    # Discover any ancestor `<subdir>/AGENTS.md` along touched file paths
    checked_ancestors: set[Path] = set()
    for tf in touched_files:
        parent = Path(tf).parent
        while str(parent) not in ("", "."):
            if parent not in checked_ancestors:
                checked_ancestors.add(parent)
                cand = repo / parent / "AGENTS.md"
                if cand.is_file() and str(cand) not in existing_rules:
                    existing_rules.append(str(cand))
            parent = parent.parent

    rules_dir = repo / ".agents/rules"
    if rules_dir.is_dir():
        for rp in sorted(rules_dir.glob("*.md")):
            if rp.is_file():
                existing_rules.append(str(rp))

    # Match ONLY `.agents/skills/` entries belonging to the active `--phase`
    phase_skills: list[str] = []
    optional_escalation_skills: list[str] = []
    skills_dir = repo / ".agents/skills"
    if skills_dir.is_dir():
        patterns = PHASE_SKILL_PATTERNS.get(phase, ())
        for pat in patterns:
            for sp in sorted(skills_dir.glob(f"{pat}/SKILL.md")):
                s_str = str(sp)
                if "/global_" not in s_str and s_str not in phase_skills:
                    phase_skills.append(s_str)
        if phase == "review":
            for pat in ESCALATION_REVIEW_PATTERNS:
                for sp in sorted(skills_dir.glob(f"{pat}/SKILL.md")):
                    s_str = str(sp)
                    if "/global_" not in s_str and s_str not in optional_escalation_skills:
                        optional_escalation_skills.append(s_str)

    # Summarize touched top-level / 2nd-level directories
    dirs: set[str] = set()
    for tf in touched_files:
        p_parts = Path(tf).parent.parts
        if len(p_parts) >= 2:
            dirs.add(f"{p_parts[0]}/{p_parts[1]}/")
        elif len(p_parts) == 1:
            dirs.add(f"{p_parts[0]}/")
        else:
            dirs.add("./")

    return existing_rules, phase_skills, optional_escalation_skills, sorted(dirs)


def is_infra_or_schema_file(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/")
    p = Path(norm)
    name_l = p.name.lower()
    if p.suffix.lower() == ".prisma":
        return True
    if name_l == "dockerfile" or name_l.startswith("dockerfile."):
        return True
    if name_l.startswith("docker-compose") and p.suffix.lower() in {".yml", ".yaml"}:
        return True
    if norm.startswith(".github/workflows/") and p.suffix.lower() in {".yml", ".yaml"}:
        return True
    return False


def build_audit_all_inventory(
    repo: Path, head_sha: str, short_sha: str, branch: str, phase: str, path_filters: list[str]
) -> dict:
    """Build a module-sharded full-repo inventory for Stage-0 `deep all` (never silently falls back to HEAD~1)."""
    ls_out = run_git(repo, ["ls-files", "-z"], step="ls-files")
    all_tracked = [p for p in ls_out.split("\0") if p.strip()]
    file_records: list[tuple[str, int, int]] = []  # (rel_f, n_lines, fsize)
    coarse_counts: dict[str, list[int]] = {}  # prefix -> [files, lines]
    large_files: list[dict] = []
    seed_or_data_files: list[dict] = []
    dense_files: list[dict] = []
    files_over_500kb: list[dict] = []
    scanned_files: list[str] = []
    infra_schema_files: list[str] = []
    code_exts = {".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".rs", ".sql"}

    for rel_f in all_tracked:
        if should_skip_path(rel_f) or is_sensitive_filename(rel_f) or is_doc_path(rel_f) or is_generated_artifact(rel_f) or is_test_or_fixture_path(rel_f):
            continue
        if not matches_path_filter(rel_f, path_filters):
            continue
        fp = repo / rel_f
        if not fp.is_file():
            continue
        try:
            fsize = fp.stat().st_size
        except OSError:
            continue
        if fsize > STRUCTURED_PATCH_BYTES:
            files_over_500kb.append({"file": rel_f, "bytes": fsize})
        is_infra = is_infra_or_schema_file(rel_f)
        if fp.suffix.lower() not in code_exts and not is_infra:
            continue
        if is_infra:
            infra_schema_files.append(rel_f)
        scanned_files.append(rel_f)
        n_lines = 0
        is_seed_data = bool(SEED_OR_DATA_PATH_RE.search(rel_f.replace("\\", "/")))
        if fsize <= SYMBOL_SCAN_CAP_BYTES:
            try:
                n_lines = len(fp.read_text(encoding="utf-8", errors="replace").splitlines())
            except Exception:
                n_lines = 0
            if n_lines >= LARGE_FILE_LINE_THRESHOLD:
                if is_seed_data:
                    seed_or_data_files.append({"file": rel_f, "lines": n_lines, "bytes": fsize})
                else:
                    large_files.append({"file": rel_f, "lines": n_lines, "bytes": fsize})
        if fsize > DENSE_FILE_BYTES:
            dense_files.append({
                "file": rel_f,
                "bytes": fsize,
                "lines": n_lines,
                "est_read_pages": max(2, math.ceil(fsize / READ_FILE_PAGE_BYTES)),
            })
        file_records.append((rel_f, n_lines, fsize))
        ckey = path_dir_prefix(rel_f) or "./"
        cc = coarse_counts.setdefault(ckey, [0, 0])
        cc[0] += 1
        cc[1] += n_lines

    # Monorepo-aware sharding: drill oversized 2-level buckets (>30 files or >15K LOC) into semantic sub-modules
    drill_prefixes = {
        k for k, (cnt, loc) in coarse_counts.items()
        if cnt > AUDIT_SHARD_DRILL_FILES or loc > AUDIT_SHARD_DRILL_LINES
    }
    shards: dict[str, dict] = {}
    shard_large_map: dict[str, list[dict]] = {}
    for rel_f, n_lines, fsize in file_records:
        ckey = path_dir_prefix(rel_f) or "./"
        shard_key = semantic_submodule_prefix(rel_f) if ckey in drill_prefixes else ckey
        bucket = shards.setdefault(shard_key, {"shard": shard_key, "files": 0, "lines": 0, "large_files": 0})
        bucket["files"] += 1
        bucket["lines"] += n_lines
        if n_lines >= LARGE_FILE_LINE_THRESHOLD and not SEED_OR_DATA_PATH_RE.search(rel_f.replace("\\", "/")):
            bucket["large_files"] += 1
            shard_large_map.setdefault(shard_key, []).append({"file": rel_f, "lines": n_lines})
    for sk, bucket in shards.items():
        if sk in shard_large_map:
            bucket["top_large_files"] = sorted(
                shard_large_map[sk], key=lambda x: (-x["lines"], x["file"])
            )[:5]

    # Recent 30-day churn hotspots (best-effort; empty on fresh/shallow repos)
    hotspot_counts: dict[str, int] = {}
    try:
        log_out = run_git(
            repo,
            ["log", "--since=30.days", "--name-only", "--pretty=format:"],
            step="log --since=30.days",
            allowed_codes=(0, 128),
        )
        for ln in log_out.splitlines():
            f = ln.strip()
            if not f or should_skip_path(f) or is_doc_path(f) or is_generated_artifact(f) or is_test_or_fixture_path(f):
                continue
            if matches_path_filter(f, path_filters):
                hotspot_counts[f] = hotspot_counts.get(f, 0) + 1
    except GitCommandError:
        pass

    hotspots = [
        {"file": f, "commits_30d": c}
        for f, c in sorted(hotspot_counts.items(), key=lambda kv: (-kv[1], kv[0]))[:20]
    ]
    # Pass ALL scanned files (deduped inside discover_repo_context by ancestor dir) so deep packages/web AGENTS.md are never truncated!
    existing_rules, phase_skills, optional_escalation_skills, _ = discover_repo_context(repo, scanned_files, phase)
    # Also discover any tracked **/AGENTS.md matching path_filters even if its dir had only docs/configs
    for rel_f in all_tracked:
        if Path(rel_f).name == "AGENTS.md" and matches_path_filter(rel_f, path_filters):
            abs_r = str(repo / rel_f)
            if (repo / rel_f).is_file() and abs_r not in existing_rules:
                existing_rules.append(abs_r)
    return {
        "ok": True,
        "audit_mode": "full_repo_inventory",
        "repo": str(repo),
        "branch": branch,
        "head_sha": head_sha,
        "short_sha": short_sha,
        "detected_stack": detect_stack(repo),
        "existing_rules": existing_rules,
        "phase_skills": phase_skills,
        "optional_escalation_skills": optional_escalation_skills,
        "code_file_count": len(scanned_files),
        "infra_schema_file_count": len(infra_schema_files),
        "infra_schema_files": sorted(infra_schema_files)[:40],
        "module_shards": sorted(shards.values(), key=lambda s: (-s["lines"], -s["files"], s["shard"])),
        "hotspots_30d": hotspots,
        "coverage": {
            "large_file_total": len(large_files),
            "large_files_over_1000_lines": sorted(large_files, key=lambda x: (-x["lines"], x["file"]))[:40],
            "seed_or_data_files": sorted(seed_or_data_files, key=lambda x: (-x["lines"], x["file"]))[:25],
            "dense_files_over_100kb": sorted(dense_files, key=lambda x: (-x["bytes"], x["file"]))[:40],
            "files_over_500kb": sorted(files_over_500kb, key=lambda x: (-x["bytes"], x["file"])),
        },
    }


def _dedup_list(items: list) -> list:
    out = []
    seen = set()
    for it in items:
        key = json.dumps(it, sort_keys=True, ensure_ascii=False) if isinstance(it, (dict, list)) else str(it)
        if key not in seen:
            seen.add(key)
            out.append(it)
    return out


def default_ledger_path(out_dir: Path, repo: Path, branch: str) -> Path:
    """Isolate default ledger per (repo, branch) so shared /tmp out_dirs never collide across repos/branches."""
    repo_hash = hashlib.sha256(str(repo.resolve()).encode("utf-8", errors="ignore")).hexdigest()[:8]
    safe_branch = re.sub(r"[^A-Za-z0-9._-]+", "_", (branch or "detached").strip())[:48] or "detached"
    return out_dir / f"session-ledger-{repo_hash}-{safe_branch}.json"


def load_or_update_ledger(
    ledger_path: Path,
    repo: Path,
    branch: str,
    head_sha: str,
    update_json: str = "",
) -> tuple[dict | None, bool]:
    """Persistently read/merge session-ledger JSON with flock concurrency safety and repo/branch isolation."""
    repo_str = str(repo.resolve())

    def _read_existing() -> tuple[dict, bool]:
        if not ledger_path.is_file():
            return {}, False
        try:
            data = json.loads(ledger_path.read_text(encoding="utf-8"))
        except Exception:
            return {}, False
        if not isinstance(data, dict):
            return {}, False
        stored_repo = str(data.get("repo") or "")
        stored_branch = str(data.get("branch") or "")
        if (stored_repo and stored_repo != repo_str) or (stored_branch and stored_branch != branch):
            return {}, True
        return data, False

    if not update_json.strip():
        existing, mismatch = _read_existing()
        return (existing if existing else None), mismatch

    patch = json.loads(update_json)
    if not isinstance(patch, dict):
        raise ValueError("--ledger-update-json must decode to a JSON object")

    ledger_path.parent.mkdir(parents=True, exist_ok=True)
    lock_path = ledger_path.with_name(ledger_path.name + ".lock")
    with open(lock_path, "a+", encoding="utf-8") as lf:
        if fcntl is not None:
            fcntl.flock(lf.fileno(), fcntl.LOCK_EX)
        try:
            existing, mismatch = _read_existing()
            ledger = {
                "schema_version": 1,
                "repo": repo_str,
                "branch": branch,
                "base_sha": existing.get("base_sha") or head_sha,
                "head_sha": head_sha,
                "task_paths": list(existing.get("task_paths") or []),
                "r1_defects": list(existing.get("r1_defects") or []),
                "accepted_residuals": list(existing.get("accepted_residuals") or []),
                "falsified_doubts": list(existing.get("falsified_doubts") or []),
                "infra_blockers": list(existing.get("infra_blockers") or []),
                "mode_e_batches": list(existing.get("mode_e_batches") or []),
                "round": existing.get("round") or "R1_BROAD_DISCOVERY",
                "updated_at": int(time.time()),
            }
            if patch.get("replace") is True:
                for k in ("task_paths", "r1_defects", "accepted_residuals", "falsified_doubts", "infra_blockers", "mode_e_batches"):
                    if k in patch and isinstance(patch[k], list):
                        ledger[k] = _dedup_list(patch[k])
            else:
                for k in ("task_paths", "r1_defects", "accepted_residuals", "falsified_doubts", "infra_blockers", "mode_e_batches"):
                    if k in patch and isinstance(patch[k], list):
                        ledger[k] = _dedup_list(ledger[k] + patch[k])
            for scalar_k in ("base_sha", "round"):
                if scalar_k in patch and patch[scalar_k]:
                    ledger[scalar_k] = patch[scalar_k]

            fd, tmp_p = tempfile.mkstemp(prefix=".ledger.", suffix=".tmp", dir=str(ledger_path.parent))
            try:
                with os.fdopen(fd, "w", encoding="utf-8") as f:
                    json.dump(ledger, f, ensure_ascii=False, indent=2)
                    f.write("\n")
                os.replace(tmp_p, ledger_path)
            finally:
                if os.path.exists(tmp_p):
                    try:
                        os.unlink(tmp_p)
                    except OSError:
                        pass
            return ledger, mismatch
        finally:
            if fcntl is not None:
                fcntl.flock(lf.fileno(), fcntl.LOCK_UN)


def walk_untracked_dir(repo: Path, rel_dir: str) -> list[str]:
    """Traverse an untracked directory while pruning SKIP_DIRS (e.g. node_modules/.next) in-place."""
    out: list[str] = []
    start = repo / rel_dir
    for cur_root, dirnames, filenames in os.walk(start):
        dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS)
        for fn in sorted(filenames):
            fp = Path(cur_root) / fn
            try:
                out.append(str(fp.relative_to(repo)).replace("\\", "/"))
            except ValueError:
                pass
    return out


_CLOSURE_CODE_EXTS = {".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"}
_CLOSURE_REGEX_PREFIX_CHARS = set("=([,{;:!?&|^~+-*%")
_CLOSURE_REGEX_PREFIX_KEYWORDS = {
    "return", "case", "throw", "typeof", "void", "in", "of", "yield", "await", "delete", "new", "else", "do",
}
_CLOSURE_STATIC_RE = re.compile(
    r"""(?:^|[;\n])[ \t]*(import|export)\s+(?:type\s+)?"""
    r"""((?:[A-Za-z_$][\w$]*\s*,\s*)?(?:\*(?:\s+as\s+[A-Za-z_$][\w$]*)?|\{[^};]*\}|[A-Za-z_$][\w$]*))"""
    r"""\s+from\s+(['"])(\.[^'"\r\n]+)\3"""
)
_CLOSURE_SIDE_EFFECT_RE = re.compile(r"""(?:^|[;\n])[ \t]*(import)\s+(['"])(\.[^'"\r\n]+)\2""")
_CLOSURE_DYNAMIC_RE = re.compile(r"""(?<![.\w$'"`])(import)\(\s*(['"])(\.[^'"\r\n]+)\2\s*(?:,|\))""")
_CLOSURE_REQUIRE_RE = re.compile(r"""(?<![.\w$'"`])(require)\(\s*(['"])(\.[^'"\r\n]+)\2\s*\)""")
_CLOSURE_NAMED_RE = re.compile(r"\{([\s\S]*?)\}")


def _scan_js_regex_end(source: str, start: int) -> int:
    in_class = False
    i = start + 1
    n = len(source)
    while i < n:
        ch = source[i]
        if ch in ("\n", "\r"):
            return -1
        if ch == "\\":
            i += 2
            continue
        if in_class:
            if ch == "]":
                in_class = False
        elif ch == "[":
            in_class = True
        elif ch == "/":
            end = i
            while end + 1 < n and source[end + 1].isalpha():
                end += 1
            return end
        i += 1
    return -1


def _mask_js_source(source: str) -> tuple[str, str]:
    masked: list[str] = []
    code_only: list[str] = []
    stack: list[list] = [["code", 0]]
    last_token = ""
    i = 0
    n = len(source)

    def push_both(c: str) -> None:
        masked.append(c)
        code_only.append(c)

    def push_blank(c: str) -> None:
        fill = "\n" if c == "\n" else " "
        masked.append(fill)
        code_only.append(fill)

    while i < n:
        ch = source[i]
        nxt = source[i + 1] if i + 1 < n else ""
        top = stack[-1]
        mode = top[0]

        if mode == "line":
            if ch == "\n":
                stack.pop()
                push_both("\n")
            else:
                push_blank(ch)
            i += 1
            continue
        if mode == "block":
            if ch == "*" and nxt == "/":
                push_blank(" ")
                push_blank(" ")
                i += 2
                stack.pop()
            else:
                push_blank(ch)
                i += 1
            continue
        if mode in ("single", "double"):
            q = "'" if mode == "single" else '"'
            masked.append(ch)
            code_only.append("\n" if ch == "\n" else " ")
            if ch == "\\" and i + 1 < n:
                masked.append(nxt)
                code_only.append("\n" if nxt == "\n" else " ")
                i += 2
            elif ch == q or ch == "\n":
                stack.pop()
                last_token = "string"
                i += 1
            else:
                i += 1
            continue
        if mode == "template":
            if ch == "\\" and i + 1 < n:
                push_blank(" ")
                push_blank(nxt)
                i += 2
            elif ch == "$" and nxt == "{":
                push_blank(" ")
                push_blank(" ")
                stack.append(["expr", 0])
                last_token = "{"
                i += 2
            elif ch == "`":
                push_blank(" ")
                stack.pop()
                last_token = "string"
                i += 1
            else:
                push_blank(ch)
                i += 1
            continue

        if ch == "/" and nxt == "/":
            push_blank(" ")
            push_blank(" ")
            stack.append(["line", 0])
            i += 2
            continue
        if ch == "/" and nxt == "*":
            push_blank(" ")
            push_blank(" ")
            stack.append(["block", 0])
            i += 2
            continue
        if ch == "`":
            push_blank(" ")
            stack.append(["template", 0])
            i += 1
            continue
        if ch in ("'", '"'):
            masked.append(ch)
            code_only.append(" ")
            stack.append(["single" if ch == "'" else "double", 0])
            i += 1
            continue
        if ch == "/" and (
            last_token in ("", "=>")
            or last_token in _CLOSURE_REGEX_PREFIX_CHARS
            or last_token in _CLOSURE_REGEX_PREFIX_KEYWORDS
        ):
            rx_end = _scan_js_regex_end(source, i)
            if rx_end > i:
                for k in range(i, rx_end + 1):
                    push_blank(source[k])
                i = rx_end + 1
                last_token = "regex"
                continue
        if mode == "expr":
            if ch == "{":
                top[1] += 1
                push_both(ch)
                last_token = "{"
                i += 1
                continue
            if ch == "}":
                if top[1] == 0:
                    push_blank(" ")
                    stack.pop()
                    i += 1
                    continue
                top[1] -= 1
                push_both(ch)
                last_token = "}"
                i += 1
                continue

        push_both(ch)
        if ch.isalpha() or ch in ("_", "$"):
            end = i
            while end + 1 < n and (source[end + 1].isalnum() or source[end + 1] in ("_", "$")):
                end += 1
                push_both(source[end])
            last_token = source[i:end + 1]
            i = end + 1
        elif ch == "=" and nxt == ">":
            push_both(nxt)
            last_token = "=>"
            i += 2
        else:
            if not ch.isspace():
                last_token = ch
            i += 1

    return "".join(masked), "".join(code_only)


def _extract_js_relative_imports(source: str) -> list[tuple[str, list[str]]]:
    masked, code_only = _mask_js_source(source)
    specs: list[tuple[str, list[str]]] = []

    def is_code_kw(m: re.Match, kw: str) -> bool:
        pos = m.start(1)
        return pos >= 0 and pos < len(code_only) and code_only[pos] == kw[0]

    for m in _CLOSURE_STATIC_RE.finditer(masked):
        if not is_code_kw(m, m.group(1)):
            continue
        clause = m.group(2)
        spec = m.group(4)
        names: list[str] = []
        nm = _CLOSURE_NAMED_RE.search(clause)
        if nm:
            for part in nm.group(1).split(","):
                cleaned = re.sub(r"^type\s+", "", part.strip())
                cleaned = re.sub(r"\s+as\s+[\s\S]+$", "", cleaned).strip()
                if re.match(r"^[A-Za-z_$][\w$]*$", cleaned):
                    names.append(cleaned)
        specs.append((spec, names))
    for m in _CLOSURE_SIDE_EFFECT_RE.finditer(masked):
        if is_code_kw(m, "import"):
            specs.append((m.group(3), []))
    for m in _CLOSURE_DYNAMIC_RE.finditer(masked):
        if is_code_kw(m, "import"):
            specs.append((m.group(3), []))
    for m in _CLOSURE_REQUIRE_RE.finditer(masked):
        if is_code_kw(m, "require"):
            specs.append((m.group(3), []))
    return specs


def _resolve_js_import_candidates(from_file: str, spec: str) -> list[str]:
    clean = re.split(r"[?#]", spec, maxsplit=1)[0]
    if not clean.startswith("."):
        return []
    is_dir_spec = clean in (".", "..") or clean.endswith("/")
    parent = posixpath.dirname(from_file.replace("\\", "/"))
    base = posixpath.normpath(clean if not parent or parent == "." else f"{parent}/{clean}").rstrip("/")
    if base.startswith("../") or base == "..":
        return []
    prefix = "" if base in ("", ".") else f"{base}/"
    cands: list[str] = []
    if not is_dir_spec and base not in ("", "."):
        cands.append(base)
        for ext in (".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".json", ".css"):
            cands.append(base + ext)
        if re.search(r"\.(?:js|jsx|mjs|cjs)$", base):
            stem = re.sub(r"\.(?:js|jsx|mjs|cjs)$", "", base)
            for ext in (".ts", ".tsx", ".mts", ".cts"):
                cands.append(stem + ext)
    for idx in ("index.ts", "index.tsx", "index.mts", "index.cts", "index.js", "index.jsx", "index.mjs", "index.cjs"):
        cands.append(prefix + idx)
    return list(dict.fromkeys(cands))


def _has_js_explicit_export(code_only: str, sym: str) -> bool:
    esc = re.escape(sym)
    if re.search(
        rf"(?<![A-Za-z0-9_$])export\s+(?:declare\s+)?(?:async\s+)?(?:const|let|var|function\s*\*?|class|interface|type|enum)\s+{esc}(?![A-Za-z0-9_$])",
        code_only,
    ):
        return True
    if re.search(rf"(?<![A-Za-z0-9_$])export\s+\*\s+as\s+{esc}(?![A-Za-z0-9_$])", code_only):
        return True
    for m in re.finditer(r"(?<![A-Za-z0-9_$])export\s+(?:type\s+)?\{([^}]*)\}", code_only):
        for part in m.group(1).split(","):
            cleaned = re.sub(r"^type\s+", "", part.strip())
            if not cleaned:
                continue
            as_parts = re.split(r"\s+as\s+", cleaned, maxsplit=1)
            exported = (as_parts[1] if len(as_parts) > 1 else as_parts[0]).strip()
            if exported == sym:
                return True
    for m in re.finditer(r"(?<![A-Za-z0-9_$])export\s+(?:const|let|var)\s+\{([^};]*)\}", code_only):
        for part in m.group(1).split(","):
            cleaned = re.sub(r"=[\s\S]*$", "", part.strip()).strip()
            if not cleaned:
                continue
            colon_parts = cleaned.split(":", 1)
            bound = (colon_parts[1] if len(colon_parts) > 1 else colon_parts[0]).strip()
            if bound == sym:
                return True
    return False


def find_missing_closure_deps(
    repo: Path,
    scoped_files: list[str],
    touched_set: set[str],
) -> list[dict]:
    """Detect unscoped untracked/added/deleted files or unscoped modified exports imported by --paths files."""
    js_scoped = [f for f in scoped_files if Path(f).suffix.lower() in _CLOSURE_CODE_EXTS]
    if not js_scoped:
        return []

    wt_text_cache: dict[str, str] = {}
    wt_code_cache: dict[str, str] = {}
    head_code_cache: dict[str, str] = {}

    def read_wt_text(rel_p: str) -> str:
        if rel_p not in wt_text_cache:
            fp = repo / rel_p
            try:
                wt_text_cache[rel_p] = (
                    fp.read_text(encoding="utf-8", errors="replace")
                    if fp.is_file() and fp.stat().st_size <= SYMBOL_SCAN_CAP_BYTES
                    else ""
                )
            except OSError:
                wt_text_cache[rel_p] = ""
        return wt_text_cache[rel_p]

    def read_wt_code_only(rel_p: str) -> str:
        if rel_p not in wt_code_cache:
            raw_t = read_wt_text(rel_p)
            wt_code_cache[rel_p] = _mask_js_source(raw_t)[1] if raw_t else ""
        return wt_code_cache[rel_p]

    def read_head_code_only(rel_p: str) -> str:
        if rel_p not in head_code_cache:
            try:
                raw_h = run_git(repo, ["show", f"HEAD:{rel_p}"], step=f"show HEAD:{rel_p}")
                head_code_cache[rel_p] = _mask_js_source(raw_h)[1] if raw_h else ""
            except GitCommandError:
                head_code_cache[rel_p] = ""
        return head_code_cache[rel_p]

    # Step 1: Extract scoped relative imports first so repos with huge untracked trees incur zero git-status walk when unused.
    scoped_imports: list[tuple[str, str, list[str]]] = []
    for src_rel in js_scoped:
        src_txt = read_wt_text(src_rel)
        if not src_txt:
            continue
        for spec, names in _extract_js_relative_imports(src_txt):
            scoped_imports.append((src_rel, spec, names))
    if not scoped_imports:
        return []

    try:
        raw_status = run_git(repo, ["status", "--porcelain", "-z"], step="status --porcelain -z (closure)")
    except GitCommandError:
        return []

    norm_touched = {_norm_repo_rel(t) for t in touched_set}
    unscoped_untracked_files: set[str] = set()
    unscoped_untracked_dirs: list[str] = []
    unscoped_added: dict[str, str] = {}
    unscoped_modified: set[str] = set()
    unscoped_deleted: set[str] = set()

    def is_eligible(rel_p: str) -> bool:
        return bool(rel_p) and rel_p not in norm_touched and not should_skip_path(rel_p) and not is_sensitive_filename(rel_p)

    parts = raw_status.split("\0")
    idx = 0
    while idx < len(parts):
        entry = parts[idx]
        idx += 1
        if len(entry) < 4:
            continue
        st_code = entry[:2]
        rel_n = _norm_repo_rel(entry[3:])
        if st_code[0] in ("R", "C") or st_code[1] in ("R", "C"):
            old_rel = _norm_repo_rel(parts[idx]) if idx < len(parts) else ""
            idx += 1
            if is_eligible(rel_n):
                unscoped_added[rel_n] = "renamed_outside_scope" if "R" in st_code else "copied_outside_scope"
            if "R" in st_code and is_eligible(old_rel):
                unscoped_deleted.add(old_rel)
            continue
        if st_code == "??":
            if not rel_n or should_skip_path(rel_n) or is_sensitive_filename(rel_n):
                continue
            p = repo / rel_n
            if p.is_file():
                if rel_n not in norm_touched:
                    unscoped_untracked_files.add(rel_n)
            elif p.is_dir():
                unscoped_untracked_dirs.append(rel_n.rstrip("/") + "/")
        elif "D" in st_code:
            if is_eligible(rel_n):
                unscoped_deleted.add(rel_n)
        elif "A" in st_code:
            if is_eligible(rel_n):
                unscoped_added[rel_n] = "added_outside_scope"
        else:
            if is_eligible(rel_n):
                unscoped_modified.add(rel_n)

    if not (unscoped_untracked_files or unscoped_untracked_dirs or unscoped_added or unscoped_modified or unscoped_deleted):
        return []

    def match_untracked(cands: list[str]) -> str | None:
        for c in cands:
            if c in unscoped_untracked_files:
                return c
            if unscoped_untracked_dirs and is_eligible(c) and any(c.startswith(d) for d in unscoped_untracked_dirs):
                if (repo / c).is_file():
                    return c
        return None

    missing: list[dict] = []
    seen_simple: set[tuple[str, str, str]] = set()
    mod_entries: dict[tuple[str, str], dict] = {}
    for src_rel, spec, names in scoped_imports:
        cands = _resolve_js_import_candidates(src_rel, spec)
        hit_added = next((c for c in cands if c in unscoped_added), None)
        if hit_added:
            reason = unscoped_added[hit_added]
            key = (src_rel, hit_added, reason)
            if key not in seen_simple:
                seen_simple.add(key)
                missing.append({"from": src_rel, "spec": spec, "missing_path": hit_added, "reason": reason})
            continue
        hit_untracked = match_untracked(cands)
        if hit_untracked:
            key = (src_rel, hit_untracked, "untracked_outside_scope")
            if key not in seen_simple:
                seen_simple.add(key)
                missing.append({
                    "from": src_rel,
                    "spec": spec,
                    "missing_path": hit_untracked,
                    "reason": "untracked_outside_scope",
                })
            continue
        hit_deleted = next((c for c in cands if c in unscoped_deleted), None)
        if hit_deleted:
            key = (src_rel, hit_deleted, "deleted_outside_scope")
            if key not in seen_simple:
                seen_simple.add(key)
                missing.append({
                    "from": src_rel,
                    "spec": spec,
                    "missing_path": hit_deleted,
                    "reason": "deleted_outside_scope",
                })
            continue
        hit_mod = next((c for c in cands if c in unscoped_modified), None)
        if hit_mod and names:
            wt_code = read_wt_code_only(hit_mod)
            if not wt_code:
                continue
            head_code = read_head_code_only(hit_mod)
            missing_syms = [
                sym for sym in names
                if not _has_js_explicit_export(head_code, sym)
                and _has_js_explicit_export(wt_code, sym)
            ]
            if missing_syms:
                mkey = (src_rel, hit_mod)
                if mkey not in mod_entries:
                    rec = {
                        "from": src_rel,
                        "spec": spec,
                        "missing_path": hit_mod,
                        "symbols": list(dict.fromkeys(missing_syms)),
                        "reason": "unscoped_modified_export",
                    }
                    mod_entries[mkey] = rec
                    missing.append(rec)
                else:
                    existing = mod_entries[mkey]["symbols"]
                    for sym in missing_syms:
                        if sym not in existing:
                            existing.append(sym)
    return missing


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=".", help="Target Git repository path")
    ap.add_argument("--out-dir", default="", help="Directory for snapshot artifacts")
    ap.add_argument("--base", default="", help="Optional git comparison base or range")
    ap.add_argument("--phase", default="review", choices=sorted(PHASE_SKILL_PATTERNS.keys()))
    ap.add_argument("--paths", nargs="*", default=[], help="Optional path filters for diff (caller grep remains full-repo)")
    ap.add_argument("--audit-all", action="store_true", help="Emit full-repo module-sharded inventory instead of defaulting clean trees to HEAD~1..HEAD")
    ap.add_argument("--max-symbols", type=int, default=28)
    ap.add_argument("--untracked-budget-bytes", type=int, default=36864, help="Total byte budget for inlining untracked code files")
    ap.add_argument("--ledger", default="", help="Optional path to persistent session-ledger.json (defaults to <out-dir>/session-ledger.json)")
    ap.add_argument("--ledger-update-json", default="", help="Optional JSON object to atomically merge/upsert into session-ledger.json")
    args = ap.parse_args()

    repo = Path(args.repo).resolve()
    out_dir = Path(args.out_dir).resolve() if args.out_dir else Path(tempfile.gettempdir()) / "agy-review-ctx"

    try:
        run_git(repo, ["rev-parse", "--git-dir"], step="rev-parse --git-dir")
        head_sha = run_git(repo, ["rev-parse", "HEAD"], step="rev-parse HEAD").strip() or "nohead"
        short_sha = head_sha[:9]
        branch = run_git(repo, ["rev-parse", "--abbrev-ref", "HEAD"], step="rev-parse --abbrev-ref HEAD").strip() or "detached"
        ledger_path = Path(args.ledger).resolve() if args.ledger.strip() else default_ledger_path(out_dir, repo, branch)

        path_filters = [p for p in (args.paths or []) if p.strip()]
        path_args = ["--", *path_filters] if path_filters else []

        inherited_ledger, ledger_scope_mismatch = load_or_update_ledger(
            ledger_path, repo, branch, head_sha, args.ledger_update_json
        )

        if args.audit_all:
            inv = build_audit_all_inventory(repo, head_sha, short_sha, branch, args.phase, path_filters)
            inv["ledger_path"] = str(ledger_path)
            if ledger_scope_mismatch:
                inv["ledger_scope_mismatch"] = True
            if inherited_ledger:
                inv["inherited_ledger"] = inherited_ledger
            print(json.dumps(inv, ensure_ascii=False, indent=2))
            return 0

        porcelain_entries = parse_porcelain_z(run_git(repo, ["status", "--porcelain", "-z", *path_args], step="status --porcelain -z"))
        base_ref = args.base.strip()
        untracked_code_files: list[str] = []
        excluded_untracked_docs: list[str] = []
        excluded_sensitive_files: list[str] = []
        untracked_outside_base_count = 0

        # Pre-classify working-tree entries so untracked Docs/*.md historical clutter NEVER tricks the
        # scanner into an empty working-tree diff or inflates the >40 dirty-code-file guard!
        tracked_dirty_entries: list[str] = []
        raw_untracked_all: list[str] = []
        for st_code, uf in porcelain_entries:
            if st_code == "??":
                p = repo / uf
                if p.is_file():
                    raw_untracked_all.append(uf)
                elif p.is_dir():
                    raw_untracked_all.extend(walk_untracked_dir(repo, uf))
            else:
                if not should_skip_path(uf) and not is_sensitive_filename(uf) and matches_path_filter(uf, path_filters):
                    tracked_dirty_entries.append(uf)

        classified_untracked_code: list[str] = []
        for uf in sorted(set(raw_untracked_all)):
            if should_skip_path(uf) or not matches_path_filter(uf, path_filters):
                continue
            if is_sensitive_filename(uf):
                excluded_sensitive_files.append(uf)
            elif not path_filters and is_untracked_doc_path(uf):
                excluded_untracked_docs.append(uf)
            else:
                classified_untracked_code.append(uf)

        dirty_code_count = len(set(tracked_dirty_entries)) + len(classified_untracked_code)

        if base_ref:
            diff_body = run_git(repo, ["diff", "--no-color", "--unified=5", base_ref, *path_args], step=f"diff {base_ref}")
            touched_raw = run_git(repo, ["diff", "--name-only", base_ref, *path_args], step=f"diff --name-only {base_ref}").splitlines()
            mode_label = f"git diff {base_ref}" + (f" -- {' '.join(path_filters)}" if path_filters else "")
            untracked_outside_base_count = len(classified_untracked_code)
        elif dirty_code_count > 0:
            diff_body = run_git(repo, ["diff", "--no-color", "--unified=5", "HEAD", *path_args], step="diff HEAD")
            touched_raw = run_git(repo, ["diff", "--name-only", "HEAD", *path_args], step="diff --name-only HEAD").splitlines()
            untracked_code_files = classified_untracked_code
            mode_label = "active working-tree vs HEAD" + (f" (paths: {' '.join(path_filters)})" if path_filters else "")
            base_ref = "HEAD"
        else:
            has_parent = run_git(repo, ["rev-parse", "--verify", "--quiet", "HEAD~1"], step="rev-parse HEAD~1", allowed_codes=(0, 1)).strip()
            diff_range = "HEAD~1..HEAD" if has_parent else f"{EMPTY_TREE_SHA}..HEAD"
            diff_body = run_git(repo, ["diff", "--no-color", "--unified=5", diff_range, *path_args], step=f"diff {diff_range}")
            touched_raw = run_git(repo, ["diff", "--name-only", diff_range, *path_args], step=f"diff --name-only {diff_range}").splitlines()
            mode_label = (f"last commit ({diff_range})" if has_parent else "initial commit (empty-tree..HEAD)") + (f" (paths: {' '.join(path_filters)})" if path_filters else "")
            base_ref = diff_range
    except GitCommandError as exc:
        print(json.dumps({
            "ok": False,
            "repo": str(repo),
            "step": exc.step,
            "returncode": exc.returncode,
            "error": exc.stderr,
        }, ensure_ascii=False, indent=2))
        return 2

    out_dir.mkdir(parents=True, exist_ok=True)

    tracked_files: list[str] = []
    for raw_f in touched_raw:
        rf = raw_f.strip()
        if not rf or should_skip_path(rf):
            continue
        if is_sensitive_filename(rf):
            excluded_sensitive_files.append(rf)
            continue
        tracked_files.append(rf)
    tracked_files = sorted(set(tracked_files))
    excluded_sensitive_files = sorted(set(excluded_sensitive_files))
    touched_files = sorted(set(tracked_files) | set(untracked_code_files))

    # Parse tracked diff blocks & byte-budgeted untracked code blocks
    tracked_blocks = [
        (f, [redact(l) for l in lines])
        for f, lines in parse_tracked_diff_by_file(diff_body)
        if not should_skip_path(f) and not is_sensitive_filename(f)
    ]

    inlined_untracked_blocks: list[tuple[str, list[str]]] = []
    deferred_untracked_files: list[str] = []
    deferred_symbol_blocks: list[tuple[str, list[str]]] = []
    untracked_budget_hit = False
    remaining_budget = max(0, args.untracked_budget_bytes)
    per_file_cap = 16384  # 16 KiB max per single untracked file
    symbol_scan_cap = SYMBOL_SCAN_CAP_BYTES  # 2 MiB max for memory-only symbol extraction / outlines

    for uf in untracked_code_files:
        fp = repo / uf
        try:
            fsize = fp.stat().st_size
            if fsize <= per_file_cap and fsize <= remaining_budget:
                raw_txt = redact(fp.read_text(encoding="utf-8", errors="replace"))
                src_lines = raw_txt.splitlines()
                block_lines = [
                    f"diff --git a/{uf} b/{uf}",
                    "--- /dev/null",
                    f"+++ b/{uf}",
                    f"@@ -0,0 +1,{max(1, len(src_lines))} @@",
                    *[f"+{ln}" for ln in src_lines],
                ]
                inlined_untracked_blocks.append((uf, block_lines))
                remaining_budget -= fsize
            else:
                if fsize <= per_file_cap and fsize > remaining_budget:
                    untracked_budget_hit = True
                deferred_untracked_files.append(uf)
                if fsize <= symbol_scan_cap and not uf.lower().endswith((".md", ".txt", ".html", ".json")):
                    raw_txt = fp.read_text(encoding="utf-8", errors="replace")
                    deferred_symbol_blocks.append((uf, [f"+{ln}" for ln in raw_txt.splitlines()]))
        except Exception:
            deferred_untracked_files.append(uf)

    all_inlined_blocks = tracked_blocks + inlined_untracked_blocks
    # Extract symbols AND modified line numbers from BOTH inlined blocks AND memory-scanned [NOT INLINED] new code files!
    symbols, file_mod_lines = extract_symbols_from_blocks(repo, all_inlined_blocks + deferred_symbol_blocks, args.max_symbols)

    # Deduplicate byte-identical mirror diffs (e.g. openapi/openapi.yaml <-> Docs/gateway-control-plane-openapi.yaml)
    # and emit explicit mirror-drift warnings if paired OpenAPI mirrors diverge on disk.
    def _file_sha256(fp_path: Path) -> str:
        try:
            if fp_path.is_file() and fp_path.stat().st_size > 0:
                return hashlib.sha256(fp_path.read_bytes()).hexdigest()
        except OSError:
            pass
        return ""

    def _diff_payload_hash(blines: list[str]) -> str:
        h = hashlib.sha256()
        for ln in blines:
            if ln.startswith(("diff --git ", "index ", "--- ", "+++ ")):
                continue
            h.update(ln.encode("utf-8", errors="ignore"))
            h.update(b"\n")
        return h.hexdigest()

    # Order non-Docs/ files first so canonical source (e.g. openapi/openapi.yaml) wins as primary over Docs/ mirror
    ordered_inlined = sorted(
        all_inlined_blocks,
        key=lambda item: (1 if item[0].replace("\\", "/").startswith(("Docs/", "docs/")) else 0, item[0]),
    )
    seen_mirror_keys: dict[tuple[str, str], str] = {}  # (file_sha, diff_payload_sha) -> primary_rel
    deduped_inlined_blocks: list[tuple[str, list[str]]] = []
    mirror_skipped_files: list[dict] = []
    mirror_skipped_set: set[str] = set()
    for rel_f, blines in ordered_inlined:
        fp_m = repo / rel_f
        fsha = _file_sha256(fp_m)
        dsha = _diff_payload_hash(blines)
        mkey = (fsha, dsha)
        if fsha and mkey in seen_mirror_keys:
            primary_rel = seen_mirror_keys[mkey]
            mirror_skipped_files.append({
                "file": rel_f,
                "mirror_of": primary_rel,
                "sha256": fsha[:16],
                "bytes": fp_m.stat().st_size if fp_m.is_file() else 0,
                "skipped_diff_lines": len(blines),
            })
            mirror_skipped_set.add(rel_f)
            continue
        if fsha:
            seen_mirror_keys[mkey] = rel_f
        deduped_inlined_blocks.append((rel_f, blines))
    # Restore deterministic alphabetical order for remaining inlined blocks
    deduped_inlined_blocks.sort(key=lambda item: item[0])

    # Detect mirror drift on known dual-OpenAPI mirror pairs if either side is touched
    mirror_drift_warnings: list[str] = []
    known_mirror_pairs = [
        ("openapi/openapi.yaml", "Docs/gateway-control-plane-openapi.yaml"),
    ]
    touched_norm_set = {f.replace("\\", "/") for f in touched_files}
    for m_a, m_b in known_mirror_pairs:
        if m_a in touched_norm_set or m_b in touched_norm_set:
            pa, pb = repo / m_a, repo / m_b
            if pa.is_file() and pb.is_file():
                sa, sb = _file_sha256(pa), _file_sha256(pb)
                if sa and sb and sa != sb:
                    mirror_drift_warnings.append(
                        f"MIRROR DRIFT DETECTED: {m_a} ({sa[:12]}) != {m_b} ({sb[:12]})"
                    )

    # Assemble deterministic header + exact File & Line-Range Index
    joined_body_lines: list[str] = []
    block_line_spans: list[tuple[str, int, int]] = []
    for rel_f, blines in deduped_inlined_blocks:
        start_idx = len(joined_body_lines) + 1
        joined_body_lines.extend(blines)
        joined_body_lines.append("")
        end_idx = len(joined_body_lines)
        block_line_spans.append((rel_f, start_idx, end_idx))

    # Compute high-risk domains from non-doc code files/hunks with generous total bound (no premature 120/800 cap)
    code_only_files = [f for f in touched_files if not f.lower().endswith((".md", ".txt", ".html"))]
    code_only_hunks: list[str] = []
    risk_truncated_files: list[str] = []
    risk_lines_remaining = RISK_SCAN_TOTAL_LINE_CAP
    for rel_f, blines in (all_inlined_blocks + deferred_symbol_blocks):
        if rel_f.lower().endswith((".md", ".txt", ".html")):
            continue
        if risk_lines_remaining <= 0:
            risk_truncated_files.append(rel_f)
        elif len(blines) > risk_lines_remaining:
            code_only_hunks.extend(blines[:risk_lines_remaining])
            risk_truncated_files.append(rel_f)
            risk_lines_remaining = 0
        else:
            code_only_hunks.extend(blines)
            risk_lines_remaining -= len(blines)
    joined_code_scope = "\n".join(code_only_files) + "\n" + "\n".join(code_only_hunks)
    risk_tags = sorted([tag for tag, rx in HIGH_RISK_RULES.items() if rx.search(joined_code_scope)])

    # Collect line counts, >100KB dense-file flags, >500KB flags & proximity-ranked outlines for large/dense/SQL/Prisma/YAML/JSON/test files
    file_line_counts: dict[str, int] = {}
    file_sizes: dict[str, int] = {}
    file_outlines: dict[str, list[str]] = {}
    large_files_info: list[dict] = []
    dense_files_info: list[dict] = []
    files_over_500kb: list[dict] = []
    outline_exts = {".go", ".ts", ".tsx", ".js", ".jsx", ".mjs", ".py", ".rs", ".sql", ".prisma", ".yaml", ".yml", ".json"}
    deferred_set = set(deferred_untracked_files)
    for rel_f in touched_files:
        fp = repo / rel_f
        if not fp.is_file():
            continue
        try:
            fsize = fp.stat().st_size
            file_sizes[rel_f] = fsize
            if fsize > STRUCTURED_PATCH_BYTES:
                files_over_500kb.append({"file": rel_f, "bytes": fsize})
            ext_l = fp.suffix.lower()
            n_lines = 0
            src_lines: list[str] = []
            if ext_l in outline_exts and fsize <= SYMBOL_SCAN_CAP_BYTES:
                src_lines = fp.read_text(encoding="utf-8", errors="replace").splitlines()
                n_lines = len(src_lines)
                file_line_counts[rel_f] = n_lines
                if n_lines >= LARGE_FILE_LINE_THRESHOLD:
                    large_files_info.append({"file": rel_f, "lines": n_lines, "bytes": fsize})
            if fsize > DENSE_FILE_BYTES:
                dense_files_info.append({
                    "file": rel_f,
                    "bytes": fsize,
                    "lines": n_lines,
                    "est_read_pages": max(2, math.ceil(fsize / READ_FILE_PAGE_BYTES)),
                })
            if src_lines and (
                n_lines >= LARGE_FILE_LINE_THRESHOLD
                or fsize > DENSE_FILE_BYTES
                or rel_f in deferred_set
                or ext_l in {".sql", ".prisma"}
            ):
                anchors = extract_outline_from_lines(
                    src_lines,
                    near_lines=file_mod_lines.get(rel_f),
                    is_sql=(ext_l == ".sql"),
                    rel_path=rel_f,
                )
                if anchors:
                    file_outlines[rel_f] = anchors
        except Exception:
            pass

    truncated_set = set(risk_truncated_files)
    inlined_diff_count = sum(1 for rel_f, _ in deduped_inlined_blocks if rel_f not in truncated_set)
    coverage_summary = {
        "full_read_files": inlined_diff_count,
        "inlined_diff_files": inlined_diff_count,
        "large_files_over_1000_lines": sorted(large_files_info, key=lambda x: (-x["lines"], x["file"])),
        "dense_files_over_100kb": sorted(dense_files_info, key=lambda x: (-x["bytes"], x["file"])),
        "files_over_500kb": sorted(files_over_500kb, key=lambda x: (-x["bytes"], x["file"])),
        "mirror_skipped_files": mirror_skipped_files,
        "mirror_drift_warnings": mirror_drift_warnings,
        "truncated_files": sorted(truncated_set),
        "deferred_untracked_files": sorted(deferred_untracked_files),
        "untracked_budget_hit": untracked_budget_hit,
        "external_caller_sort": "weighted_affinity",
    }

    existing_rules, phase_skills, optional_escalation_skills, touched_dirs = discover_repo_context(
        repo, touched_files, args.phase
    )
    stack = detect_stack(repo)

    # Full diff-body hash so edits anywhere in the snapshot produce a distinct filename
    hasher = hashlib.sha256()
    hasher.update(f"{head_sha}|{mode_label}|".encode("utf-8", errors="ignore"))
    hasher.update("|".join(touched_files).encode("utf-8", errors="ignore"))
    hasher.update(b"|")
    for idx, ln in enumerate(joined_body_lines):
        if idx:
            hasher.update(b"\n")
        hasher.update(ln.encode("utf-8", errors="ignore"))
    diff_hash6 = hasher.hexdigest()[:6]

    diff_path = out_dir / f"review-{short_sha}-{diff_hash6}.diff"
    callers_path = out_dir / f"review-{short_sha}-{diff_hash6}.callers.md"

    rules_str = "\n".join(f"#   - {r}" for r in existing_rules) or "#   - (none)"
    skills_str = "\n".join(f"#   - {s}" for s in phase_skills) or "#   - (none)"
    esc_lines = (
        ["# Optional Escalation Skills (mount ONLY when root AGENTS.md routes financial/high-concurrency/pre-release work there):",
         *[f"#   - {s}" for s in optional_escalation_skills]]
        if optional_escalation_skills else []
    )

    # Build provisional header to compute exact 1-based line numbers after header!
    outline_line_count = sum(
        1 for rel_f, _, _ in block_line_spans if rel_f in file_outlines
    ) + sum(
        1 for uf in deferred_untracked_files if uf in file_outlines
    )
    index_placeholder_count = (
        len(block_line_spans)
        + len(mirror_skipped_files)
        + len(deferred_untracked_files)
        + outline_line_count
        + (0 if (block_line_spans or mirror_skipped_files or deferred_untracked_files) else 1)
    )
    drift_header_lines = [f"# WARNING: {w}" for w in mirror_drift_warnings]
    header_prefix_lines = [
        "# Pre-Captured Review Diff Snapshot (v2.10.0)",
        f"# Repo: {repo}",
        f"# Branch: {branch} @ {head_sha}",
        f"# Comparison Mode: {mode_label}",
        f"# Detected Stack: {json.dumps(stack)}",
        f"# Touched Directories: {', '.join(touched_dirs) if touched_dirs else '(none)'}",
        f"# High-Risk Domains Hit: {', '.join(risk_tags) if risk_tags else 'standard'}",
        f"# Excluded Untracked Docs/Scratch (counted only, not inlined): {len(excluded_untracked_docs)} files",
        f"# Excluded Sensitive Files (never inlined/grepped): {len(excluded_sensitive_files)} files",
        *drift_header_lines,
        "# Existing Repo Rules (check root AGENTS.md to read rules triggered by Touched Directories):",
        *rules_str.splitlines(),
        f"# Phase-Matched Repo Skills (--phase={args.phase}):",
        *skills_str.splitlines(),
        *esc_lines,
        "# File & Line-Range Index (paginate across ALL ranges; read [NOT INLINED] files directly via read_file!):",
    ]
    header_total_lines = len(header_prefix_lines) + index_placeholder_count + 3  # + separator + blank line

    index_entries: list[str] = []
    manifest_json: list[dict] = []
    for rel_f, b_start, b_end in block_line_spans:
        abs_start = header_total_lines + b_start - 1
        abs_end = header_total_lines + b_end - 1
        n_lines = file_line_counts.get(rel_f)
        fsize = file_sizes.get(rel_f, 0)
        tags: list[str] = []
        if n_lines and n_lines >= LARGE_FILE_LINE_THRESHOLD:
            tags.append(f"{n_lines} lines — large file; read hunk windows ±120 lines")
        if fsize > DENSE_FILE_BYTES:
            est_pages = max(2, math.ceil(fsize / READ_FILE_PAGE_BYTES))
            tags.append(f"dense file {fsize // 1024}KB (~{est_pages} read_file pages — read <=120L windows or ByteOffset)")
        if fsize > STRUCTURED_PATCH_BYTES:
            tags.append(">500KB — USE STRUCTURED SCRIPT, DO NOT INLINE-EDIT")
        suffix = f" ({'; '.join(tags)})" if tags else ""
        index_entries.append(f"#   [L{abs_start:04d}..L{abs_end:04d}] {repo / rel_f}{suffix}")
        entry: dict = {
            "file": str(repo / rel_f),
            "inlined": True,
            "start_line": abs_start,
            "end_line": abs_end,
            "diff_lines": max(1, b_end - b_start + 1),
        }
        if n_lines is not None:
            entry["lines"] = n_lines
        if fsize > DENSE_FILE_BYTES:
            entry["dense_file"] = True
            entry["bytes"] = fsize
            entry["est_read_pages"] = max(2, math.ceil(fsize / READ_FILE_PAGE_BYTES))
        if fsize > STRUCTURED_PATCH_BYTES:
            entry["over_500kb"] = True
        if rel_f in file_outlines:
            index_entries.append(f"#     outline: {', '.join(file_outlines[rel_f])}")
            entry["outline"] = file_outlines[rel_f]
        manifest_json.append(entry)
    for ms in mirror_skipped_files:
        m_rel = ms["file"]
        index_entries.append(
            f"#   [BYTE-IDENTICAL MIRROR OF {ms['mirror_of']} — SKIPPED DUPLICATE DIFF] {repo / m_rel} (sha256={ms['sha256']})"
        )
        m_entry: dict = {
            "file": str(repo / m_rel),
            "inlined": False,
            "mirror_of": ms["mirror_of"],
            "sha256": ms["sha256"],
            "bytes": ms["bytes"],
            "skipped_diff_lines": ms["skipped_diff_lines"],
        }
        if ms["bytes"] > STRUCTURED_PATCH_BYTES:
            m_entry["over_500kb"] = True
        manifest_json.append(m_entry)
    for uf in deferred_untracked_files:
        n_lines = file_line_counts.get(uf)
        fsize = file_sizes.get(uf, 0)
        tags = []
        if n_lines is not None:
            tags.append(f"{n_lines} lines")
        if fsize > DENSE_FILE_BYTES:
            est_pages = max(2, math.ceil(fsize / READ_FILE_PAGE_BYTES))
            tags.append(f"dense file {fsize // 1024}KB (~{est_pages} read_file pages — read <=120L windows or ByteOffset)")
        if fsize > STRUCTURED_PATCH_BYTES:
            tags.append(">500KB — USE STRUCTURED SCRIPT, DO NOT INLINE-EDIT")
        suffix = f" ({'; '.join(tags)})" if tags else ""
        index_entries.append(f"#   [NOT INLINED — READ ORIGINAL FILE DIRECTLY] {repo / uf}{suffix}")
        entry = {"file": str(repo / uf), "inlined": False}
        if n_lines is not None:
            entry["lines"] = n_lines
        if fsize > DENSE_FILE_BYTES:
            entry["dense_file"] = True
            entry["bytes"] = fsize
            entry["est_read_pages"] = max(2, math.ceil(fsize / READ_FILE_PAGE_BYTES))
        if fsize > STRUCTURED_PATCH_BYTES:
            entry["over_500kb"] = True
        if uf in file_outlines:
            index_entries.append(f"#     outline: {', '.join(file_outlines[uf])}")
            entry["outline"] = file_outlines[uf]
        manifest_json.append(entry)
    if not index_entries:
        index_entries.append("#   (no touched code files)")

    full_lines = [
        *header_prefix_lines,
        *index_entries,
        f"# {'=' * 76}",
        "",
        *joined_body_lines,
    ]
    diff_path.write_text("\n".join(full_lines) + "\n", encoding="utf-8")

    # Full-Repo Parallel-Caller Scan (`git grep -w` for identifiers, `-F` for routes/qualified names)
    touched_set = set(touched_files)
    abs_file_list = "\n".join(f"- {repo / f}" for f in touched_files) or "- (none)"
    missing_closure_deps = (
        find_missing_closure_deps(repo, touched_files, touched_set)
        if path_filters and base_ref == "HEAD" and touched_files
        else []
    )

    caller_header_sections: list[str] = [
        f"# Full-Repo Parallel-Caller & Blast-Radius Index (`review-{short_sha}-{diff_hash6}`)\n",
        f"- **Repository**: `{repo}` (`{branch}` @ `{short_sha}`)",
        f"- **Comparison**: `{mode_label}`",
        f"- **Detected Stack**: `{json.dumps(stack)}`",
        f"- **Touched Directories**: `{', '.join(touched_dirs) if touched_dirs else '(none)'}`",
        "\n## 1. Touched Code Files\n",
        abs_file_list,
    ]
    if missing_closure_deps:
        caller_header_sections.append("\n## 1b. Missing Closure Dependencies (Outside `--paths` Scope)\n")
        caller_header_sections.append(
            "> [!WARNING] Scoped files import working-tree dependencies outside `--paths`; add them to the Closure-Set before committing!\n"
        )
        for dep in missing_closure_deps[:25]:
            sym_note = f" (symbols: {', '.join(dep['symbols'])})" if dep.get("symbols") else ""
            caller_header_sections.append(
                f"- `{dep['from']}` imports `{dep['spec']}` -> **`{dep['missing_path']}`** [`{dep['reason']}`]{sym_note}"
            )
        if len(missing_closure_deps) > 25:
            caller_header_sections.append(f"- _... +{len(missing_closure_deps) - 25} more missing closure dependencies_")
        caller_header_sections.append("")

    external_caller_files: set[str] = set()
    external_caller_scores: dict[str, int] = {}
    external_caller_hit_lines: dict[str, set[int]] = {}
    doc_caller_files: set[str] = set()
    touched_dir_prefixes = {path_dir_prefix(tf) for tf in touched_files if path_dir_prefix(tf)}
    test_fixture_caller_files: set[str] = set()
    symbol_detail_sections: list[str] = []
    test_caller_sections: list[str] = []
    if not symbols:
        symbol_detail_sections.append("_No high-signal symbols extracted from diff._\n")
    else:
        try:
            for sym in symbols:
                match_flag = "-w" if IDENT_RE.match(sym) else "-F"
                out = run_git(
                    repo,
                    ["grep", "-n", "-I", "--untracked", match_flag, "-e", sym, "--", ".", *GIT_GREP_EXCLUDES],
                    step=f"grep {sym}",
                    allowed_codes=(0, 1),
                )
                hits = [ln for ln in out.splitlines() if ln.strip()]
                if not hits:
                    continue
                ext_hits = []
                test_hits = []
                in_diff_hits = []
                for h in hits:
                    parts = h.split(":", 2)
                    if len(parts) < 3:
                        continue
                    f_rel, line_no, snippet = parts[0], parts[1], redact(parts[2].strip()[:140])
                    if should_skip_path(f_rel) or is_sensitive_filename(f_rel):
                        continue
                    if f_rel in touched_set:
                        in_diff_hits.append((f_rel, line_no, snippet))
                    elif is_doc_path(f_rel):
                        doc_caller_files.add(f_rel)
                        continue
                    elif is_generated_artifact(f_rel):
                        continue
                    elif is_test_or_fixture_path(f_rel):
                        test_hits.append((f_rel, line_no, snippet))
                        test_fixture_caller_files.add(f_rel)
                    else:
                        ext_hits.append((f_rel, line_no, snippet))
                        external_caller_files.add(f_rel)
                        if line_no.isdigit():
                            external_caller_hit_lines.setdefault(f_rel, set()).add(int(line_no))
                if ext_hits:
                    sym_weight = 3 if len(ext_hits) <= 5 else (2 if len(ext_hits) <= 15 else 1)
                    seen_in_sym: set[str] = set()
                    for f_rel, _, _ in ext_hits:
                        if f_rel in seen_in_sym:
                            continue
                        seen_in_sym.add(f_rel)
                        affinity = 2 if path_dir_prefix(f_rel) in touched_dir_prefixes else 0
                        external_caller_scores[f_rel] = external_caller_scores.get(f_rel, 0) + sym_weight + affinity
                if ext_hits or len(in_diff_hits) > 1:
                    symbol_detail_sections.append(
                        f"### Symbol: `{sym}` ({len(ext_hits)} external / {len(test_hits)} test-fixture / {len(in_diff_hits)} in-diff hits)"
                    )
                    ranked_ext = sorted(
                        ext_hits,
                        key=lambda t: (-external_caller_scores.get(t[0], 0), t[0], int(t[1]) if t[1].isdigit() else 0),
                    )
                    for f_rel, line_no, snippet in ranked_ext[:14]:
                        symbol_detail_sections.append(f"- **[EXTERNAL CALLER]** `{repo / f_rel}:{line_no}` — `{snippet}`")
                    if len(ext_hits) > 14:
                        symbol_detail_sections.append(f"- _... +{len(ext_hits) - 14} more external hits_")
                    for f_rel, line_no, snippet in in_diff_hits[:4]:
                        symbol_detail_sections.append(f"- `[IN-DIFF]` `{repo / f_rel}:{line_no}` — `{snippet}`")
                    symbol_detail_sections.append("")
                if test_hits:
                    test_caller_sections.append(f"### Symbol: `{sym}` ({len(test_hits)} test/fixture hits)")
                    for f_rel, line_no, snippet in test_hits[:6]:
                        test_caller_sections.append(f"- **[TEST/FIXTURE CALLER]** `{repo / f_rel}:{line_no}` — `{snippet}`")
                    if len(test_hits) > 6:
                        test_caller_sections.append(f"- _... +{len(test_hits) - 6} more test/fixture hits_")
                    test_caller_sections.append("")
        except GitCommandError as exc:
            print(json.dumps({
                "ok": False,
                "repo": str(repo),
                "step": exc.step,
                "returncode": exc.returncode,
                "error": exc.stderr,
            }, ensure_ascii=False, indent=2))
            return 2

    # Place Top-35 Ranked External Parallel Files FIRST (`## 2.`) so it ALWAYS lands inside read_file's 46KB first page!
    caller_sections: list[str] = [*caller_header_sections]
    if external_caller_files:
        caller_sections.append(
            "\n## 2. Top External Parallel Files to Cross-Check (`read_file`, ranked by rarity + dir affinity)\n"
        )
        caller_sections.append(
            "> Jump directly to `hits: L...` and `outline:` windows below to catch broken parallel paths AND falsify false positives!\n"
        )
        ranked_files = sorted(external_caller_files, key=lambda f: (-external_caller_scores.get(f, 0), f))
        large_ext_outlined = 0
        for f_rel in ranked_files[:35]:
            hits_sorted = sorted(external_caller_hit_lines.get(f_rel, set()))
            hits_str = (
                "; hits: " + ", ".join(f"L{ln}" for ln in hits_sorted[:8]) + (f" (+{len(hits_sorted) - 8})" if len(hits_sorted) > 8 else "")
                if hits_sorted
                else ""
            )
            fp_ext = repo / f_rel
            extra_tag = ""
            ext_outline: list[str] = []
            if large_ext_outlined < 10 and fp_ext.is_file() and fp_ext.suffix.lower() in outline_exts:
                try:
                    ext_sz = fp_ext.stat().st_size
                    if ext_sz <= SYMBOL_SCAN_CAP_BYTES:
                        ext_lines = fp_ext.read_text(encoding="utf-8", errors="replace").splitlines()
                        if len(ext_lines) >= LARGE_FILE_LINE_THRESHOLD or ext_sz > DENSE_FILE_BYTES:
                            extra_tag = f"; {len(ext_lines)}L/{ext_sz // 1024}KB"
                            ext_outline = extract_outline_from_lines(
                                ext_lines,
                                near_lines=external_caller_hit_lines.get(f_rel),
                                cap=12,
                                is_sql=(fp_ext.suffix.lower() == ".sql"),
                                rel_path=f_rel,
                            )
                            large_ext_outlined += 1
                except Exception:
                    pass
            caller_sections.append(f"- `{fp_ext}` (score={external_caller_scores.get(f_rel, 0)}{extra_tag}{hits_str})")
            if ext_outline:
                caller_sections.append(f"  - outline: {', '.join(ext_outline)}")
        caller_sections.append("")

    caller_sections.append("\n## 3. External Callers & Sibling Entry Points by Symbol (`git grep`)\n")
    caller_sections.extend(symbol_detail_sections or ["_No external matches for extracted symbols._\n"])

    if test_caller_sections:
        caller_sections.append("## 4. Test & Fixture Callers (Capped)\n")
        caller_sections.extend(test_caller_sections)

    callers_path.write_text("\n".join(caller_sections) + "\n", encoding="utf-8")

    recommended_shards = build_recommended_shards(
        block_line_spans, header_total_lines, joined_body_lines, deferred_untracked_files
    )

    summary = {
        "ok": True,
        "repo": str(repo),
        "branch": branch,
        "head_sha": head_sha,
        "short_sha": short_sha,
        "diff_hash": diff_hash6,
        "comparison_mode": mode_label,
        "detected_stack": stack,
        "touched_dirs": touched_dirs,
        "existing_rules": existing_rules,
        "phase_skills": phase_skills,
        "optional_escalation_skills": optional_escalation_skills,
        "touched_count": len(touched_files),
        "dirty_code_count": dirty_code_count,
        "inlined_untracked_count": len(inlined_untracked_blocks),
        "deferred_untracked_count": len(deferred_untracked_files),
        "excluded_untracked_doc_count": len(excluded_untracked_docs),
        "excluded_sensitive_count": len(excluded_sensitive_files),
        "untracked_outside_base_count": untracked_outside_base_count,
        "total_diff_lines": len(full_lines),
        "extracted_symbols": symbols,
        "external_caller_file_count": len(external_caller_files),
        "doc_caller_file_count": len(doc_caller_files),
        "test_fixture_caller_file_count": len(test_fixture_caller_files),
        "high_risk_domains": risk_tags,
        "recommended_depth": "deep" if (risk_tags or len(touched_files) > 5) else "quick",
        "recommended_shards": recommended_shards,
        "coverage": coverage_summary,
        **({"missing_closure_deps": missing_closure_deps} if missing_closure_deps else {}),
        "ledger_path": str(ledger_path),
        **({"ledger_scope_mismatch": True} if ledger_scope_mismatch else {}),
        **({"inherited_ledger": inherited_ledger} if inherited_ledger else {}),
        "diff_path": str(diff_path),
        "callers_path": str(callers_path),
        "file_index": manifest_json,
    }
    print(json.dumps(summary, ensure_ascii=False, indent=2))
    return 0


if __name__ == "__main__":
    sys.exit(main())
