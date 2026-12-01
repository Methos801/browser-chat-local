# Browser Chat walkthrough

## Start with a saved conversation

With your model connected, send “Make a packing checklist for 12 notebooks, 8 pencils and 4 folders. What is the total?” You should see 24 items. Rename the conversation **Supply handoff**, open **New tab**, then reopen it from History. Each tab keeps its own composer and attachments.

## Prepare a folder in Work

Create a folder containing two plain-text files:

- `agenda.md` with “The team meets Tuesday at 10 a.m.”
- `actions.txt` with “Jordan will bring 12 notebooks.”

1. Open **Work** and select the folder. Leave **Allow local preparation** and **Prepare when attached** selected, then create the assignment. This step can run before you connect a model.
2. Choose a model and ask “When is the meeting and who will bring the notebooks? Cite each source.”
3. Open the cited lines in the saved answer. Reopen the assignment to find the Markdown version. Use **Continue** when a saved checkpoint is available.

For a single file you can also attach it directly in Chat. If Chat shows partial coverage, read the range labels and adjust the working context only if you need more of the source. Use **Settings** or **Conversation context** to review the effective settings. A supported model server may expose both the model’s maximum and the context it actually loaded.

[Quick start](../README.md) · [Upgrade and release notes](RELEASE-NOTES.md)
