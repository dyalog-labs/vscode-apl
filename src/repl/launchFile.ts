import * as vscode from 'vscode';

type Item = vscode.QuickPickItem & { file?: string };

/**
 * Ask which configuration file (.dcfg) or workspace (.dws) to start an
 * interpreter with: one from the open folder, or any other through Browse.
 */
export async function pickLaunchFile(): Promise<string | undefined> {
	const found = await vscode.workspace.findFiles('**/*.{dcfg,dws}');
	const items: Item[] = found
		.map(uri => ({ label: vscode.workspace.asRelativePath(uri), file: uri.fsPath }))
		.sort((a, b) => a.label.localeCompare(b.label));
	const browse: Item = { label: 'Browse…' };

	const picked = items.length
		? await vscode.window.showQuickPick([...items, browse], {
			placeHolder: 'Configuration file or workspace to start the interpreter with',
		})
		: browse;
	if (picked !== browse) {
		return picked?.file;
	}

	const chosen = await vscode.window.showOpenDialog({
		openLabel: 'Connect',
		// eslint-disable-next-line @typescript-eslint/naming-convention
		filters: { 'Dyalog configuration or workspace': ['dcfg', 'dws'] },
	});
	return chosen?.[0].fsPath;
}
