# Live Docs

A rich Markdown editor for VS Code that you and GitHub Copilot work in together.

- **Edit Markdown as a document.** Headings, lists, tables, code blocks, links and task lists, with a toolbar and the usual Markdown shortcuts. The file on disk stays plain Markdown, so Copilot and every other tool can read and edit it as normal, and their edits appear in the editor as they happen.
- **Comment on a passage.** Select text, right-click and choose **Add Comment** (or press `Cmd+Alt+M` / `Ctrl+Alt+M`). **Ask Copilot** has Copilot answer in the thread; it can also edit the passage for you. **Comment** leaves a note without asking.
- **Track work.** Task lists are checkboxes, the toolbar shows how many are done, and Copilot's agent can tick tasks off and answer comments through tools.

## Using it

Open any `.md` file, then choose **Open in Live Docs** from the editor title bar or the Explorer context menu. **Open as Markdown Source** switches back. To make Live Docs the default for Markdown, add this to your settings:

```json
"workbench.editorAssociations": { "*.md": "liveDocs.editor" }
```

Undo, redo, save and unsaved-change handling are VS Code's own, because the editor works on the ordinary text document.

`Cmd+F` / `Ctrl+F` opens VS Code's find box for the editor. It finds text only; there is no replace. Closing it leaves the match selected.

### Copilot in comment threads

Asking Copilot in a thread needs the GitHub Copilot extension, signed in. The first time, VS Code asks whether Live Docs may use Copilot's language models. Copilot sees the document, the passage and the thread, and has one tool: replace a piece of the document's text. Its edits are ordinary edits, so undo reverts them, and each reply lists the edits it made.

To choose the model, select the model name in a comment box, or run **Live Docs: Choose Copilot Model**. The choice is saved in the `liveDocs.copilot.model` setting as `vendor/id`, for example `copilot/gpt-5-mini`; when it is empty, the first model Copilot offers is used.

Live Docs cannot set a reasoning ("thinking") effort for its requests: VS Code's Language Model API has no option for it. VS Code applies the effort level configured for the model itself, which you set in Chat's model picker or under **Chat: Manage Language Models**.

### Continuing in Copilot Chat

A thread answers small questions and makes small edits. For anything bigger, hand it to Copilot Chat: the chat button at the top of a thread starts a chat from the whole thread, and the one that appears when you point at a comment starts a chat from that comment alone.

A new chat opens with the document attached and a message already typed in: the passage, the comments, and a request to post the outcome back to the thread. It is not sent, so you can add to it and pick the chat mode and model first. Use agent mode if you want Copilot to edit files or reply in the thread.

### Copilot's agent

These tools are available to Copilot in agent mode:

| Tool | What it does |
| --- | --- |
| `liveDocs_listTasks` | Lists a document's task list items and how many are done |
| `liveDocs_setTasks` | Ticks or unticks tasks, by line number or text |
| `liveDocs_listThreads` | Lists the comment threads on a document |
| `liveDocs_replyToThread` | Replies to a thread, optionally resolving it |
| `liveDocs_resolveThread` | Resolves or reopens a thread |

Run **Live Docs: Add Copilot Instructions to Workspace** to add an instructions file that tells Copilot to keep task lists up to date and to check for comments.

### Where comments appear

Comments sit in the margin to the right of the document when the editor is wide enough to show them without narrowing it (about 1120px). In a narrower editor they float over the document's right edge instead: each thread is a marker beside its passage, and the open thread appears under the passage. Either way the document's text keeps its width and position when comments come and go.

## How documents are stored

The document is the Markdown file and nothing else. Live Docs writes back only the blocks you change: everything you did not touch keeps its exact bytes, and ticking a task changes one character. A block you edit is rewritten in standard formatting (`-` bullets, two-space indents, `#` headings).

Markdown the rich editor cannot represent without losing something is shown as an editable source block and saved verbatim: front matter, HTML, paragraphs containing inline HTML, and link reference definitions.

A thread is attached to its passage by the quoted text and a little of the text around it. It follows the passage through edits; if the passage is deleted the thread is kept, shown without a highlight.

### Where comments are stored

Comment threads are kept out of the document. The `liveDocs.comments.storage` setting says where:

| Value | Where | Shared? |
| --- | --- | --- |
| `local` (default) | VS Code's own storage for the workspace | No. Nothing is added to the workspace, and the comments stay on this machine. |
| `workspace` | `.livedocs/threads/<path to document>.json` in the workspace folder | Yes, if you commit the folder. |

To share comments with a team, set `"liveDocs.comments.storage": "workspace"` in the workspace's `.vscode/settings.json`. For a document outside the workspace, that setting stores its comments beside it as `.<name>.threads.json`.

Each place keeps its own comments. Changing the setting does not move them, and switching back shows the earlier ones again.

## Developing

Requires Node 22.18 or later and pnpm.

```sh
pnpm install
pnpm build        # bundle the extension and the editor into dist/
pnpm typecheck
pnpm test         # unit tests
pnpm test:e2e     # tests inside a real VS Code instance (downloads VS Code on first run)
pnpm test:ui      # drives a real VS Code window: context menu, shortcuts, images, dialogs, save
pnpm harness      # the editor in a browser with a stand-in extension host, at http://127.0.0.1:4173/
pnpm package      # production build and copilot-live-docs-<version>.vsix
```

To run the window checks against a packaged extension instead of the working tree, set `LIVE_DOCS_VSIX`:

```sh
LIVE_DOCS_VSIX=copilot-live-docs-0.1.0.vsix node scripts/run-ui.mjs
```

Press `F5` in VS Code to launch an Extension Development Host with the extension loaded.

| Path | Contents |
| --- | --- |
| `src/markdown` | Markdown ⇄ editor conversion that preserves untouched source |
| `src/shared` | Code used by both sides: message protocol, anchors, tasks, merging |
| `src/extension` | Extension host: custom editor, thread storage, Copilot replies, tools |
| `src/webview` | The editor UI |
| `src/test` | Tests that run inside VS Code |

The editor and the document are kept in step by a small protocol. The editor sends its full Markdown together with the document version it was derived from. If the document has moved on, the extension merges the two (three-way, by line; where both changed the same lines the document wins) and replies with the result.
