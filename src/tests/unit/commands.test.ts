import assert = require('assert');
import * as vscode from 'vscode';
import { registerCommands } from '../../commands';
import { AplConfigurationProvider } from '../../debug/debugConfigProvider';
import { AplDocuments } from '../../editor/aplDocuments';

/** The editor commands on an apl: document, the interpreter's object rather than a file. */
suite('Commands — apl: documents', () => {
	const doc = AplDocuments.uri('Session 1', 'foo');
	const handlers = new Map<string, (...args: any[]) => any>();
	const executed: string[] = [];
	const started: unknown[] = [];
	const api = { commands: { ...vscode.commands }, startDebugging: vscode.debug.startDebugging };

	suiteSetup(() => {
		(vscode.commands as any).registerCommand = (id: string, fn: (...args: any[]) => any) => {
			handlers.set(id, fn);
			return { dispose: () => {} };
		};
		(vscode.commands as any).executeCommand = async (id: string) => { executed.push(id); };
		(vscode.debug as any).startDebugging = async (_folder: unknown, config: unknown) => { started.push(config); return true; };
		registerCommands({ subscriptions: [], globalStorageUri: vscode.Uri.file('/tmp') } as any, {} as any);
	});

	suiteTeardown(() => {
		Object.assign(vscode.commands, api.commands);
		(vscode.debug as any).startDebugging = api.startDebugging;
		(vscode.debug as any).activeDebugSession = undefined;
		(vscode.window as any).activeTextEditor = undefined;
	});

	setup(() => {
		executed.length = 0;
		started.length = 0;
	});

	test('Escape in the tracer of an apl: document cuts back instead of closing it', async () => {
		const requests: string[] = [];
		(vscode.debug as any).activeDebugSession = {
			customRequest: async (command: string) => {
				requests.push(command);
				return command === 'stackTrace' ? { stackFrames: [{ source: { path: doc.toString() }, line: 2 }] } : undefined;
			},
		};
		(vscode.window as any).activeTextEditor = { document: { uri: doc } };

		await handlers.get('apl.escapeAction')!();

		assert.deepStrictEqual(requests, ['stackTrace', 'cutback']);
		assert.deepStrictEqual(executed, [], 'the editor stays open');
	});

	test('Run File and Debug File start nothing for an apl: document: it is no file to load', async () => {
		await handlers.get('extension.apl-debug.runEditorContents')!(doc);
		await handlers.get('extension.apl-debug.debugEditorContents')!(doc);

		assert.deepStrictEqual(started, []);
	});

	test('F5 with no program takes the active APL file, but never an apl: document', async () => {
		const resolve = (uri: vscode.Uri) => {
			(vscode.window as any).activeTextEditor = { document: { uri, languageId: 'apl' } };
			// A replId, so the provider asks for no connected session.
			return new AplConfigurationProvider().resolveDebugConfiguration(undefined, { type: 'apl', request: 'launch', name: 'Launch', replId: 'r1' });
		};

		const file = vscode.Uri.file('/ws/foo.aplf');
		assert.strictEqual((await resolve(file))?.program, file.fsPath);
		assert.strictEqual(await resolve(doc), undefined, 'nothing to debug: the session does not start');
	});

	test('Run File and Debug File are not offered on apl: documents', () => {
		const menus = require('../../../package.json').contributes.menus;
		const entries = [...menus['editor/title/run'], ...menus.commandPalette].filter((m: any) => /EditorContents$/.test(m.command));
		assert.strictEqual(entries.length, 4);
		for (const m of entries) { assert.match(m.when, /resourceScheme != apl/, m.command); }
	});
});
