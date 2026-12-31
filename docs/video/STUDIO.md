# Local Video Studio

Open an existing project with `popost video preview <project> --edit` and optionally
`--reference <video>`. Keep the preview process running while using its local URL.
The same preview command continues to support the original read-only interface.

The editor uses the existing project model: sequential shots, HTML scenes, overlay
tracks, captions and audio. Shot navigation, grouped timeline lanes, property forms,
reference comparison, audio audition and waveform previews share that model. Scene
fields expose declared `data-slot` text and image values; changing a slot overrides
that shot without rewriting its scene file. Arbitrary HTML internals are not separate
editable objects. Voice generation remains an Agent operation.

The Code tab, below Subtitles, edits the project's `video.json`. Valid changes save
automatically after a short pause and participate in undo and redo. Invalid input stays
in the editor without replacing the saved draft. Concurrent source edits are rejected
until the user reloads the JSON. Download JSON exports the text currently in the editor
textarea (which may include unsaved edits). Local versions snapshot JSON and continue to
reference the original assets; they are not complete project archives. Timepoint comments
stay in the local project.

Export settings offer video rendering (`480p`, `720p`, `1080p`, `2K` / `1440`, and
`4K` / `2160`), SDR, frame rate, and bitrate (exporting the full timeline with project
audio), alongside native draft export (`剪映 / CapCut` / `Draft`) for Jianying Pro and
CapCut. The backend `POST /api/render` route (`export-settings.ts`) also accepts `audio`
and `from`/`to` frame-range parameters. HDR is shown as unavailable because the renderer
produces SDR. Export captures the JSON at the start; assets continue to resolve from the
project directory. Outputs and export receipts are kept under `.studio/`. The result can
be played and downloaded, including after reopening the editor.

The service validates ranges and paid resolutions as well as the browser controls.
Paid options (`2K` and `4K`) share the account entitlement gate (`plan.premiumExport` from
`GET /me`, falling back to any tier other than `free` on older servers) and the `PaidGate`
state machine (`skills/popost/src/cloud/paid-gate.ts`, `GET /api/export-options`,
`POST /api/open-pricing`). No credentials are sent to the browser, and lower resolutions
and ordinary local editing work without an account.

Cloud sync is optional and account-level (`shell/studio/cloud.ts`, device authorization
matching `popost auth login`). When an account is connected, Studio tracks the account's
`cloudSync.enabled` switch from `GET /me` (cached up to 30 s per service; missing field
defaults to enabled). When the switch is off, Studio enters mode `paused` (displayed as
"Cloud sync is off") and `POST /projects/sync` is rejected with `CLOUD_SYNC_OFF` (409). Launch with
`--cloud off` to disable cloud sync and `/me` calls entirely (for example, Workbench
always starts Studio with `--cloud off` and an isolated `POPOST_HOME`).
