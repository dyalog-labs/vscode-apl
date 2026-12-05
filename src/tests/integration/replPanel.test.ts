import assert = require('assert');
import * as os from 'os';
import * as Path from 'path';
import * as vscode from 'vscode';
import { ReplManager } from '../../repl/replManager';
import { ReplViewProvider } from '../../repl/replPanel';

suite('ReplViewProvider — connecting with a file', () => {
	const file = Path.join(os.tmpdir(), 'app.dcfg');
	const realFindFiles = vscode.workspace.findFiles;
	const realShowQuickPick = vscode.window.showQuickPick;
	let manager: ReplManager;
	let replId: string;
	let connected: Array<string | undefined>;
	let send: (message: { command: string }) => void;
	let finishSearch: () => void;

	setup(() => {
		(ReplManager as any)._instance = undefined;
		manager = ReplManager.getInstance();

		// The search of the folder stays pending until the test ends it; the
		// pick list then answers with the one file found.
		(vscode.workspace as any).findFiles = () =>
			new Promise(resolve => { finishSearch = () => resolve([vscode.Uri.file(file)]); });
		(vscode.window as any).showQuickPick = async (items: unknown[]) => items[0];

		const provider = new ReplViewProvider(vscode.Uri.file('/ext'), manager, {} as vscode.ExtensionContext);
		provider.resolveWebviewView({
			webview: {
				cspSource: '',
				asWebviewUri: (uri: vscode.Uri) => uri,
				postMessage: () => { /* nothing to show */ },
				onDidReceiveMessage: (handler: typeof send) => { send = handler; },
			},
			onDidChangeVisibility: () => { /* always visible */ },
		} as any, {} as any, {} as any);

		// No interpreter starts: only the file the tab is connected with is recorded.
		replId = manager.createTab();
		connected = [];
		manager.getTab(replId)!.handleConnect = async (f?: string) => { connected.push(f); };
	});

	teardown(() => {
		manager.dispose();
		(vscode.workspace as any).findFiles = realFindFiles;
		(vscode.window as any).showQuickPick = realShowQuickPick;
	});

	/** End the search and let the pick and what follows it run. */
	async function pick(): Promise<void> {
		finishSearch();
		await new Promise(resolve => setImmediate(resolve));
	}

	test('the file picked connects the tab the button was pressed on', async () => {
		send({ command: 'connectWith' });
		await pick();

		assert.deepStrictEqual(connected, [file]);
	});

	test('a file picked after the tab was closed connects nothing', async () => {
		send({ command: 'connectWith' });
		manager.closeTab(replId);
		await pick();

		assert.deepStrictEqual(connected, []);
	});
});
