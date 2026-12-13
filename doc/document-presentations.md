# Revision-bound report diagrams

Markdown remains the complete, authoritative report. A self-contained HTML attachment
on the **same task** supplies the visual layer. Save the Markdown, upload the HTML,
then PUT `/api/issues/:id/documents/:key/presentation` with:

```json
{"documentRevisionId":"exact-current-uuid","attachmentId":"attachment-uuid","attachmentSha256":"64-lowercase-hex","baseVersion":null}
```

Use the version returned by a document GET for replacement. To unbind, send null
attachmentId/hash and the current version. Unbinding preserves a version token;
old writers cannot overwrite it. Wrong revisions/hashes/versions return 409;
foreign-task attachments return 404. Only text/html up to 2 MiB is supported.
The existing read, mutation and run-context permission gates apply. No external URL
or cross-task attachment can be bound. Source trust remains on the canonical document.

The document service owns association lifetime. New body revisions and restore operations
never copy visual bindings: they show the complete report with “diagram awaiting update”.
Historical revisions retain their diagrams. Locked documents reject presentation changes.
Once a revision has been submitted as a review target, its diagram is frozen, including
when that review was rejected/expired. Save a new body revision before revising evidence.
Review creation captures the diagram hash under the document lock. Referenced attachments
cannot be deleted; deleting the document removes its presentation references. Attachment
metadata deletion commits before object deletion, so a rejected deletion cannot destroy
referenced bytes. Restoring a body creates a new revision with a recorded source revision.

UI uses the existing opaque-origin iframe, restrictive CSP and native Markdown below.
A trusted opaque outer frame also blocks navigation of the untrusted inner frame;
CSP inside an artifact alone cannot prevent its own location navigation. Both frames
remain sandboxed without same-origin privileges.
Outbound links (PEN-1601): neither frame gets popup or navigation rights. A trusted
script in the artifact frame forwards clicks on absolute `https:` `<a href>` links to
the host page by `postMessage`. The host accepts only messages from its own artifact
frame, re-validates the URL (`https:`, exact host in `HTML_PREVIEW_LINK_HOSTS`, default
`growth.nb-internal.com` and `static.particlenews.com`; no credentials, no explicit port), requires user activation
while focus is in that preview's iframe (typing elsewhere on the host also grants
activation; browsers without `navigator.userActivation` fail closed), allows one open per
second, and calls `window.open(url, "_blank", "noopener,noreferrer")`.
The new tab is a normal top-level page with the browser's own login and no opener or
referrer. Artifact scripts can post the same message after any click in the visual, so
they can open allowlisted URLs, never other hosts. `HtmlArtifactPreview` also renders
task/file HTML attachments, which do not pass `validateVisual`; they get the same
host-allowlisted links. Remote subresources stay blocked.
Height is bounded, with a user-operated expansion; there is no resize message bridge.
Verified content requests hash actual bytes server-side, including on HTTP installations.
Failed/missing/mismatched visual files leave full Markdown accessible. Copy report still
copies Markdown. Current bound visual attachments/work products are omitted from the
aggregate card list; original attachments remain available on the task and by download.

## Default report producer and explicit sample migration

Report artifacts now default to both layers. The self-contained runtime entry point is
`skills/paperclip/scripts/deliver-report.mjs`; the old repository script forwards to it.
See [the packaged producer contract](../skills/paperclip/references/report-delivery.md)
for creation, update, partial failure, original-format exceptions and visual acceptance.
Dry run is default. `--apply` performs authorized report writes, not a production release.
Creation uses explicit null expectedRevisionId plus complete Markdown and a title.
Existing-document migrations still use the exact observed revision as below.
Success requires document read-back and retrieval/hash verification of the visual bytes.
Missing/stale/wrong bindings cannot return verified success. This is a report producer
gate, not a global Markdown-save gate; existing locks/CAS/review freezing remain server-owned.

```json
[
  {"issueId":"PEN-134","key":"report","expectedRevisionId":"REPLACE_AFTER_READING_CURRENT_DOCUMENT","htmlPath":"acquisition-visual.html"},
  {"issueId":"PEN-46","key":"plan","expectedRevisionId":"REPLACE_AFTER_READING_CURRENT_DOCUMENT","htmlPath":"push-visual.html"}
]
```

The parent task supplies current sample bodies and re-authored **visual-only** HTML.
Do not extract or truncate old HTML, guess a binding from its first link, or rewrite
business approval states. Use 3–5 labeled visual units, keyboard controls, data provenance
labels, and bundled dependencies. Keep sources and all detailed prose in Markdown.
A locked/reviewed Push revision requires an explicitly authorized new document revision;
this helper does not unlock it or change business approval.

## Release and rollback

Apply generated migration 0377 using normal release migration procedures. No backfill
runs. Deploy API and UI together. First run the manifest without --apply; then migrate
only after parent-owned release conditions are met. Verify both actual document deep links
and aggregate entry points, mobile layout, interaction, history, download and full copy.
These live checks are separate from local test evidence.

Before rollback, stop presentation writes. Older code can ignore the additive table;
retain it, attachments and historical evidence. Do not drop data or undo review records.
If reverting presentation content, use the versioned API on an editable revision. Pending
or completed review evidence requires a new document revision, not an in-place rollback.

## Runtime skill distribution and activation

The helper and authoring guide live inside `skills/paperclip`, with no imports or
required links outside that directory. `scripts/release.sh` copies the complete
`skills` tree into the server and Claude/Codex adapter packages; these packages
include that directory in their release assets. ACPX runtime preparation uses
`materializePaperclipSkillCopy` in `packages/adapter-utils/src/server-utils.ts`:
it fingerprints every regular file, copies the directory and invalidates an old
materialization when content changes. The report script therefore travels with
the selected skill, rather than relying on a checkout-only helper.

Release owners must publish/deploy the approved package through the existing gates,
then verify the source of the selected operational skill. A company-installed or
version-pinned copy must be refreshed through its normal skill-version workflow;
changing repository files alone does not update that snapshot. Do not edit immutable
run snapshots in place. Start a fresh run and inspect its selected skill root for
`references/report-delivery.md`, `scripts/deliver-report.mjs`, and the default report
instruction in SKILL.md. Compare hashes against the approved candidate and deliver
a fresh report. Existing/resumed runs may retain the prior selected version.

Local materialization or copied-skill tests prove package closure, not activation in
all agents. Native runs without a presentation mutation tool/API path must report
incomplete delivery until that path is available; the new skill cannot grant access.
