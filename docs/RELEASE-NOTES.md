# Browser Chat 0.2.2 interim preview

This source preview was tested on Windows. Use a separate profile to try it alongside the current release.

## What’s new

- Open tabs and split panes. Each pane keeps its own draft and model route. Regenerating a reply preserves your next draft.
- Send large images without the previous synchronous encoding step. Stop an interrupted tool run and continue the conversation.
- Review documents with clearer context, output, and wait settings. Chat shows when it sends excerpts.
- Prepare Markdown and text files or folders locally in Work. Save cited answers and resume from checkpoints.
- Compare model roles and preserve recognized decisions across context compaction. Export a matching rollback profile under **Settings → Recovery** when a backup is available.

## Try the preview

Follow the [setup guide](../README.md) or the [walkthrough](WALKTHROUGH.md). If you plan to reuse a profile, quit Browser Chat and make a backup first. Keep the prior release and its matching profile together for rollback.

## Known issues

- Moving a profile can make its encrypted connector credentials unreadable. Legacy import or a partial connector edit can then overwrite stored credential fields. Keep the original backup and restore key access before editing those credentials.
- The bundled npm runner still has `tar` advisories. Use trusted connector packages. The preview audit reported zero critical and two high entries.

## Checks run

The local Windows checks covered build, source verification, drafts, large-image byte integrity, document review, Work, and rollback. The remaining source review is deferred. The preview ships as source.
