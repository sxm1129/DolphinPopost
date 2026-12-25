#!/usr/bin/env python3
"""
Unit & regression tests for capture-review-context.py (v2.10.0 — 54 checks).

Verifies:
1-42. All v2.8.0 guarantees (fail-closed non-git, large files, polyglot outlines + monolith landmarks,
      live Docs contract retention, >100KB dense tagging, sub-module --audit-all + seed_or_data_files,
      <=650L & <=36KB byte-bounded shards, byte-identical mirror dedup + drift alerts, callers.md ## 2.
      first-page index + test-symbol de-pollution + OpenAPI/Prisma/Next.js BFF contract symbols,
      sensitive/binary exclusion, repo/branch-isolated flock-safe session-ledger).
43. Untracked Docs/*.md clutter (45 files, 0 code edits) reports `dirty_code_count == 0`,
    `excluded_untracked_doc_count == 45`, and falls back cleanly to `HEAD~1..HEAD` instead of empty diff!
44. Editing 1 code file alongside 45 untracked Docs/*.md reports `dirty_code_count == 1` (never falsely
    tripping the >40 dirty-code-file guard!).
45. `Docs/archive/**` is excluded at the `git grep` layer (zero archive hits in callers.md even when archive
    mentions modified symbols!).
"""

import json
import subprocess
import sys
import tempfile
from pathlib import Path

SCRIPT = Path(__file__).resolve().parent / "capture-review-context.py"


def git(repo: Path, *args: str) -> None:
    subprocess.run(["git", "-C", str(repo), *args], check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE)


def run_scanner(repo: Path, out_dir: Path, *extra: str) -> tuple[int, dict]:
    res = subprocess.run(
        [sys.executable, str(SCRIPT), "--repo", str(repo), "--out-dir", str(out_dir), "--phase", "review", *extra],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
    )
    return res.returncode, json.loads(res.stdout)


