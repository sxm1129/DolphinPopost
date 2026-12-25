# Standalone HTML Architecture Deepening Report Scaffold (Fallback)

Use this self-contained dark/light HTML scaffold when `~/.agents/skills/archify/SKILL.md` is not available. Write to `<artifactDir>/scratch/arch-review-<timestamp>.html` so zero untracked clutter lands in the repository root.

```html
<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <title>Architecture Deepening Survey</title>
  <style>
    :root { --bg:#0f172a; --card:#1e293b; --text:#f8fafc; --muted:#94a3b8; --border:#334155; --strong:#10b981; --worth:#f59e0b; --spec:#64748b; --code:#0b1120; }
    @media (prefers-color-scheme: light) {
      :root { --bg:#f8fafc; --card:#ffffff; --text:#0f172a; --muted:#475569; --border:#e2e8f0; --strong:#059669; --worth:#d97706; --spec:#64748b; --code:#f1f5f9; }
    }
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background:var(--bg); color:var(--text); max-width:1080px; margin:0 auto; padding:32px 20px; line-height:1.6; }
    .card { background:var(--card); border:1px solid var(--border); border-radius:12px; padding:24px; margin-bottom:24px; }
    .badge { display:inline-block; padding:2px 10px; border-radius:999px; font-size:12px; font-weight:600; color:#fff; }
    .badge-strong { background:var(--strong); } .badge-worth { background:var(--worth); } .badge-spec { background:var(--spec); }
    .grid { display:grid; grid-template-columns:1fr 1fr; gap:16px; margin-top:12px; }
    pre { background:var(--code); border:1px solid var(--border); border-radius:8px; padding:14px; overflow-x:auto; font-size:13px; }
    .muted { color:var(--muted); font-size:14px; }
  </style>
</head>
<body>
  <h1>Architecture Deepening Candidates</h1>
  <p class="muted">Baseline: <code>&lt;branch @ sha&gt;</code> · Scope: <code>&lt;target&gt;</code></p>

  <div class="card">
    <span class="badge badge-strong">Strong</span>
    <h2>1. &lt;Candidate Deepened Module Name&gt;</h2>
    <p class="muted">Files: <code>&lt;file list&gt;</code></p>
    <p><strong>Friction (Shallow / Poor Locality):</strong> &lt;Plain explanation&gt;</p>
    <p><strong>Deepening Proposal &amp; Seam Benefit:</strong> &lt;How Leverage, Locality, and Seam tests improve&gt;</p>
    <div class="grid">
      <div><strong>Before (Shallow / Scattered)</strong><pre>&lt;ASCII / SVG diagram&gt;</pre></div>
      <div><strong>After (Deep Module &amp; Clean Seam)</strong><pre>&lt;ASCII / SVG diagram&gt;</pre></div>
    </div>
  </div>

  <div class="card">
    <h2>Top Recommendation</h2>
    <p>&lt;Which candidate to tackle first, blast radius (Local vs Wide Expand-Contract), and why.&gt;</p>
  </div>
</body>
</html>
```
