# Default report delivery

A report has one landing page: visual explanation above, complete Markdown below.
When the `report-generator` skill is installed alongside this skill, the visual layer
is its deterministic output (`report.json` → `validate.py` → `render.py`), not
hand-authored HTML; the helper below checks for that renderer's page skeleton and
rejects other HTML unless you pass `--allow-handwritten=<reason>` (only when the
renderer is absent or cannot run — state the reason in the delivery comment).
Keep evidence, reasoning, sources, limitations and conclusions in Markdown, readable
through the API and copy/export without JavaScript. The visual layer is not a second
copy of the long report: use 3–5 labeled charts, steps or comparison cards, with a
one-sentence conclusion, responsive single-column phone layout and readable text.
Add keyboard-operable interaction only when it explains a choice (scenario switch,
filter, step reveal). Label real data, examples and unverified assumptions clearly.
Bundle styles/scripts/resources inline or as data URIs; put external source links in
Markdown. The one exception is a clickable `<a href>` to an allowlisted HTTPS host
(currently `https://growth.nb-internal.com/...` and `https://static.particlenews.com/...`), written with
`target="_blank" rel="noopener noreferrer"`; Paperclip opens it in a new tab with the
reader's own login. In-app links (`/PEN/issues|projects|skills/<id>[/…][#fragment]`, relative, no query, no `..`) are also allowed, need no target/rel, and the host opens them in a new tab (PEN-2413). (HTML attachments previewed in Paperclip get the same allowlist). Other hosts, `http:`, IP addresses, credentials, ports, `src`,
CSS `url()`, `srcset`, `poster` and `@import` stay rejected. The existing sandbox/CSP
and the UI's link allowlist remain authoritative, not the helper's lint.

## API runtimes: bundled entry point

Use Node 22+ and resolve the script relative to this installed skill, not the current
workspace. No repository checkout, dependency install or external libraries required.
Create a JSON manifest (file paths resolve relative to that manifest):

```json
[
  {
    "issueId": "TASK_UUID_OR_IDENTIFIER",
    "key": "report",
    "title": "Decision report",
    "expectedRevisionId": null,
    "markdownPath": "report.md",
    "htmlPath": "report-visual.html"
  }
]
```

```bash
node scripts/deliver-report.mjs /path/to/manifest.json
node scripts/deliver-report.mjs /path/to/manifest.json --apply
```

Fallback only, when the renderer is absent or cannot run (the reason is required and
must be repeated in the delivery comment):

```bash
node scripts/deliver-report.mjs /path/to/manifest.json --apply --allow-handwritten="python3 missing in sandbox"
```

The first command is validation only. `--apply` executes already-authorized report
writes using `PAPERCLIP_API_URL`, `PAPERCLIP_API_KEY`, and `PAPERCLIP_RUN_ID`; it is
not deployment or approval. New reports require explicit `expectedRevisionId: null`.
Existing reports require the exact current `latestRevisionId` from a document GET.
Supply updated Markdown and newly authored HTML together; for visual-only migration,
omit `markdownPath` to preserve the complete existing text. Title is optional on updates.

The helper reads the document, saves Markdown with CAS, uploads/reuses a same-task
HTML attachment, binds the saved revision and SHA-256 using the observed presentation
version, then reads back the document and verified bytes. Only `verified: true` means
completion. This proves association and bytes, not visual quality: inspect desktop and
phone layout, meaningful interaction, same-page full text and the artifact entry point.
Link the document (`/<company-prefix>/issues/<identifier>#document-<key>`) on completion.
The document is already an artifact; do not create a duplicate visual work product.

## Updates and partial failure

- Ordinary draft saves remain valid. A saved body with a missing/old visual is incomplete
  report delivery; preserve and link the readable body while fixing the visual.
- No automatic mutation retry. On 409, 403, ambiguous response or failed verification,
  stop, read current state and reconcile. Do not silently overwrite or claim success.
- If body save succeeded, re-read its exact revision and update the manifest explicitly
  before retrying. Matching text alone never substitutes for revision identity.
- The helper reuses same-task attachments by hash and existing matching bindings. A
  lost upload response may be recovered by inspecting the attachment list first.
- New body revisions need new bindings. Existing unbound presentation version tokens
  remain CAS tokens; use them, not null. Never guess associations from body links.
- Locked documents are not redirected/unlocked by this helper. Reviewed revisions
  reject visual replacement through the server. Follow the authorized revision/review
  process; presentation changes never change business approval or launch status.
- Raw data, source code and evidence bundles use the ordinary upload helper; explain
  their original-format exception. Reports accompanying them still use both layers.
  Honor explicit user destination/format choices and record any resulting limitation.

## Native runtimes

Use the available document and attachment tools plus the revision-bound presentation
API with the same sequence and completion checks. Do not assume this script has API
credentials in native runs. If the runtime cannot bind or verify presentations, preserve
the full document and report that delivery is incomplete; do not silently downgrade.
No global interception of Markdown saves or new permission is implied by this contract.
