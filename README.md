# Browser Chat

Browser Chat is a desktop workspace for local and network AI models. Use Chat for quick questions, files, and conversations you can reopen. Use Work to prepare a local source and save an answer with citations.

**Interim source preview.** See the [preview notes](docs/RELEASE-NOTES.md) for the Windows test scope, profile guidance, and open issues.

## Start a chat

1. Install Node.js 24 LTS and start a compatible model server, such as LM Studio, Ollama, or oMLX. Load a model on that server.
2. Clone this branch or download its source. In the project directory, run:

   ```sh
   npm ci
   npm start
   ```

3. Open **Connections → + add**, choose a preset or enter the server URL, and connect. Enter a key only if the server requires one.
4. Send a message. You can reopen the conversation from **History**.

This is a source distribution. Model weights and desktop installers are separate.

## Review a file or folder

- **Chat** · Attach a document and ask a question. When the full extracted text fits, Chat sends it in full. If it sends excerpts, it identifies omitted ranges. **Conversation context** shows the working estimate and the model limits Browser Chat knows about.
- **Work** · Create a Work assignment with a Markdown or text file or folder. Prepare it locally before connecting a model. When you choose **Ask**, Work sends the selected source lines to your chosen model and saves the cited answer. You can reopen it or continue from a checkpoint.

For longer runs, adjust context, output, or wait time in **Settings** or **Conversation context**. Model and server limits still apply.

[Walkthrough](docs/WALKTHROUGH.md) · [Release notes and upgrade guidance](docs/RELEASE-NOTES.md)

## Where your data goes

Chat and Work records are stored on your computer. The history database is unencrypted. The model server you select receives the working conversation and any attachment or source content included in its requests. Optional web tools and connectors can contact their configured services. Credentials use operating-system encryption when available and stay in memory for the session otherwise.

## Development

Run `npm run verify` for the source checks, or `node scripts/easy-setup-smoke.cjs` for connector setup.

[MIT license](LICENSE) · [Reuse notes](docs/REUSE-AND-LICENSES.md) · [Dependency notices](THIRD_PARTY_NOTICES.txt)