def main() -> int:
    with tempfile.TemporaryDirectory(prefix="agy-crc-test-") as td:
        root = Path(td)
        repo = root / "repo"
        out_dir = root / "out"
        repo.mkdir()
        out_dir.mkdir()

        # 1. Fail-closed check on non-git dir
        rc_ng, payload_ng = run_scanner(repo, out_dir)
        assert rc_ng != 0 and payload_ng.get("ok") is False, f"Expected fail-closed, got rc={rc_ng}, {payload_ng}"

        # 2. Initialize git repo
        git(repo, "init", "-b", "main")
        git(repo, "config", "user.email", "test@example.com")
        git(repo, "config", "user.name", "Test")

        # 3. Create a >1300-line service file with:
        #    - 55 early helper methods (so naive first-25 outline misses the tail!)
        #    - method `execute` near the end (verifies OUTLINE_STOPWORDS keeps it!)
        #    - method `processLargeSettlement` at L1200+ with a col-0 SQL template string
        #    - top-level `export const AFTER_CLASS_VAL = 1;` at col-0 (must NOT misattribute!)
        (repo / "src/billing").mkdir(parents=True)
        lines = ["export class BigSettlementService {"]
        for i in range(1, 56):
            lines.append(f"  helperMethod{i}(): number {{")
            lines.extend(["    const x = 1;" for _ in range(18)])
            lines.append("    return x;")
            lines.append("  }")
        lines.extend([
            "  async execute(orgId: string): Promise<void> {",
            "    void orgId;",
            "  }",
            "  async processLargeSettlement(orgId: string): Promise<void> {",
            "    const q = `",
            "SELECT * FROM billing.entries",
            "WHERE org_id = $1",
            "    `;",
            "    const secret = 'sk-1234567890abcdefghijklmnop';",
            "    const dbUrl = 'postgres://admin:supersecretpw@localhost:5432/app';",
            "    void q; void secret; void dbUrl;",
            "  }",
            "}",
            "export const AFTER_CLASS_VAL = 1;",
        ])
        assert len(lines) >= 1150
        big_file = repo / "src/billing/big-settlement.service.ts"
        big_file.write_text("\n".join(lines) + "\n", encoding="utf-8")

        # 4. SQL migration with CREATE FUNCTION & CREATE TRIGGER
        (repo / "supabase/migrations").mkdir(parents=True)
        sql_file = repo / "supabase/migrations/20261221_test_trigger.sql"
        sql_file.write_text(
            "CREATE OR REPLACE FUNCTION ops.sync_test_mark() RETURNS trigger AS $$\n"
            "BEGIN RETURN NULL; END $$ LANGUAGE plpgsql;\n"
            "CREATE TRIGGER trg_sync_test_mark AFTER INSERT ON ops.items FOR EACH STATEMENT EXECUTE FUNCTION ops.sync_test_mark();\n",
            encoding="utf-8",
        )

        # 5. >500KB JSON contract file + >500KB binary .jar (must be excluded!)
        (repo / "openapi").mkdir(parents=True)
        big_json = repo / "openapi/big.json"
        big_json.write_text('{"pad":"' + ("a" * 520_000) + '","ver":1}\n', encoding="utf-8")
        (repo / "scripts/bin").mkdir(parents=True)
        (repo / "scripts/bin/tool.jar").write_bytes(b"PK\x03\x04" + b"\x00" * 520_000)

        # 6. 40 unrelated files in aaa_unrelated/ matching a broad symbol `commonHelper`
        (repo / "aaa_unrelated").mkdir(parents=True)
        for i in range(40):
            (repo / f"aaa_unrelated/f{i:02d}.ts").write_text(
                "export const c = commonHelper();\n", encoding="utf-8"
            )

        # 7. High-signal same-dir external caller matching rare `processLargeSettlement`
        (repo / "src/billing/settlement-consumer.ts").write_text(
            "export function runCaller(svc: any) { return svc.processLargeSettlement('o1'); }\n",
            encoding="utf-8",
        )

        # 8. Docs (top-level vs archive/), generated, .d.ts & SDK files referencing `processLargeSettlement` (must be excluded from callers!)
        (repo / "Docs/archive").mkdir(parents=True)
        (repo / "Docs/active-note.md").write_text(
            "Top-level prose note mentioning processLargeSettlement.\n", encoding="utf-8"
        )
        (repo / "Docs/archive/old-design.md").write_text(
            "Historical note mentioning processLargeSettlement.\n", encoding="utf-8"
        )
        (repo / "packages/sdks/demo-node").mkdir(parents=True)
        (repo / "packages/sdks/demo-node/api.ts").write_text(
            "export const sdkCall = () => processLargeSettlement('x');\n", encoding="utf-8"
        )
        (repo / "src/billing/client.generated.ts").write_text(
            "export const g = () => processLargeSettlement('x');\n", encoding="utf-8"
        )
        (repo / "src/billing/types.d.ts").write_text(
            "export declare function processLargeSettlement(id: string): void;\n", encoding="utf-8"
        )

        # Noise helper file
        (repo / "src/billing/noise.ts").write_text(
            "export function eval() {}\nexport function sync() {}\nexport function disconnect() {}\nexport function requested() {}\nexport function commonHelper() { return 1; }\n",
            encoding="utf-8",
        )

        git(repo, "add", ".")
        git(repo, "commit", "-m", "init")

        # --- Test A: `--audit-all` on a CLEAN repo returns full_repo_inventory (NOT HEAD~1..HEAD) ---
        rc_aa, inv = run_scanner(repo, out_dir, "--audit-all")
        assert rc_aa == 0 and inv.get("audit_mode") == "full_repo_inventory", inv
        shard_names = [s["shard"] for s in inv["module_shards"]]
        assert "src/billing/" in shard_names and "supabase/migrations/" in shard_names, shard_names
        assert inv["coverage"]["large_file_total"] == 1, inv["coverage"]
        assert any(f["file"] == "src/billing/big-settlement.service.ts" for f in inv["coverage"]["large_files_over_1000_lines"]), inv
        assert any(f["file"] == "openapi/big.json" for f in inv["coverage"]["files_over_500kb"]), inv
        assert not any(f["file"].endswith(".jar") for f in inv["coverage"]["files_over_500kb"]), inv

        # --- Test B: Active working-tree changes ---
        # Modify col-0 SQL line inside processLargeSettlement + touch noise words & commonHelper
        mod_lines = big_file.read_text(encoding="utf-8").splitlines()
        sql_idx = mod_lines.index("WHERE org_id = $1")
        mod_lines[sql_idx] = "WHERE org_id = $1 AND status = 'active' // eval sync disconnect requested commonHelper"
        big_file.write_text("\n".join(mod_lines) + "\n", encoding="utf-8")

        # Modify SQL trigger file
        sql_file.write_text(sql_file.read_text(encoding="utf-8") + "-- tweaked\n", encoding="utf-8")

        # Modify >500KB JSON file
        big_json.write_text('{"pad":"' + ("a" * 520_000) + '","ver":2}\n', encoding="utf-8")

        # Create >16 KiB untracked file so it hits [NOT INLINED] + outline
        untracked = repo / "src/billing/huge-new-helper.ts"
        ut_lines = ["export class HugeNewHelper {"]
        for i in range(450):
            ut_lines.append(f"  public computeStep{i}(value: number): number {{ return value + {i}; }}")
        ut_lines.append("}")
        ut_text = "\n".join(ut_lines) + "\n"
        assert len(ut_text.encode("utf-8")) > 16384
        untracked.write_text(ut_text, encoding="utf-8")

        # Create UTF-8 / space / colon untracked code file
        utf8_file = repo / "src/billing/中文 文件:1.ts"
        utf8_file.write_text("export const utf8Marker = 42;\n", encoding="utf-8")

        # Create sensitive files (must be excluded & counted) + safe .env.example (must stay allowed)
        (repo / ".env.local").write_text("CUSTOM_DSN=secretvalue123456\n", encoding="utf-8")
        (repo / "private.key").write_text("-----BEGIN PRIVATE KEY-----\nABC\n", encoding="utf-8")
        (repo / ".env.example").write_text("CUSTOM_DSN=placeholder\n", encoding="utf-8")

        rc, summary = run_scanner(repo, out_dir)
        assert rc == 0 and summary.get("ok") is True, f"Scanner failed: rc={rc}, {summary}"

        cov = summary["coverage"]
        assert cov["external_caller_sort"] == "weighted_affinity", cov
        assert cov["inlined_diff_files"] >= 3, cov
        large_files = {item["file"]: item["lines"] for item in cov["large_files_over_1000_lines"]}
        assert "src/billing/big-settlement.service.ts" in large_files, large_files
        assert any(f["file"] == "openapi/big.json" for f in cov["files_over_500kb"]), cov
        assert "src/billing/huge-new-helper.ts" in cov["deferred_untracked_files"], cov
        assert "src/billing/中文 文件:1.ts" in [Path(e["file"]).resolve().relative_to(repo.resolve()).as_posix() for e in summary["file_index"]], summary["file_index"]
        assert summary["excluded_sensitive_count"] == 2, summary["excluded_sensitive_count"]
        idx_names = [Path(e["file"]).name for e in summary["file_index"]]
        assert ".env.local" not in idx_names and "private.key" not in idx_names, idx_names
        assert ".env.example" in idx_names, idx_names
        assert all("diff_lines" in e for e in summary["file_index"] if e["inlined"]), summary["file_index"]

        syms = summary["extracted_symbols"]
        assert "processLargeSettlement" in syms, f"col-0 template fallback missed enclosing fn: {syms}"
        for noise in ("eval", "sync", "disconnect", "requested"):
            assert noise not in syms, f"Noise word leaked into symbols: {noise} in {syms}"

        diff_txt = Path(summary["diff_path"]).read_text(encoding="utf-8")
        assert "large file; read hunk windows ±120 lines" in diff_txt
        assert ">500KB — USE STRUCTURED SCRIPT, DO NOT INLINE-EDIT" in diff_txt
        assert "[NOT INLINED — READ ORIGINAL FILE DIRECTLY]" in diff_txt
        # Verify proximity outline picked tail methods (execute & processLargeSettlement) AND SQL symbols!
        big_entry = next(e for e in summary["file_index"] if e["file"].endswith("big-settlement.service.ts"))
        outline_str = " ".join(big_entry["outline"])
        assert "BigSettlementService" in outline_str, outline_str
        assert "processLargeSettlement" in outline_str, f"Proximity outline missed modified tail method: {outline_str}"
        assert "execute" in outline_str, f"OUTLINE_STOPWORDS hid legitimate method `execute`: {outline_str}"
        sql_entry = next(e for e in summary["file_index"] if e["file"].endswith("20261221_test_trigger.sql"))
        sql_outline = " ".join(sql_entry["outline"])
        assert "ops.sync_test_mark" in sql_outline and "trg_sync_test_mark" in sql_outline, sql_outline

        assert "sk-1234567890abcdefghijklmnop" not in diff_txt and "<REDACTED_KEY>" in diff_txt
        assert "supersecretpw" not in diff_txt and "<REDACTED_PW>" in diff_txt

        callers_txt = Path(summary["callers_path"]).read_text(encoding="utf-8")
        assert "old-design.md" not in callers_txt, "Docs markdown leaked into callers.md"
        assert summary["doc_caller_file_count"] == 1, summary["doc_caller_file_count"]
        assert "packages/sdks" not in callers_txt, "SDK path leaked into callers.md"
        assert "client.generated.ts" not in callers_txt, "Generated file leaked into callers.md"
        assert "types.d.ts" not in callers_txt, ".d.ts leaked into callers.md"
        sec2_pos = callers_txt.find("## 2. Top External Parallel Files")
        sec3_pos = callers_txt.find("## 3. External Callers & Sibling Entry Points")
        assert 0 < sec2_pos < sec3_pos, f"Expected ## 2. Top External Parallel Files before ## 3.: {sec2_pos}, {sec3_pos}"
        sec2 = callers_txt[sec2_pos:sec3_pos].splitlines()
        top_entries = [ln for ln in sec2 if ln.startswith("- `")]
        assert top_entries and "settlement-consumer.ts" in top_entries[0], top_entries[:5]

        # --- Test C: col-0 top-level `export const` BELOW a function must NOT misattribute ---
        git(repo, "checkout", "--", "src/billing/big-settlement.service.ts")
        mod2 = big_file.read_text(encoding="utf-8").splitlines()
        mod2[-1] = "export const AFTER_CLASS_VAL = 2;"
        big_file.write_text("\n".join(mod2) + "\n", encoding="utf-8")
        rc_c, sum_c = run_scanner(repo, out_dir, "--paths", "src/billing/big-settlement.service.ts")
        assert rc_c == 0
        assert "processLargeSettlement" not in sum_c["extracted_symbols"], (
            f"Brace-depth guard failed; top-level const misattributed: {sum_c['extracted_symbols']}"
        )

        # --- Test D: Single file >500 diff lines produces contiguous hunk_split recommended_shards ---
        mod3 = big_file.read_text(encoding="utf-8").splitlines()
        for k in range(10, 750, 2):
            mod3[k] = mod3[k] + " // changed"
        big_file.write_text("\n".join(mod3) + "\n", encoding="utf-8")
        rc_d, sum_d = run_scanner(repo, out_dir, "--paths", "src/billing/big-settlement.service.ts")
        assert rc_d == 0
        shards = sum_d["recommended_shards"]
        assert len(shards) >= 2 and all(s["kind"] == "hunk_split" for s in shards), shards
        big_d_entry = sum_d["file_index"][0]
        assert shards[0]["ranges"][0]["start_line"] == big_d_entry["start_line"]
        assert shards[-1]["ranges"][0]["end_line"] == big_d_entry["end_line"]
        for s_prev, s_next in zip(shards, shards[1:]):
            assert s_prev["ranges"][0]["end_line"] + 1 == s_next["ranges"][0]["start_line"], shards

        # --- Test E (Check 17): Hardened sensitive files excluded from diff AND git grep callers ---
        (repo / ".env.production").write_text("CALL=processLargeSettlement\nSECRET=topsecret1234567890\n", encoding="utf-8")
        (repo / "credentials.prod.json").write_text('{"call":"processLargeSettlement"}\n', encoding="utf-8")
        (repo / "AuthKey.p8").write_text("processLargeSettlement\n", encoding="utf-8")
        (repo / ".npmrc").write_text("//registry/:_authToken=processLargeSettlement\n", encoding="utf-8")
        rc_e, sum_e = run_scanner(repo, out_dir)
        assert rc_e == 0
        assert sum_e["excluded_sensitive_count"] >= 6, sum_e["excluded_sensitive_count"]
        callers_e = Path(sum_e["callers_path"]).read_text(encoding="utf-8")
        for sf in (".env.production", "credentials.prod.json", "AuthKey.p8", ".npmrc"):
            assert sf not in callers_e, f"Sensitive file {sf} leaked into callers.md"

        # --- Test F (Check 18): Uneven multi-hunk (small hunk + 700-line hunk) bounded <=500 per shard ---
        git(repo, "checkout", "--", "src/billing/big-settlement.service.ts")
        uneven = big_file.read_text(encoding="utf-8").splitlines()
        uneven[5] = uneven[5] + " // small hunk 1"
        for k in range(300, 960):
            uneven[k] = uneven[k] + " // giant hunk 2"
        big_file.write_text("\n".join(uneven) + "\n", encoding="utf-8")
        rc_f, sum_f = run_scanner(repo, out_dir, "--paths", "src/billing/big-settlement.service.ts")
        assert rc_f == 0
        shards_f = sum_f["recommended_shards"]
        assert len(shards_f) >= 3 and all(s["diff_lines"] <= 500 for s in shards_f), shards_f
        for s_prev, s_next in zip(shards_f, shards_f[1:]):
            assert s_prev["ranges"][0]["end_line"] + 1 == s_next["ranges"][0]["start_line"], shards_f

        # --- Test G (Check 19): NestJS array @Controller + multiline method + 2nd controller isolation ---
        (repo / "src/batch").mkdir(parents=True)
        nest_ctrl = repo / "src/batch/batch.controller.ts"
        nest_ctrl.write_text(
            "@Controller(['v1/batch', 'v1/batches'])\n"
            "export class BatchController {\n"
            "  @Post(':batchId/cancel')\n"
            "  async cancelBatchJob(\n"
            "    batchId: string,\n"
            "    orgId: string,\n"
            "  ): Promise<void> {\n"
            "    const ok = Boolean(batchId && orgId);\n"
            "    void ok;\n"
            "  }\n"
            "}\n"
            "@Controller('v1/other')\n"
            "export class OtherController {}\n",
            encoding="utf-8",
        )
        git(repo, "add", "src/batch/batch.controller.ts")
        git(repo, "commit", "-m", "add nest ctrl")
        nest_ctrl.write_text(
            nest_ctrl.read_text(encoding="utf-8").replace("void ok;", "return void ok;"),
            encoding="utf-8",
        )
        rc_g, sum_g = run_scanner(repo, out_dir, "--paths", "src/batch/batch.controller.ts")
        assert rc_g == 0
        syms_g = sum_g["extracted_symbols"]
        assert "cancelBatchJob" in syms_g, f"Multiline method missed: {syms_g}"
        assert "/v1/batch/:batchId/cancel" in syms_g and "/v1/batches/:batchId/cancel" in syms_g, syms_g
        assert "/v1/other/:batchId/cancel" not in syms_g, syms_g

        # --- Test H (Check 20): --audit-all finds deep z_tail/AGENTS.md past file #200 & infra/schema files ---
        (repo / "a_pad").mkdir(parents=True)
        for i in range(215):
            (repo / f"a_pad/f{i:03d}.ts").write_text(f"export const pad{i} = {i};\n", encoding="utf-8")
        (repo / "z_tail").mkdir(parents=True)
        (repo / "z_tail/AGENTS.md").write_text("# Z Tail Rules\n", encoding="utf-8")
        (repo / "z_tail/worker.ts").write_text("export const w = 1;\n", encoding="utf-8")
        (repo / "prisma").mkdir(parents=True)
        (repo / "prisma/schema.prisma").write_text("model User { id String @id }\n", encoding="utf-8")
        (repo / "Dockerfile").write_text("FROM node:20-alpine\n", encoding="utf-8")
        git(repo, "add", "a_pad", "z_tail", "prisma", "Dockerfile")
        git(repo, "commit", "-m", "add deep agents and infra")
        rc_h, inv_h = run_scanner(repo, out_dir, "--audit-all")
        assert rc_h == 0
        assert any(r.endswith("z_tail/AGENTS.md") for r in inv_h["existing_rules"]), inv_h["existing_rules"]
        assert inv_h["infra_schema_file_count"] >= 2, inv_h
        assert "prisma/schema.prisma" in inv_h["infra_schema_files"] and "Dockerfile" in inv_h["infra_schema_files"], inv_h

        # --- Test I (Checks 21-23): 1-commit clean repo, pruned untracked node_modules, --base untracked count ---
        repo_single = root / "single"
        repo_single.mkdir()
        git(repo_single, "init", "-b", "main")
        git(repo_single, "config", "user.email", "t@example.com")
        git(repo_single, "config", "user.name", "T")
        (repo_single / "index.ts").write_text("export const hello = 1;\n", encoding="utf-8")
        git(repo_single, "add", ".")
        git(repo_single, "commit", "-m", "only commit")
        rc_i1, sum_i1 = run_scanner(repo_single, out_dir)
        assert rc_i1 == 0 and sum_i1["touched_count"] == 1, sum_i1
        (repo_single / "new_pkg/node_modules/evil").mkdir(parents=True)
        (repo_single / "new_pkg/node_modules/evil/bad.ts").write_text("export const bad = 1;\n", encoding="utf-8")
        (repo_single / "new_pkg/good.ts").write_text("export const good = 1;\n", encoding="utf-8")
        rc_i2, sum_i2 = run_scanner(repo_single, out_dir)
        assert rc_i2 == 0
        idx_i2 = [e["file"] for e in sum_i2["file_index"]]
        assert any(f.endswith("new_pkg/good.ts") for f in idx_i2) and not any("node_modules" in f for f in idx_i2), idx_i2
        rc_i3, sum_i3 = run_scanner(repo_single, out_dir, "--base", "HEAD")
        assert rc_i3 == 0 and sum_i3["untracked_outside_base_count"] >= 1, sum_i3

        # --- Test J (Check 24): Persistent session-ledger.json read/merge across invocations ---
        ledger_file = out_dir / "session-ledger.json"
        upd1 = json.dumps({
            "task_paths": ["src/batch/batch.controller.ts"],
            "r1_defects": [{"id": "P1-1", "fp": "src/batch/batch.controller.ts::cancelBatchJob::auth"}],
            "accepted_residuals": ["cooldown-manager.ts:266-267"],
            "round": "R1_BROAD_DISCOVERY",
        })
        rc_j1, sum_j1 = run_scanner(repo, out_dir, "--ledger", str(ledger_file), "--ledger-update-json", upd1)
        assert rc_j1 == 0 and ledger_file.is_file()
        assert sum_j1["inherited_ledger"]["round"] == "R1_BROAD_DISCOVERY"
        upd2 = json.dumps({
            "task_paths": ["src/billing/big-settlement.service.ts"],
            "falsified_doubts": ["false-positive-1"],
            "round": "R2_CLOSED_VERIFICATION",
        })
        rc_j2, sum_j2 = run_scanner(repo, out_dir, "--ledger", str(ledger_file), "--ledger-update-json", upd2)
        assert rc_j2 == 0
        led = sum_j2["inherited_ledger"]
        assert len(led["task_paths"]) == 2 and led["accepted_residuals"] == ["cooldown-manager.ts:266-267"], led
        assert led["falsified_doubts"] == ["false-positive-1"] and led["round"] == "R2_CLOSED_VERIFICATION", led

        # --- Test K (Checks 25-27): Default ledger repo/branch isolation & concurrent flock merge ---
        shared_out = root / "shared-out"
        shared_out.mkdir()
        rc_k1, sum_k1 = run_scanner(
            repo, shared_out, "--ledger-update-json", json.dumps({"task_paths": ["repoA/a.ts"]})
        )
        rc_k2, sum_k2 = run_scanner(
            repo_single, shared_out, "--ledger-update-json", json.dumps({"task_paths": ["repoB/b.ts"]})
        )
        assert rc_k1 == 0 and rc_k2 == 0
        assert sum_k1["ledger_path"] != sum_k2["ledger_path"], (sum_k1["ledger_path"], sum_k2["ledger_path"])
        assert sum_k1["inherited_ledger"]["task_paths"] == ["repoA/a.ts"]
        assert sum_k2["inherited_ledger"]["task_paths"] == ["repoB/b.ts"]

        # Branch isolation within the same repo
        git(repo_single, "checkout", "-b", "feat/isolated-ledger")
        rc_k3, sum_k3 = run_scanner(repo_single, shared_out)
        assert rc_k3 == 0 and sum_k3["ledger_path"] != sum_k2["ledger_path"]
        assert "inherited_ledger" not in sum_k3, f"Branch leaked main ledger: {sum_k3.get('inherited_ledger')}"
        git(repo_single, "checkout", "main")

        # Concurrent multi-process flock merge on the same repo/branch ledger (zero lost writes)
        procs = []
        for idx_p in range(6):
            p = subprocess.Popen(
                [
                    sys.executable, str(SCRIPT),
                    "--repo", str(repo_single),
                    "--out-dir", str(shared_out),
                    "--phase", "review",
                    "--ledger-update-json", json.dumps({"task_paths": [f"concurrent/f{idx_p}.ts"]}),
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                text=True,
            )
            procs.append(p)
        for p in procs:
            _, err_p = p.communicate(timeout=30)
            assert p.returncode == 0, err_p
        rc_k4, sum_k4 = run_scanner(repo_single, shared_out)
        assert rc_k4 == 0
        merged_paths = set(sum_k4["inherited_ledger"]["task_paths"])
        expected_paths = {"repoB/b.ts", *{f"concurrent/f{i}.ts" for i in range(6)}}
        assert expected_paths.issubset(merged_paths), f"Concurrent flock lost updates: {merged_paths}"

        # --- Test L (Checks 28-34): v2.7.0 Large-File Kernel Upgrades ---
        repo_big = root / "repo-big"
        out_big = root / "out-big"
        repo_big.mkdir()
        out_big.mkdir()
        git(repo_big, "init", "-b", "main")
        git(repo_big, "config", "user.email", "test@example.com")
        git(repo_big, "config", "user.name", "Tester")

        # Check 28: TSX nested const handlers (useCallback / arrow) + plain class method
        (repo_big / "apps/portal-web/components/playground").mkdir(parents=True)
        tsx_lines = [
            "export function BigWorkspace() {",
            "  const handleSubmitPrompt = useCallback(async () => { return 1; }, []);",
        ] + [f"  // pad {i}" for i in range(600)] + [
            "  const renderTailPanel = () => { return null; };",
            "}",
            "export class PlainService {",
            "  computeSettlementDelta(amount: number): number {",
            "    return amount;",
            "  }",
            "}",
        ] + [f"// filler {i}" for i in range(450)]
        (repo_big / "apps/portal-web/components/playground/BigWorkspace.tsx").write_text(
            "\n".join(tsx_lines) + "\n", encoding="utf-8"
        )

        # Check 29: Large .prisma schema with models & enums across >1100 lines
        (repo_big / "apps/control-api/prisma").mkdir(parents=True)
        prisma_lines = []
        for idx_m in range(40):
            prisma_lines.append(f"model EntityModel{idx_m} {{")
            prisma_lines.extend([f"  field{f} String" for f in range(28)])
            prisma_lines.append("}")
        prisma_lines.append("enum FinalSettlementStatus {")
        prisma_lines.append("  PENDING")
        prisma_lines.append("}")
        (repo_big / "apps/control-api/prisma/schema.prisma").write_text(
            "\n".join(prisma_lines) + "\n", encoding="utf-8"
        )

        # Check 30: Large .spec.ts with describe + long-gap it blocks
        (repo_big / "apps/control-api/src/modules/pricing/__tests__").mkdir(parents=True)
        spec_lines = [
            "describe('PricingSuite', () => {",
            "  it('handles baseline case', () => { expect(1).toBe(1); });",
        ] + [f"  // spec pad {i}" for i in range(450)] + [
            "  it('handles deep tail edge case', () => { expect(2).toBe(2); });",
        ] + [f"  // spec tail {i}" for i in range(600)] + ["});"]
        (repo_big / "apps/control-api/src/modules/pricing/__tests__/pricing.spec.ts").write_text(
            "\n".join(spec_lines) + "\n", encoding="utf-8"
        )

        # Check 31 & 32: Live contract Docs/gateway-control-plane-openapi.yaml (>500KB) + i18n JSON + archive/md excluded
        (repo_big / "Docs/archive").mkdir(parents=True)
        openapi_lines = ["openapi: 3.1.0", "paths:"]
        for idx_p in range(120):
            openapi_lines.append(f"  /v1/resource-{idx_p}:")
            openapi_lines.append("    get:")
            openapi_lines.append(f"      description: {'x' * 4300}")
        (repo_big / "Docs/gateway-control-plane-openapi.yaml").write_text(
            "\n".join(openapi_lines) + "\n", encoding="utf-8"
        )
        (repo_big / "Docs/archive/legacy.yaml").write_text("openapi: 3.0.0\npaths:\n  /old:\n", encoding="utf-8")
        (repo_big / "Docs/notes.md").write_text("# Prose notes\n", encoding="utf-8")
        (repo_big / "packages/ui/i18n").mkdir(parents=True)
        json_obj = {f"section_{i:02d}": {f"k{j}": f"val-{i}-{j}" for j in range(12)} for i in range(90)}
        (repo_big / "packages/ui/i18n/en.json").write_text(json.dumps(json_obj, indent=2) + "\n", encoding="utf-8")

        # Check 33: Monorepo >30-file bucket drill-down + <1000L dense (>100KB) SQL file
        for mod_name, count in [("pricing", 20), ("settlement", 18)]:
            mdir = repo_big / f"apps/control-api/src/modules/{mod_name}"
            mdir.mkdir(parents=True, exist_ok=True)
            for idx_f in range(count):
                (mdir / f"{mod_name}_{idx_f}.ts").write_text(
                    f"export function {mod_name}Op{idx_f}() {{ return {idx_f}; }}\n", encoding="utf-8"
                )
        (repo_big / "ops/db-init").mkdir(parents=True)
        dense_sql_lines = [f"INSERT INTO cfg VALUES ({i}, '{'D' * 400}');" for i in range(300)]
        (repo_big / "ops/db-init/02-seed-config.sql").write_text(
            "\n".join(dense_sql_lines) + "\n", encoding="utf-8"
        )

        # Check 34: Large (>=1000L) external caller referencing a modified helper symbol
        (repo_big / "apps/control-api/src/modules/shared").mkdir(parents=True)
        (repo_big / "apps/control-api/src/modules/shared/shared-contract.ts").write_text(
            "export function computeCanonicalReserve(x: number): number {\n  return x * 2;\n}\n",
            encoding="utf-8",
        )
        big_caller_lines = [
            "import { computeCanonicalReserve } from '../shared/shared-contract';",
            "export class HugeOrchestratorService {",
            "  async runPreflightCheck(n: number) {",
            "    return n + 1;",
            "  }",
        ] + [f"  // caller pad {i}" for i in range(550)] + [
            "  async executeCanonicalSettlement(n: number) {",
            "    return computeCanonicalReserve(n);",
            "  }",
        ] + [f"  // caller tail {i}" for i in range(550)] + ["}"]
        (repo_big / "apps/control-api/src/modules/settlement/huge-orchestrator.service.ts").write_text(
            "\n".join(big_caller_lines) + "\n", encoding="utf-8"
        )

        git(repo_big, "add", ".")
        git(repo_big, "commit", "-m", "initial monorepo monolith fixture")

        # Run --audit-all on clean monorepo (Checks 32 & 33)
        rc_l1, sum_l1 = run_scanner(repo_big, out_big, "--audit-all")
        assert rc_l1 == 0 and sum_l1["audit_mode"] == "full_repo_inventory", sum_l1
        over500_files = [x["file"] for x in sum_l1["coverage"]["files_over_500kb"]]
        assert "Docs/gateway-control-plane-openapi.yaml" in over500_files, over500_files
        assert "Docs/archive/legacy.yaml" not in over500_files, over500_files
        shard_names = [s["shard"] for s in sum_l1["module_shards"]]
        assert "apps/control-api/src/modules/pricing/" in shard_names, shard_names
        assert "apps/control-api/src/modules/settlement/" in shard_names, shard_names
        dense_paths = [d["file"] for d in sum_l1["coverage"]["dense_files_over_100kb"]]
        assert "ops/db-init/02-seed-config.sql" in dense_paths, dense_paths
        dense_entry = [d for d in sum_l1["coverage"]["dense_files_over_100kb"] if d["file"] == "ops/db-init/02-seed-config.sql"][0]
        assert dense_entry["est_read_pages"] >= 3 and dense_entry["lines"] < 1000, dense_entry

        # Touch files to verify Checks 28, 29, 30, 31, 33 (file_index dense tag), 34 (callers.md hits + outline)
        for rel_t, append_line in [
            ("apps/portal-web/components/playground/BigWorkspace.tsx", "// edit tsx\n"),
            ("apps/control-api/prisma/schema.prisma", "// edit prisma\n"),
            ("apps/control-api/src/modules/pricing/__tests__/pricing.spec.ts", "// edit spec\n"),
            ("Docs/gateway-control-plane-openapi.yaml", "# edit openapi\n"),
            ("packages/ui/i18n/en.json", ""),
            ("ops/db-init/02-seed-config.sql", "-- edit dense sql\n"),
            ("apps/control-api/src/modules/shared/shared-contract.ts", ""),
        ]:
            tp = repo_big / rel_t
            if rel_t.endswith("en.json"):
                tp.write_text(tp.read_text(encoding="utf-8").replace('"val-0-0"', '"val-0-0-upd"'), encoding="utf-8")
            elif rel_t.endswith("shared-contract.ts"):
                tp.write_text(
                    "export function computeCanonicalReserve(x: number): number {\n  return x * 3;\n}\n",
                    encoding="utf-8",
                )
            else:
                tp.write_text(tp.read_text(encoding="utf-8") + append_line, encoding="utf-8")

        rc_l2, sum_l2 = run_scanner(repo_big, out_big)
        assert rc_l2 == 0, sum_l2
        repo_big_res = repo_big.resolve()
        by_file = {str(Path(e["file"]).resolve().relative_to(repo_big_res)): e for e in sum_l2["file_index"]}
        # Check 28: TSX outline has nested const handlers + plain method
        tsx_out = " ".join(by_file["apps/portal-web/components/playground/BigWorkspace.tsx"].get("outline", []))
        assert "handleSubmitPrompt" in tsx_out and "renderTailPanel" in tsx_out and "computeSettlementDelta" in tsx_out, tsx_out
        # Check 29: Prisma outline has model + tail enum
        pri_out = " ".join(by_file["apps/control-api/prisma/schema.prisma"].get("outline", []))
        assert "model:EntityModel0" in pri_out and "enum:FinalSettlementStatus" in pri_out, pri_out
        # Check 30: Large spec outline has describe + deep tail it
        spec_out = " ".join(by_file["apps/control-api/src/modules/pricing/__tests__/pricing.spec.ts"].get("outline", []))
        assert "describe:PricingSuite" in spec_out and "it:handles deep tail edge case" in spec_out, spec_out
        # Check 31 & 32: OpenAPI & JSON outlines populated + live Docs contract included
        oa_out = " ".join(by_file["Docs/gateway-control-plane-openapi.yaml"].get("outline", []))
        assert "/v1/resource-" in oa_out and by_file["Docs/gateway-control-plane-openapi.yaml"].get("over_500kb"), oa_out
        en_out = " ".join(by_file["packages/ui/i18n/en.json"].get("outline", []))
        assert "section_00" in en_out, en_out
        # Check 33: <1000L dense >100KB SQL tagged in diff file_index + coverage
        sql_entry = by_file["ops/db-init/02-seed-config.sql"]
        assert sql_entry.get("dense_file") and sql_entry.get("est_read_pages", 0) >= 3, sql_entry
        assert any(d["file"] == "ops/db-init/02-seed-config.sql" for d in sum_l2["coverage"]["dense_files_over_100kb"])
        # Check 34: callers.md ## 3. has hits: L... and outline: for >=1000L external caller
        callers_l2 = Path(sum_l2["callers_path"]).read_text(encoding="utf-8")
        assert "huge-orchestrator.service.ts" in callers_l2, callers_l2
        assert "hits: L" in callers_l2 and "executeCanonicalSettlement" in callers_l2, callers_l2

        # --- Test M (Checks 35-42): v2.8.0 Large-Commit Sharding, Mirror Dedup, Contract Symbols & Seed Isolation ---
        repo_v28 = root / "repo-v28"
        out_v28 = root / "out-v28"
        repo_v28.mkdir()
        out_v28.mkdir()
        git(repo_v28, "init", "-b", "main")
        git(repo_v28, "config", "user.email", "test@example.com")
        git(repo_v28, "config", "user.name", "Tester")

        # Fixtures for mirror pair, Prisma, Next.js BFF, external callers, test pollution, dense wide diff, monolith gap & seed SQL
        (repo_v28 / "openapi").mkdir(parents=True)
        (repo_v28 / "Docs").mkdir(parents=True)
        (repo_v28 / "apps/control-api/prisma").mkdir(parents=True)
        (repo_v28 / "apps/control-api/src/modules/billing/__tests__").mkdir(parents=True)
        (repo_v28 / "apps/admin-web/app/api/admin/billing-guard").mkdir(parents=True)
        (repo_v28 / "apps/admin-web/components").mkdir(parents=True)
        (repo_v28 / "supabase/migrations").mkdir(parents=True)

        oa_v1 = "openapi: 3.1.0\npaths:\n  /v1/health:\n    get:\n      summary: ok\ncomponents:\n  schemas:\n    HealthResp:\n      type: object\n"
        (repo_v28 / "openapi/openapi.yaml").write_text(oa_v1, encoding="utf-8")
        (repo_v28 / "Docs/gateway-control-plane-openapi.yaml").write_text(oa_v1, encoding="utf-8")
        (repo_v28 / "apps/control-api/prisma/schema.prisma").write_text(
            'model WalletReserveLedger {\n  id String @id\n  @@map("wallet_reserve_ledgers")\n}\n',
            encoding="utf-8",
        )
        (repo_v28 / "apps/control-api/src/modules/billing/billing.controller.ts").write_text(
            "export class BillingController {\n  route = '/admin/v1/billing-guard';\n  call(prisma: any) { return prisma.walletReserveLedger.findMany(); }\n}\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/control-api/src/modules/billing/billing.service.ts").write_text(
            "export function reconcileBillingReserve(x: number) {\n  return x + 1;\n}\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/control-api/src/modules/billing/__tests__/billing.service.spec.ts").write_text(
            "function makeFakeRedis() { return {}; }\nfunction setupStream() { return {}; }\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/admin-web/app/api/admin/billing-guard/route.ts").write_text(
            "export async function GET() { return new Response('ok'); }\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/admin-web/components/BillingGuardPanel.tsx").write_text(
            "export function BillingGuardPanel() {\n  const load = () => fetch('/api/admin/billing-guard');\n  return null;\n}\n",
            encoding="utf-8",
        )
        # Check 41: Monolith >1000L with >400L single-method gap containing explicit section comment + JSX landmark
        mono_lines = [
            "export function GiantMonolithWorkspace() {",
        ] + [f"  const v{i} = {i};" for i in range(420)] + [
            "  // === Phase 2: Settlement Reconciliation ===",
        ] + [f"  const w{i} = {i};" for i in range(420)] + [
            '  return <TabsContent value="reconciliation">ok</TabsContent>;',
        ] + [f"  // pad {i}" for i in range(250)] + ["}"]
        (repo_v28 / "apps/admin-web/components/GiantMonolithWorkspace.tsx").write_text(
            "\n".join(mono_lines) + "\n", encoding="utf-8"
        )
        # Check 42: Huge seed SQL vs hand-written business monolith
        (repo_v28 / "supabase/migrations/20260807_seed_all_models.sql").write_text(
            "\n".join([f"INSERT INTO models VALUES ({i});" for i in range(1100)]) + "\n",
            encoding="utf-8",
        )
        # Check 37: Dense wide-line file (~180L, ~55KB) to force byte-capped sharding (<450L yet >36KB!)
        (repo_v28 / "apps/control-api/src/modules/billing/wide-matrix.ts").write_text(
            "export const MATRIX = [\n" + "\n".join([f"  '{i:04d}-{'A' * 310}'," for i in range(180)]) + "\n];\n",
            encoding="utf-8",
        )

        git(repo_v28, "add", ".")
        git(repo_v28, "commit", "-m", "v28 baseline")

        # Check 42: --audit-all isolates *_seed_*.sql into seed_or_data_files, keeping large_files_over_1000_lines clean
        rc_m0, sum_m0 = run_scanner(repo_v28, out_v28, "--audit-all")
        assert rc_m0 == 0, sum_m0
        seed_paths = [x["file"] for x in sum_m0["coverage"]["seed_or_data_files"]]
        biz_large_paths = [x["file"] for x in sum_m0["coverage"]["large_files_over_1000_lines"]]
        assert "supabase/migrations/20260807_seed_all_models.sql" in seed_paths, seed_paths
        assert "supabase/migrations/20260807_seed_all_models.sql" not in biz_large_paths, biz_large_paths
        assert "apps/admin-web/components/GiantMonolithWorkspace.tsx" in biz_large_paths, biz_large_paths

        # Checks 35, 36, 37, 38, 40, 41: Edit OpenAPI mirror identically + Prisma + BFF + prod + spec + wide-matrix + monolith
        oa_v2 = oa_v1.replace(
            "      summary: ok\n",
            "      summary: ok\n  /admin/v1/billing-guard:\n    get:\n      summary: guard\n",
        )
        (repo_v28 / "openapi/openapi.yaml").write_text(oa_v2, encoding="utf-8")
        (repo_v28 / "Docs/gateway-control-plane-openapi.yaml").write_text(oa_v2, encoding="utf-8")
        (repo_v28 / "apps/control-api/prisma/schema.prisma").write_text(
            'model WalletReserveLedger {\n  id String @id\n  status String\n  @@map("wallet_reserve_ledgers")\n}\n',
            encoding="utf-8",
        )
        (repo_v28 / "apps/control-api/src/modules/billing/billing.service.ts").write_text(
            "export function reconcileBillingReserve(x: number) {\n  return x + 2;\n}\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/control-api/src/modules/billing/__tests__/billing.service.spec.ts").write_text(
            "function makeFakeRedis() { return { ok: true }; }\nfunction setupStream() { return { ok: true }; }\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/admin-web/app/api/admin/billing-guard/route.ts").write_text(
            "export async function GET() { return new Response('ok-v2'); }\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/control-api/src/modules/billing/wide-matrix.ts").write_text(
            "export const MATRIX = [\n" + "\n".join([f"  '{i:04d}-{'B' * 310}'," for i in range(180)]) + "\n];\n",
            encoding="utf-8",
        )
        (repo_v28 / "apps/admin-web/components/GiantMonolithWorkspace.tsx").write_text(
            (repo_v28 / "apps/admin-web/components/GiantMonolithWorkspace.tsx").read_text(encoding="utf-8") + "// touch\n",
            encoding="utf-8",
        )

        rc_m1, sum_m1 = run_scanner(repo_v28, out_v28)
        assert rc_m1 == 0, sum_m1
        # Check 36: Test helpers excluded when prod files exist
        syms_m1 = set(sum_m1["extracted_symbols"])
        assert "makeFakeRedis" not in syms_m1 and "setupStream" not in syms_m1, syms_m1
        assert "reconcileBillingReserve" in syms_m1, syms_m1
        # Check 40: OpenAPI path + Prisma model/camelCase + Next.js BFF route all extracted & matched real external callers
        assert "/admin/v1/billing-guard" in syms_m1, syms_m1
        assert "WalletReserveLedger" in syms_m1 and "walletReserveLedger" in syms_m1, syms_m1
        assert "/api/admin/billing-guard" in syms_m1, syms_m1
        callers_m1 = Path(sum_m1["callers_path"]).read_text(encoding="utf-8")
        assert "BillingController" in callers_m1 or "billing.controller.ts" in callers_m1, callers_m1
        assert "BillingGuardPanel.tsx" in callers_m1, callers_m1
        # Check 35: ## 2. Top External Parallel Files strictly before ## 3.
        assert 0 < callers_m1.find("## 2. Top External Parallel Files") < callers_m1.find("## 3. External Callers"), callers_m1[:400]
        # Check 38: Byte-identical mirror skipped from duplicate diff inlining
        mirrors = sum_m1["coverage"]["mirror_skipped_files"]
        assert len(mirrors) == 1 and mirrors[0]["file"] == "Docs/gateway-control-plane-openapi.yaml" and mirrors[0]["mirror_of"] == "openapi/openapi.yaml", mirrors
        assert sum_m1["coverage"]["mirror_drift_warnings"] == [], sum_m1["coverage"]["mirror_drift_warnings"]
        # Check 37: Byte-bounded recommended_shards: wide-matrix.ts split strictly <= 36KB & <= 650L
        for sh in sum_m1["recommended_shards"]:
            assert sh["diff_lines"] <= 650, sh
            assert sh["est_bytes"] <= 36 * 1024, sh
        assert any(sh["kind"] == "hunk_split" and sh["ranges"][0]["file"].endswith("wide-matrix.ts") for sh in sum_m1["recommended_shards"]), sum_m1["recommended_shards"]
        # Check 41: Sparse monolith landmarks in outline
        v28_res = repo_v28.resolve()
        by_f_m1 = {str(Path(e["file"]).resolve().relative_to(v28_res)): e for e in sum_m1["file_index"]}
        mono_out = " ".join(by_f_m1["apps/admin-web/components/GiantMonolithWorkspace.tsx"].get("outline", []))
        assert "sec:Phase 2: Settlement Reconciliation" in mono_out and "jsx:reconciliation" in mono_out, mono_out

        # Check 39: Mirror drift detection when ONLY openapi/openapi.yaml diverges from Docs/ copy
        (repo_v28 / "Docs/gateway-control-plane-openapi.yaml").write_text(oa_v1, encoding="utf-8")
        rc_m2, sum_m2 = run_scanner(repo_v28, out_v28, "--paths", "openapi/openapi.yaml")
        assert rc_m2 == 0, sum_m2
        drifts = sum_m2["coverage"]["mirror_drift_warnings"]
        assert len(drifts) == 1 and "MIRROR DRIFT DETECTED" in drifts[0], drifts
        assert "WARNING: MIRROR DRIFT DETECTED" in Path(sum_m2["diff_path"]).read_text(encoding="utf-8")

        # --- Test N (Checks 43-45): v2.9.0 Historical Docs Clutter & Docs/archive/** Exclusion ---
        repo_docs = root / "repo-docs"
        out_docs = root / "out-docs"
        repo_docs.mkdir()
        out_docs.mkdir()
        git(repo_docs, "init", "-b", "main")
        git(repo_docs, "config", "user.email", "test@example.com")
        git(repo_docs, "config", "user.name", "Tester")
        (repo_docs / "src").mkdir()
        (repo_docs / "Docs/archive/2026-09").mkdir(parents=True)
        (repo_docs / "src/engine.ts").write_text("export function computeBillingDeltaV9(x: number) { return x; }\n", encoding="utf-8")
        (repo_docs / "Docs/archive/2026-09/old-audit.md").write_text("Mentions computeBillingDeltaV9 in archive.\n", encoding="utf-8")
        git(repo_docs, "add", ".")
        git(repo_docs, "commit", "-m", "commit 1")
        (repo_docs / "src/engine.ts").write_text("export function computeBillingDeltaV9(x: number) { return x + 1; }\n", encoding="utf-8")
        git(repo_docs, "add", ".")
        git(repo_docs, "commit", "-m", "commit 2")

        # Create 45 untracked Docs/*.md files while keeping code tree 100% clean
        for idx_d in range(45):
            (repo_docs / f"Docs/historical-plan-{idx_d:02d}-v1.md").write_text("# Old plan\n", encoding="utf-8")

        # Check 43: 45 untracked Docs/*.md + 0 code edits -> falls back to HEAD~1..HEAD with dirty_code_count=0!
        rc_n1, sum_n1 = run_scanner(repo_docs, out_docs)
        assert rc_n1 == 0, sum_n1
        assert sum_n1["dirty_code_count"] == 0, sum_n1
        assert sum_n1["excluded_untracked_doc_count"] == 45, sum_n1
        assert "HEAD~1..HEAD" in sum_n1["comparison_mode"] and sum_n1["touched_count"] == 1, sum_n1

        # Check 44 & 45: Edit 1 code file alongside 45 untracked Docs/*.md -> dirty_code_count=1 & Docs/archive/** excluded at git-grep layer
        (repo_docs / "src/engine.ts").write_text("export function computeBillingDeltaV9(x: number) { return x + 2; }\n", encoding="utf-8")
        rc_n2, sum_n2 = run_scanner(repo_docs, out_docs)
        assert rc_n2 == 0, sum_n2
        assert sum_n2["dirty_code_count"] == 1 and sum_n2["excluded_untracked_doc_count"] == 45, sum_n2
        assert "active working-tree vs HEAD" in sum_n2["comparison_mode"], sum_n2
        callers_n2 = Path(sum_n2["callers_path"]).read_text(encoding="utf-8")
        assert "old-audit.md" not in callers_n2 and sum_n2["doc_caller_file_count"] == 0, (sum_n2["doc_caller_file_count"], callers_n2)

        # --- Test O (Checks 46-48): v2.10.0 BullMQ Queue, NestJS @OnEvent/emit & i18n Dotted-Key Caller Tracing ---
        repo_v210 = root / "repo-v210"
        out_v210 = root / "out-v210"
        repo_v210.mkdir()
        out_v210.mkdir()
        git(repo_v210, "init", "-b", "main")
        git(repo_v210, "config", "user.email", "test@example.com")
        git(repo_v210, "config", "user.name", "Tester")
        (repo_v210 / "apps/control-api/src/modules/video").mkdir(parents=True)
        (repo_v210 / "apps/control-api/src/modules/billing").mkdir(parents=True)
        (repo_v210 / "packages/ui-components/src/i18n").mkdir(parents=True)
        (repo_v210 / "apps/admin-web/components").mkdir(parents=True)

        (repo_v210 / "apps/control-api/src/modules/video/video-oss.processor.ts").write_text(
            "@Processor('video-oss-transfer')\n"
            "export class VideoOssProcessor {\n"
            "  async process(job: any) {\n"
            "    return job.id;\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        (repo_v210 / "apps/control-api/src/modules/video/video-enqueue.service.ts").write_text(
            "export class VideoEnqueueService {\n"
            "  constructor(@InjectQueue('video-oss-transfer') private readonly q: any) {}\n"
            "}\n",
            encoding="utf-8",
        )
        (repo_v210 / "apps/control-api/src/modules/billing/reserve-settled.listener.ts").write_text(
            "export class ReserveSettledListener {\n"
            "  @OnEvent('billing.reserve.settled')\n"
            "  async onSettled(ev: any) {\n"
            "    return ev.id;\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        (repo_v210 / "apps/control-api/src/modules/billing/settlement-emitter.service.ts").write_text(
            "export class SettlementEmitterService {\n"
            "  notify(ee: any) {\n"
            "    ee.emit('billing.reserve.settled', { ok: true });\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        (repo_v210 / "packages/ui-components/src/i18n/en.json").write_text(
            '{\n'
            '  "billingGuard": {\n'
            '    "quotaTitle": "Old Title",\n'
            '    "legacyBanner": "Deprecated Banner"\n'
            '  }\n'
            '}\n',
            encoding="utf-8",
        )
        (repo_v210 / "apps/admin-web/components/QuotaPanel.tsx").write_text(
            "export function QuotaPanel({ t }: any) {\n"
            "  return <div>{t('billingGuard.quotaTitle')}{t('billingGuard.legacyBanner')}</div>;\n"
            "}\n",
            encoding="utf-8",
        )
        git(repo_v210, "add", ".")
        git(repo_v210, "commit", "-m", "init v210 fixtures")

        # Edit ONLY inside @Processor method body, inside @OnEvent method body, and edit+delete keys in i18n/en.json
        (repo_v210 / "apps/control-api/src/modules/video/video-oss.processor.ts").write_text(
            "@Processor('video-oss-transfer')\n"
            "export class VideoOssProcessor {\n"
            "  async process(job: any) {\n"
            "    return job.id + '-v2';\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        (repo_v210 / "apps/control-api/src/modules/billing/reserve-settled.listener.ts").write_text(
            "export class ReserveSettledListener {\n"
            "  @OnEvent('billing.reserve.settled')\n"
            "  async onSettled(ev: any) {\n"
            "    return ev.id + '-v2';\n"
            "  }\n"
            "}\n",
            encoding="utf-8",
        )
        (repo_v210 / "packages/ui-components/src/i18n/en.json").write_text(
            '{\n'
            '  "billingGuard": {\n'
            '    "quotaTitle": "Updated Quota Title"\n'
            '  }\n'
            '}\n',
            encoding="utf-8",
        )
        rc_o, sum_o = run_scanner(repo_v210, out_v210)
        assert rc_o == 0, sum_o
        syms_o = set(sum_o["extracted_symbols"])
        callers_o = Path(sum_o["callers_path"]).read_text(encoding="utf-8")
        # Check 46: BullMQ @Processor body edit -> 'video-oss-transfer' -> finds @InjectQueue producer
        assert "video-oss-transfer" in syms_o and "video-enqueue.service.ts" in callers_o, (syms_o, callers_o)
        # Check 47: NestJS @OnEvent body edit -> 'billing.reserve.settled' -> finds .emit(...) producer
        assert "billing.reserve.settled" in syms_o and "settlement-emitter.service.ts" in callers_o, (syms_o, callers_o)
        # Check 48: i18n/en.json modified & deleted dotted keys -> finds React t('...') consumer
        assert "billingGuard.quotaTitle" in syms_o and "billingGuard.legacyBanner" in syms_o, syms_o
        assert "QuotaPanel.tsx" in callers_o, callers_o

        # --- Fixture P: Scoped --paths missing_closure_deps detection on dirty working tree ---
        repo_p = root / "repo-p-closure"
        out_p = root / "out-p-closure"
        repo_p.mkdir()
        out_p.mkdir()
        git(repo_p, "init")
        git(repo_p, "config", "user.email", "test@example.com")
        git(repo_p, "config", "user.name", "Test")
        (repo_p / "src").mkdir()
        (repo_p / "src/errors.ts").write_text("export class BaseError extends Error {}\n", encoding="utf-8")
        (repo_p / "src/app.ts").write_text("import { BaseError } from './errors.ts';\nexport const x = BaseError;\n", encoding="utf-8")
        git(repo_p, "add", ".")
        git(repo_p, "commit", "-m", "init closure fixture")

        # Create untracked helper + add new export in modified errors.ts, then scope ONLY to src/app.ts
        (repo_p / "src/helper.ts").write_text("export const helperVal = 1;\n", encoding="utf-8")
        (repo_p / "src/errors.ts").write_text(
            "export class BaseError extends Error {}\nexport class AspectError extends Error {}\n",
            encoding="utf-8",
        )
        (repo_p / "src/app.ts").write_text(
            "import { helperVal } from './helper.ts';\n"
            "import { BaseError, AspectError } from './errors.ts';\n"
            "export const out = [helperVal, BaseError, AspectError];\n",
            encoding="utf-8",
        )
        rc_p1, sum_p1 = run_scanner(repo_p, out_p, "--paths", "src/app.ts")
        assert rc_p1 == 0, sum_p1
        deps_p1 = sum_p1.get("missing_closure_deps", [])
        callers_p1 = Path(sum_p1["callers_path"]).read_text(encoding="utf-8")
        # Check 49: Scoped --paths detects BOTH untracked helper.ts and unscoped modified export AspectError
        assert any(d["missing_path"] == "src/helper.ts" and d["reason"] == "untracked_outside_scope" for d in deps_p1), deps_p1
        assert any(
            d["missing_path"] == "src/errors.ts"
            and d["reason"] == "unscoped_modified_export"
            and "AspectError" in d.get("symbols", [])
            for d in deps_p1
        ), deps_p1
        assert "Missing Closure Dependencies" in callers_p1 and "src/helper.ts" in callers_p1, callers_p1

        # Check 50: Including all required files in --paths clears missing_closure_deps cleanly
        rc_p2, sum_p2 = run_scanner(repo_p, out_p, "--paths", "src/app.ts", "src/helper.ts", "src/errors.ts")
        assert rc_p2 == 0, sum_p2
        assert not sum_p2.get("missing_closure_deps"), sum_p2

        # Check 51: Leading ./ in --paths matches working-tree files cleanly (never falls back to HEAD~1..HEAD)
        rc_p3, sum_p3 = run_scanner(repo_p, out_p, "--paths", "./src/app.ts", "./src/helper.ts", "./src/errors.ts")
        assert rc_p3 == 0, sum_p3
        assert "active working-tree vs HEAD" in sum_p3["comparison_mode"], sum_p3
        assert not sum_p3.get("missing_closure_deps"), sum_p3

        # Check 52: Staged new file (A ) with default import + git mv rename-source deletion + untracked subdir + sensitive exclusion
        (repo_p / "src/legacy.ts").write_text("export const oldVal = 1;\n", encoding="utf-8")
        git(repo_p, "add", "src/legacy.ts")
        git(repo_p, "commit", "-m", "add legacy")
        git(repo_p, "mv", "src/legacy.ts", "src/renamed.ts")
        (repo_p / "src/default-helper.ts").write_text("export default 42;\n", encoding="utf-8")
        git(repo_p, "add", "src/default-helper.ts")
        (repo_p / "src/untracked-dir").mkdir()
        (repo_p / "src/untracked-dir/sub.ts").write_text("export const sub = 1;\n", encoding="utf-8")
        (repo_p / "src/credentials.json").write_text('{"secret":"nope"}\n', encoding="utf-8")
        (repo_p / "src/errors.ts").write_text(
            "export class BaseError extends Error {}\nexport const $count = 1;\nexport const stream$ = 2;\n",
            encoding="utf-8",
        )
        (repo_p / "src/app.ts").write_text(
            'const re = /`/g;\n'
            'const msg = `err ${"x".replace("`", "\'")}`;\n'
            "import defH from './default-helper.ts';\n"
            "import { oldVal } from './legacy.ts';\n"
            "import { $count, stream$ } from './errors.ts';\n"
            "import creds from './credentials.json';\n"
            "export async function run() { return [re, msg, defH, oldVal, $count, stream$, creds, await import('./untracked-dir/sub.ts')]; }\n",
            encoding="utf-8",
        )
        rc_p4, sum_p4 = run_scanner(repo_p, out_p, "--paths", "./src/app.ts")
        assert rc_p4 == 0, sum_p4
        deps_p4 = sum_p4.get("missing_closure_deps", [])
        # Check 52: Staged A default import & git mv source deletion detected
        assert any(d["missing_path"] == "src/default-helper.ts" and d["reason"] == "added_outside_scope" for d in deps_p4), deps_p4
        assert any(d["missing_path"] == "src/legacy.ts" and d["reason"] == "deleted_outside_scope" for d in deps_p4), deps_p4
        # Check 53: Untracked subdir O(1) match detected AFTER regex/template interpolation, while sensitive credentials.json is excluded
        assert any(d["missing_path"] == "src/untracked-dir/sub.ts" and d["reason"] == "untracked_outside_scope" for d in deps_p4), deps_p4
        assert not any("credentials.json" in d["missing_path"] for d in deps_p4), deps_p4
        # Check 54: $-prefixed and $-suffixed exports detected in unscoped modified file
        err_dep = next((d for d in deps_p4 if d["missing_path"] == "src/errors.ts"), None)
        assert err_dep is not None and set(err_dep.get("symbols", [])) >= {"$count", "stream$"}, deps_p4

    print("ALL 54 capture-review-context.py v2.10.0 UNIT TESTS PASSED")
    return 0


if __name__ == "__main__":
    sys.exit(main())
