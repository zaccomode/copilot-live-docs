import * as vscode from 'vscode'

/** Starts a chat with `prompt` as its first message and `document` attached. */
export type ChatOpener = (prompt: string, document: vscode.Uri) => Promise<void>

/**
 * Opens a new Copilot Chat with the prompt typed in but not sent, so the
 * user can read it, add to it and choose the mode and model before sending.
 */
export const openCopilotChat: ChatOpener = async (prompt, document) => {
  await vscode.commands.executeCommand('workbench.action.chat.newChat')
  await vscode.commands.executeCommand('workbench.action.chat.open', {
    query: prompt,
    isPartialQuery: true,
    attachFiles: [document],
  })
}
