# Browser Chat source update

This preview updates the public source checkout. It retains the current application version, 0.2.2. The source includes the following changes since the previous public snapshot.

## Changes

- **Chat workspace.** Open independent tabs or split panes, branch from a turn, and keep each pane’s draft and route. Regenerate preserves an unrelated unsent draft. Closing before Send is accepted preserves the draft and its files. A file read in progress finishes on its original pane when you open another tab.
- **Responsive image attachments.** The app prepares image data asynchronously. The Windows regression uses a 25 MiB PNG and compares the original bytes with the provider request.
- **Stop, retry, and model discovery.** A stopped tool keeps its activity record. Later requests send complete tool exchanges. A failed catalog refresh keeps the last successful model list. If LM Studio’s model list is available but its loaded-context metadata is temporarily unavailable, surviving models retain their last known loaded context. Send recovers the accepted turn if its acknowledgement is lost.
- **Document review and model settings.** Full extracted text is sent when it fits the working context. Smaller contexts receive labeled excerpts. Manual context, output, and wait settings carry through to the request subject to the server’s limits. Interrupted visible answers remain available with their status.
- **Local Work.** Prepare a text or Markdown file or folder without a model connection. Select a model to ask questions, save citations and Markdown versions, and continue from a saved checkpoint.
- **Roles and context.** Optional model roles support primary, review, comparison, and compaction workflows. The tested compaction preserves complete tool exchanges and recognized decisions, including decisions recorded in assistant replies, through three cycles. The complete transcript remains available.
- **Recovery and dependencies.** Connector edits recover the credentials that match the saved endpoint after an interruption. Failed recap saves preserve the previous recap. Rollback exports keep their incomplete marker through manifest verification and identify the branch that owns each Chat artifact. Recovery can export surviving files and a verified prior copy when the active database is missing. Electron and the bundled npm runner include updates for the audited HTTP and subprocess dependencies.

## Upgrade and recovery

Quit Browser Chat before copying its profile directory. Keep the copy and the prior source checkout together. Open the new version and check your conversations and settings before adding new work. For a rollback, close the new app, keep its profile as a separate copy, then reopen the backed-up profile with the matching older checkout. The older app should use its matching pre-upgrade profile. When the app has a matching pre-upgrade backup, **Settings → Recovery** offers a profile export. A profile moved to a different location or computer may require reconnecting a model account.

## Current limits

Work file and folder intake covers Markdown and text. Full document inclusion depends on the loaded model context and requested output. The compaction checks cover recognized decisions and retained exchanges. Broader decision recognition, selective source retrieval, and provider-native continuation remain under development. Optional thinking controls, expanded Run details, and a built-in browser are planned.

This update is source-only. Installer signing, clean-machine installation, and current macOS expansion checks are separate release work. The automated Electron checks use synthetic profiles and a loopback model endpoint.

## Reproduce the checks

```sh
npm ci
npm run verify
node scripts/easy-setup-smoke.cjs
npm run build
node scripts/pane-draft-durability-desktop.cjs
node scripts/large-image-desktop.cjs
node scripts/document-analysis-desktop.cjs
node scripts/work-folder-desktop.cjs
node scripts/p21-early-stop-desktop.cjs
node scripts/p21-panes-desktop.cjs
```
