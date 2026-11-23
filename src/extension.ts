import * as path from "path";
import * as vscode from "vscode";
import { attachmentFor, ComposePanel, Prefill } from "./compose";
import { downloadImage } from "./lib/download";
import { captionFromMarkdown, parseMarkdownShare } from "./lib/markdown";
import { registerAssistantServer } from "./mcp";
import { Session } from "./session";
import { BulkPublishTree, TreeNode } from "./sidebar";

/**
 * Build a compose prefill from a Markdown document. An image on the web is
 * downloaded into `downloads` (the extension's own storage) and attached from there.
 */
export async function markdownPrefill(text: string, docUri: vscode.Uri | undefined, downloads?: vscode.Uri): Promise<Prefill> {
	const md = parseMarkdownShare(text);
	// Every share starts from nothing attached, so an earlier share's file never rides along.
	const prefill: Prefill = { caption: captionFromMarkdown(md), attachment: null };
	if (md.image) {
		if (/^[a-z]+:\/\//i.test(md.image)) {
			const got = downloads ? await downloadImage(md.image) : "The first image is on the web, so it wasn't attached.";
			if (typeof got === "string") prefill.note = got;
			else {
				const dir = vscode.Uri.joinPath(downloads!, Date.now().toString(36));
				const file = vscode.Uri.joinPath(dir, got.filename);
				await vscode.workspace.fs.createDirectory(dir);
				await vscode.workspace.fs.writeFile(file, got.bytes);
				prefill.attachment = { path: file.fsPath, name: got.filename, mimeType: got.mimeType };
			}
		} else if (docUri) {
			const file = md.image.startsWith("/")
				? vscode.Uri.joinPath(vscode.workspace.getWorkspaceFolder(docUri)?.uri ?? docUri, md.image)
				: vscode.Uri.file(path.resolve(path.dirname(docUri.fsPath), decodeURI(md.image)));
			const a = attachmentFor(file);
			if (typeof a === "string") prefill.note = a;
			else prefill.attachment = a;
		}
	}
	return prefill;
}

export async function activate(ctx: vscode.ExtensionContext) {
	const session = new Session(ctx.secrets);
	const tree = new BulkPublishTree(session);
	const view = vscode.window.createTreeView("bulkpublish.sidebar", { treeDataProvider: tree });
	await vscode.commands.executeCommand("setContext", "bulkpublish.signedIn", !!(await session.key()));
	session.onDidChange(() => void tree.refresh());
	const compose = (prefill?: Prefill) => ComposePanel.show(ctx, session, () => void tree.refresh(), prefill);

	const cmd = (id: string, fn: (...a: never[]) => unknown) => ctx.subscriptions.push(vscode.commands.registerCommand(id, fn));

	// An argument is accepted so the command can be driven programmatically (tests, keybindings).
	cmd("bulkpublish.setApiKey", async (given?: string) => {
		const key = typeof given === "string" ? given : await vscode.window.showInputBox({
			title: "BulkPublish API key",
			prompt: "Create a key in BulkPublish on the API page (app.bulkpublish.com/developer).",
			placeHolder: "bp_…",
			password: true,
			ignoreFocusOut: true,
		});
		if (!key) return false;
		const err = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Checking your API key…" }, () => session.setKey(key));
		if (err) { void vscode.window.showErrorMessage(err); return false; }
		void vscode.window.showInformationMessage("Signed in to BulkPublish.");
		return true;
	});
	cmd("bulkpublish.signOut", async () => {
		await session.signOut();
		void vscode.window.showInformationMessage("Signed out of BulkPublish. Your API key was removed from this editor.");
	});
	cmd("bulkpublish.refresh", () => tree.refresh());
	cmd("bulkpublish.compose", () => compose());
	cmd("bulkpublish.retryPost", async (node?: TreeNode) => {
		if (!node || node.kind !== "post") return;
		const client = await session.client();
		if (!client) return;
		try {
			await client.retry(node.post.id);
			void vscode.window.showInformationMessage("Trying again. Failed destinations will be published again.");
		} catch (e) {
			void vscode.window.showErrorMessage((e as Error).message);
		}
		await tree.refresh();
	});
	cmd("bulkpublish.shareSelection", () => {
		const ed = vscode.window.activeTextEditor;
		const text = ed ? ed.selections.map((s) => ed.document.getText(s)).join("\n").trim() : "";
		if (!text) { void vscode.window.showWarningMessage("Select some text to share first."); return; }
		compose({ caption: text, attachment: null });
	});
	cmd("bulkpublish.shareFile", async (uri?: vscode.Uri) => {
		const target = uri ?? vscode.window.activeTextEditor?.document.uri;
		if (!target) return;
		const doc = await vscode.workspace.openTextDocument(target);
		if (doc.languageId === "markdown" || /\.(md|mdx|markdown)$/i.test(target.fsPath)) {
			const prefill = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Window, title: "Preparing post…" },
				() => markdownPrefill(doc.getText(), target, vscode.Uri.joinPath(ctx.globalStorageUri, "downloads")),
			);
			compose(prefill);
		} else {
			compose({ caption: doc.getText().trim(), attachment: null });
		}
	});

	const assistant = registerAssistantServer(session);
	ctx.subscriptions.push(view, assistant.disposable);
	return {
		session, tree, markdownPrefill,
		composePanel: () => ComposePanel.active,
		assistantDefinitions: async () => (await assistant.provider.provideMcpServerDefinitions(new vscode.CancellationTokenSource().token)) ?? [],
	};
}

export function deactivate() {}
