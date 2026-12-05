import assert = require('assert');
import * as vscode from 'vscode';
import { AplSession } from '../../session/aplSession';
import { EditWindowManager } from '../../editor/editWindowManager';
import { AplDocuments, aplDocuments } from '../../editor/aplDocuments';
import { MockRideServer } from '../helpers/mockRideServer';

/**
 * EditWindowManager against a mock RIDE server. The vscode stub's editors
 * are no-ops, so tab events are driven by calling the private handlers.
 */
suite('EditWindowManager — apl: documents for unlinked windows', () => {
	const uri = AplDocuments.uri('Session 1', 'foo');
	const text = ['r←foo x', 'r←x+1', 'r←r×2'];
	let server: MockRideServer;
	let session: AplSession;
	let manager: EditWindowManager;

	const has = (u: vscode.Uri) => { try { aplDocuments.stat(u); return true; } catch { return false; } };

	async function waitFor(cond: () => boolean, what: string): Promise<void> {
		const deadline = Date.now() + 2000;
		while (!cond()) {
			if (Date.now() > deadline) { assert.fail(`timed out waiting for ${what}`); }
			await new Promise(r => setTimeout(r, 20));
		}
	}

	/** Send an OpenWindow and wait until the manager has registered it. */
	async function openWindow(args: Partial<Record<string, unknown>> = {}): Promise<void> {
		const win = { token: 3, name: 'foo', text, filename: '', readOnly: 0, debugger: 0, entityType: 1, stop: [], ...args };
		server.send('OpenWindow', win);
		await waitFor(() => (manager as any)._windows.has(win.token), `window ${win.token}`);
	}

	function bp(u: vscode.Uri, line: number): vscode.SourceBreakpoint {
		return new vscode.SourceBreakpoint({
			uri: u, range: new vscode.Range(new vscode.Position(line, 0), new vscode.Position(line, 0)),
		});
	}

	const setBreakpoints = (bps: vscode.Breakpoint[]) => { (vscode.debug as any).breakpoints = bps; };
	const setOpenDocs = (docs: unknown[]) => { (vscode.workspace as any).textDocuments = docs; };
	/** Pretend a tab shows `u`. */
	const showTab = (u: vscode.Uri) => {
		(vscode.window.tabGroups as any).all = [{ tabs: [{ input: new vscode.TabInputText(u) }] }];
	};
	setup(async () => {
		server = new MockRideServer();
		await server.start();
		session = new AplSession('Session 1');
		const ready = new Promise<void>(r => session.once('ready', r));
		await session.connect('127.0.0.1', server.port);
		await ready;
		manager = new EditWindowManager(session);
	});

	teardown(() => {
		setBreakpoints([]);
		setOpenDocs([]);
		(vscode.debug as any).activeDebugSession = undefined;
		(vscode.window.tabGroups as any).all = [];
		manager.dispose();
		session.disconnect();
		server.stop();
	});

	test('an unlinked window becomes an apl: document holding the window text', async () => {
		await openWindow();
		assert.strictEqual(aplDocuments.text(uri), text.join('\n'));
	});

	test('a window whose file VS Code can open uses that file and makes no document', async () => {
		await openWindow({ name: 'linked', filename: __filename });
		assert.strictEqual((manager as any)._windows.get(3).uri.scheme, 'file');
		assert.ok(!has(AplDocuments.uri('Session 1', 'linked')));
	});

	test('a tracer window becomes a document too; closing its tab leaves the interpreter alone', async () => {
		await openWindow({ debugger: 1 });

		(manager as any)._handleTabClosed(uri);

		await new Promise(r => setTimeout(r, 100));
		assert.strictEqual(server.getReceived('CloseWindow').length, 0);
		assert.ok(has(uri), 'the document stays while the tracer window is open');
	});

	test('an edit window and a tracer window of one name share the document; it outlives the tracer', async () => {
		await openWindow();
		await openWindow({ token: 4, debugger: 1, text: ['r←foo x', 'r←x+1'] });
		assert.strictEqual((manager as any)._windows.get(4).uri.toString(), uri.toString());

		server.send('CloseWindow', { win: 4 });
		await new Promise(r => setTimeout(r, 100));
		assert.ok(has(uri), 'the edit window still shows it');

		server.send('CloseWindow', { win: 3 });
		await waitFor(() => !has(uri), 'the document to go with the last window');
	});

	test('a save sends the lines and the document\'s breakpoints; the reply completes it', async () => {
		await openWindow();
		setBreakpoints([bp(uri, 1), bp(uri, 2)]);
		server.onCommand('SaveChanges', args => server.send('ReplySaveChanges', { win: args.win, err: 0 }));

		await aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←x+2\nr←r×2\n'));

		const [sent] = server.getReceived('SaveChanges');
		assert.deepStrictEqual(sent, { win: 3, text: ['r←foo x', 'r←x+2', 'r←r×2'], stop: [1, 2], trace: [], monitor: [] });
		assert.strictEqual(aplDocuments.text(uri), 'r←foo x\nr←x+2\nr←r×2\n');
	});

	test('a rejected save fails and leaves the document unchanged', async () => {
		await openWindow();
		server.onCommand('SaveChanges', args => server.send('ReplySaveChanges', { win: args.win, err: 1 }));

		await assert.rejects(aplDocuments.writeFile(uri, Buffer.from('r←foo x x x')), /rejected the save/);
		assert.strictEqual(aplDocuments.text(uri), text.join('\n'));
	});

	test('disconnecting fails a save still waiting for its reply', async () => {
		await openWindow();
		server.onCommand('SaveChanges', () => { /* never replies */ });

		const save = aplDocuments.writeFile(uri, Buffer.from('r←foo x'));
		await waitFor(() => server.getReceived('SaveChanges').length === 1, 'the SaveChanges');
		session.disconnect();

		await assert.rejects(save, /Disconnected/);
	});

	test('saves to one window go out one at a time; each reply completes its own save', async () => {
		await openWindow();
		server.onCommand('SaveChanges', () => { /* the test replies */ });

		const first = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←1\n'));
		const second = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←2\n'));
		await waitFor(() => server.getReceived('SaveChanges').length >= 1, 'the first SaveChanges');
		await new Promise(r => setTimeout(r, 100));
		assert.strictEqual(server.getReceived('SaveChanges').length, 1, 'the second waits for the reply');

		server.send('ReplySaveChanges', { win: 3, err: 0 });
		await first;
		await waitFor(() => server.getReceived('SaveChanges').length === 2, 'the second SaveChanges');
		assert.deepStrictEqual(server.getReceived('SaveChanges')[1].text, ['r←foo x', 'r←2']);

		server.send('ReplySaveChanges', { win: 3, err: 1 });
		await assert.rejects(second, /rejected the save/);
		assert.strictEqual(aplDocuments.text(uri), 'r←foo x\nr←1\n');
	});

	test('closing the window fails the save in flight and the ones queued behind it', async () => {
		await openWindow();
		server.onCommand('SaveChanges', () => { /* never replies */ });

		const first = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←1\n'));
		const second = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←2\n'));
		await waitFor(() => server.getReceived('SaveChanges').length >= 1, 'the SaveChanges');
		server.send('CloseWindow', { win: 3 });

		await assert.rejects(first, /window was closed/);
		await assert.rejects(second, /window was closed/);
	});

	/** Open a window, keep the tab, and let the interpreter close the window: a document with no window. */
	async function closeWindowKeepTab(): Promise<void> {
		await openWindow();
		showTab(uri);
		server.send('CloseWindow', { win: 3 });
		await waitFor(() => (manager as any)._windows.size === 0, 'the window to go');
		assert.ok(has(uri), 'the tab keeps the document');
	}

	test('once its window is gone, a save asks for a window by name and goes out on the one that opens', async () => {
		await closeWindowKeepTab();
		setBreakpoints([bp(uri, 1)]);
		server.onCommand('Edit', () => server.send('OpenWindow', { token: 7, name: 'foo', text, filename: '', readOnly: 0, debugger: 0, entityType: 1, stop: [] }));
		server.onCommand('SaveChanges', args => server.send('ReplySaveChanges', { win: args.win, err: 0 }));

		await aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←x+9\n'));

		assert.deepStrictEqual(server.getReceived('Edit'), [{ win: 0, pos: 0, text: '#.foo' }]);
		assert.deepStrictEqual(server.getReceived('SaveChanges'), [{ win: 7, text: ['r←foo x', 'r←x+9'], stop: [1], trace: [], monitor: [] }]);
		assert.strictEqual(server.getReceived('Execute').length, 0, 'no ⎕FIX');
		assert.strictEqual(aplDocuments.text(uri), 'r←foo x\nr←x+9\n');
		assert.strictEqual((manager as any)._windows.get(7).uri.toString(), uri.toString());
	});

	test('saves waiting for a window all go out on it', async () => {
		await closeWindowKeepTab();
		server.onCommand('Edit', () => { /* the test opens the window */ });
		server.onCommand('SaveChanges', args => server.send('ReplySaveChanges', { win: args.win, err: 0 }));

		const first = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←1\n'));
		const second = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←2\n'));
		await waitFor(() => server.getReceived('Edit').length === 1, 'the Edit');
		server.send('OpenWindow', { token: 7, name: 'foo', text, filename: '', readOnly: 0, debugger: 0, entityType: 1, stop: [] });

		await Promise.all([first, second]);
		assert.deepStrictEqual(server.getReceived('SaveChanges').map(s => s.text), [['r←foo x', 'r←1'], ['r←foo x', 'r←2']]);
		assert.strictEqual(server.getReceived('Edit').length, 1, 'one window asked for');
	});

	test('a save with no window fails if the interpreter opens none in time', async () => {
		await closeWindowKeepTab();
		(manager as any).windowTimeoutMs = 100;
		server.onCommand('Edit', () => { /* nothing opens */ });

		await assert.rejects(aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←x+9\n')), /no window/i);
		assert.strictEqual(aplDocuments.text(uri), text.join('\n'));
	});

	test('after a save times out waiting for a window, the next save asks again', async () => {
		await closeWindowKeepTab();
		(manager as any).windowTimeoutMs = 60;
		server.onCommand('Edit', () => { /* nothing opens */ });

		await assert.rejects(aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←1\n')), /no window/i);
		await assert.rejects(aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←2\n')), /no window/i);

		assert.strictEqual(server.getReceived('Edit').length, 2, 'a fresh Edit for the retry');
	});

	test('disconnecting fails a save still waiting for its window', async () => {
		await closeWindowKeepTab();
		server.onCommand('Edit', () => { /* nothing opens */ });

		const save = aplDocuments.writeFile(uri, Buffer.from('r←foo x\nr←x+9\n'));
		await waitFor(() => server.getReceived('Edit').length === 1, 'the Edit');
		session.disconnect();

		await assert.rejects(save, /Disconnected/);
	});

	const value = AplDocuments.uri('Session 1', 'v');

	/** A value edited as array notation, whose window the interpreter then closes while its tab stays. */
	async function windowlessValue(): Promise<void> {
		await openWindow({ token: 3, name: 'v', text: ['1 2 3'], readOnly: 1, entityType: 4 });
		await waitFor(() => server.getReceived('ShowAsArrayNotation').length === 1, 'the first conversion');
		server.send('UpdateWindow', { token: 3, name: 'v', text: ['[', ' 1 2 3', ']'], readOnly: 0, entityType: 4 });
		await waitFor(() => aplDocuments.text(value) === '[\n 1 2 3\n]', 'the array notation');
		showTab(value);
		server.send('CloseWindow', { win: 3 });
		await waitFor(() => (manager as any)._windows.size === 0, 'the window to go');
	}

	test('a reopened value waits for array-notation conversion before its save goes out', async () => {
		await windowlessValue();
		// The interpreter reopens it in display form (read-only); a save to that window would not apply.
		server.onCommand('Edit', () => server.send('OpenWindow', { token: 7, name: 'v', text: ['9 8 7'], filename: '', readOnly: 1, debugger: 0, entityType: 4, stop: [] }));
		server.onCommand('SaveChanges', args => server.send('ReplySaveChanges', { win: args.win, err: 0 }));

		const save = aplDocuments.writeFile(value, Buffer.from('[\n 9 8 7\n]\n'));
		await waitFor(() => server.getReceived('ShowAsArrayNotation').length === 2, 'the reopen conversion');
		await new Promise(r => setTimeout(r, 100));
		assert.strictEqual(server.getReceived('SaveChanges').length, 0, 'no save to the read-only window');

		// Conversion completes: the window is editable, the save goes out on it.
		server.send('UpdateWindow', { token: 7, name: 'v', text: ['[', ' 9 8 7', ']'], readOnly: 0, entityType: 4 });
		await save;
		assert.deepStrictEqual(server.getReceived('SaveChanges').map(s => [s.win, s.text]), [[7, ['[', ' 9 8 7', ']']]]);
	});

	test('a reopened value that never becomes editable fails the save', async () => {
		await windowlessValue();
		(manager as any).arrayNotationTimeoutMs = 80;
		server.onCommand('Edit', () => server.send('OpenWindow', { token: 7, name: 'v', text: ['9 8 7'], filename: '', readOnly: 1, debugger: 0, entityType: 4, stop: [] }));
		server.onCommand('SaveChanges', args => server.send('ReplySaveChanges', { win: args.win, err: 0 }));

		await assert.rejects(aplDocuments.writeFile(value, Buffer.from('[\n 9 8 7\n]\n')), /editable|array notation/i);
		assert.strictEqual(server.getReceived('SaveChanges').length, 0, 'nothing saved to a read-only window');
	});

	test('a value that could not be converted fails a later save at once, asking for no window', async () => {
		// A class instance: the interpreter answers ShowAsArrayNotation with an error dialog, never an update.
		(manager as any).arrayNotationTimeoutMs = 50;
		(manager as any).windowTimeoutMs = 300;
		await openWindow({ token: 3, name: 'v', text: [' #.[C]  1'], readOnly: 1, entityType: 16 });
		await waitFor(() => !(manager as any)._pendingArrayNotation.has(3), 'the conversion to give up');

		await assert.rejects(aplDocuments.writeFile(value, Buffer.from(' #.[C]  2\n')), /array notation/);
		assert.strictEqual(server.getReceived('Edit').length, 0);
		assert.strictEqual(server.getReceived('SaveChanges').length, 0);
	});

	test('a breakpoint toggled in a clean document goes to the interpreter by name, without re-fixing its text', async () => {
		await openWindow();
		const added = bp(uri, 2);
		setBreakpoints([added]);

		(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });

		await waitFor(() => server.getReceived('Execute').length === 1, 'the ⎕STOP line');
		assert.strictEqual(server.getReceived('Execute')[0].text, "{}{0::0 ⋄ 2 ⎕STOP ⍵}'#.foo'\n");
		await new Promise(r => setTimeout(r, 200));
		assert.strictEqual(server.getReceived('SaveChanges').length, 0, 'the object may have changed since the window opened');
	});

	test('a breakpoint toggled in a dirty document waits for the next save', async () => {
		await openWindow();
		setOpenDocs([{ uri, isDirty: true }]);
		const added = bp(uri, 2);
		setBreakpoints([added]);

		(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });

		await new Promise(r => setTimeout(r, 200));
		assert.strictEqual(server.getReceived('SaveChanges').length, 0);
		assert.strictEqual(server.getReceived('Execute').length, 0, 'its lines are not yet the object\'s');
	});

	test('while a debugger is attached to the session, breakpoints are its business', async () => {
		await openWindow();
		session.setDebugHandler(() => { /* the debugger */ });
		const added = bp(uri, 2);
		setBreakpoints([added]);

		(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });

		await new Promise(r => setTimeout(r, 200));
		assert.strictEqual(server.getReceived('SaveChanges').length, 0);
		assert.strictEqual(server.getReceived('Execute').length, 0);
	});

	test('a breakpoint toggled while a debugger holds the session goes out when it lets go: Run File never sets it', async () => {
		await openWindow();
		session.setDebugHandler(() => { /* the debugger */ });
		const added = bp(uri, 2);
		setBreakpoints([added]);
		(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });

		session.clearDebugHandler();

		await waitFor(() => server.getReceived('Execute').length === 1, 'the ⎕STOP line');
		assert.strictEqual(server.getReceived('Execute')[0].text, "{}{0::0 ⋄ 2 ⎕STOP ⍵}'#.foo'\n");
	});

	test('a debugger on another session leaves this session\'s breakpoints to its manager', async () => {
		await openWindow();
		(vscode.debug as any).activeDebugSession = { type: 'apl' };  // attached elsewhere
		const added = bp(uri, 2);
		setBreakpoints([added]);

		(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });

		await waitFor(() => server.getReceived('Execute').length === 1, 'the ⎕STOP line');
	});

	test('UpdateWindow replaces the text of a clean document', async () => {
		await openWindow();

		server.send('UpdateWindow', { token: 3, name: 'foo', text: ['r←foo x', 'r←x'], entityType: 1 });

		await waitFor(() => aplDocuments.text(uri) === 'r←foo x\nr←x', 'the new text');
	});

	test('UpdateWindow naming another object moves the window to that object\'s document', async () => {
		const inner = AplDocuments.uri('Session 1', 'inner');
		await openWindow({ debugger: 1 });

		server.send('UpdateWindow', { token: 3, name: 'inner', text: ['r←inner x', 'r←x'], entityType: 1, debugger: 1 });

		await waitFor(() => has(inner), 'the inner document');
		assert.strictEqual((manager as any)._windows.get(3).uri.toString(), inner.toString());
		assert.strictEqual(aplDocuments.text(inner), 'r←inner x\nr←x');
		assert.ok(has(uri), 'the outer document stays: the stack still points at it');

		server.send('CloseWindow', { win: 3 });

		await waitFor(() => !has(inner) && !has(uri), 'both documents to go with the tracer');
	});

	test('a tracer moving back and forth remembers each document it showed once, and not the one it shows', async () => {
		await openWindow({ debugger: 1 });
		for (const name of ['inner', 'foo', 'inner', 'foo']) {
			server.send('UpdateWindow', { token: 3, name, text: [`r←${name} x`, 'r←x'], entityType: 1, debugger: 1 });
			await waitFor(() => (manager as any)._windows.get(3).uri.toString() === AplDocuments.uri('Session 1', name).toString(), `the window at ${name}`);
		}

		const visited = (manager as any)._windows.get(3).visited.map((u: vscode.Uri) => u.toString());
		assert.deepStrictEqual(visited, [AplDocuments.uri('Session 1', 'inner').toString()]);
	});


	test('breakpoints in the documents of another session are left alone', async () => {
		const other = new MockRideServer();
		await other.start();
		const otherSession = new AplSession('Session 2');
		const otherReady = new Promise<void>(r => otherSession.once('ready', r));
		await otherSession.connect('127.0.0.1', other.port);
		await otherReady;
		const otherManager = new EditWindowManager(otherSession);
		try {
			await openWindow();
			const added = bp(uri, 1);
			setBreakpoints([added]);

			(otherManager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });
			(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });

			await waitFor(() => server.getReceived('Execute').length === 1, 'the ⎕STOP line of this session');
			await new Promise(r => setTimeout(r, 200));
			assert.strictEqual(other.getReceived('Execute').length, 0, 'no ⎕STOP in the other session');
			assert.strictEqual(other.getReceived('SaveChanges').length, 0);

			// A tab close is global too: the other session must not drop a document it does not own.
			setBreakpoints([]);
			(otherManager as any)._handleTabClosed(uri);
			assert.ok(has(uri), 'this session still shows it in a window');
		} finally {
			otherManager.dispose();
			otherSession.disconnect();
			other.stop();
		}
	});

	test('UpdateWindow leaves a dirty document alone', async () => {
		await openWindow();
		setOpenDocs([{ uri, isDirty: true }]);

		server.send('UpdateWindow', { token: 3, name: 'foo', text: ['r←foo x', 'r←x'], entityType: 1 });

		await new Promise(r => setTimeout(r, 200));
		assert.strictEqual(aplDocuments.text(uri), text.join('\n'));
	});

	test('closing the tab sends CloseWindow and drops a document nothing else refers to', async () => {
		await openWindow();

		(manager as any)._handleTabClosed(uri);

		await waitFor(() => server.getReceived('CloseWindow').length === 1, 'the CloseWindow');
		assert.deepStrictEqual(server.getReceived('CloseWindow')[0], { win: 3 });
		assert.strictEqual((manager as any)._windows.size, 0);
		assert.ok(!has(uri));
	});

	test('closing one of two tabs on a document keeps its window open', async () => {
		await openWindow();
		showTab(uri);  // another tab, in a split or another group, still shows it

		(manager as any)._handleTabClosed(uri);

		await new Promise(r => setTimeout(r, 200));
		assert.strictEqual(server.getReceived('CloseWindow').length, 0);
		assert.ok((manager as any)._windows.has(3));
		assert.ok(has(uri));
	});

	test('a dirty editor whose document is gone gets it back when the object opens again', async () => {
		await openWindow();
		setOpenDocs([{ uri, isDirty: true }]);
		// The interpreter closed the window and the user kept the dirty tab: the document goes.
		server.send('CloseWindow', { win: 3 });
		await waitFor(() => !has(uri), 'the document to go');

		await openWindow();

		assert.ok(has(uri), 'the document is back, so the edits can be saved');
		assert.strictEqual(aplDocuments.text(uri), text.join('\n'));
	});

	test('closing the tab keeps a document that has breakpoints', async () => {
		await openWindow();
		setBreakpoints([bp(uri, 1)]);

		(manager as any)._handleTabClosed(uri);

		await waitFor(() => server.getReceived('CloseWindow').length === 1, 'the CloseWindow');
		assert.ok(has(uri));
	});

	test('disconnecting drops the documents of the session, breakpoints or not, and forgets its windows', async () => {
		await openWindow();
		setBreakpoints([bp(uri, 1)]);

		session.disconnect();

		assert.ok(!has(uri));
		assert.strictEqual((manager as any)._windows.size, 0, 'dead tokens must not shadow the next connection\'s windows');
	});

	test('a breakpoint toggled in a document whose window is gone goes to the interpreter by name', async () => {
		await openWindow();
		showTab(uri);
		server.send('CloseWindow', { win: 3 });
		await waitFor(() => !(manager as any)._windows.has(3), 'the window to close');
		assert.ok(has(uri), 'the tab keeps the document');
		const added = bp(uri, 2);
		setBreakpoints([added]);

		(manager as any)._onBreakpointsChanged({ added: [added], removed: [], changed: [] });
		setBreakpoints([]);
		(manager as any)._onBreakpointsChanged({ added: [], removed: [added], changed: [] });

		await waitFor(() => server.getReceived('Execute').length === 2, 'the two ⎕STOP lines');
		assert.deepStrictEqual(server.getReceived('Execute').map((m: any) => m.text),
			["{}{0::0 ⋄ 2 ⎕STOP ⍵}'#.foo'\n", "{}{0::0 ⋄ ⍬ ⎕STOP ⍵}'#.foo'\n"]);
		assert.strictEqual(server.getReceived('SaveChanges').length, 0);
	});

	test('an unlinked value asks for array notation and takes the text of the update', async () => {
		const value = AplDocuments.uri('Session 1', 'v');
		await openWindow({ name: 'v', text: ['1 2', '3 4'], readOnly: 1, entityType: 4 });
		await waitFor(() => server.getReceived('ShowAsArrayNotation').length === 1, 'the ShowAsArrayNotation');
		assert.deepStrictEqual(server.getReceived('ShowAsArrayNotation')[0], { win: 3 });

		server.send('UpdateWindow', { token: 3, name: 'v', text: ['[', ' 1 2', ' 3 4', ']'], entityType: 262144 });

		await waitFor(() => aplDocuments.text(value) === '[\n 1 2\n 3 4\n]', 'the array notation');
	});

	test('dispose closes the edit windows and drops the documents', async () => {
		await openWindow();

		manager.dispose();

		await waitFor(() => server.getReceived('CloseWindow').length === 1, 'the CloseWindow');
		assert.ok(!has(uri));
	});

	test('a )clear drops the documents, breakpoints or not, once the interpreter confirms the new workspace', async () => {
		await openWindow();
		setBreakpoints([bp(uri, 1)]);
		// What the interpreter sends for a )clear: the windows close, then the display name confirms it.
		server.onCommand('Execute', args => {
			server.send('EchoInput', { input: args.text });
			server.send('CloseWindow', { win: 3 });
			server.send('UpdateDisplayName', { displayName: 'CLEAR WS' });
			server.send('SetPromptType', { type: 1 });
		});

		session.execute(')clear');

		await waitFor(() => !has(uri), 'the document to go');
	});

	test('a )load the interpreter refuses leaves the documents and windows alone', async () => {
		await openWindow();
		const prompt = new Promise<void>(r => session.once('ready', r));

		// The mock echoes the line and returns the prompt without an UpdateDisplayName: "ws not found".
		session.execute(')load notthere');

		await prompt;
		assert.ok(has(uri));
		assert.ok((manager as any)._windows.has(3));
	});

	test('the breakpoints VS Code drops with a deleted document send nothing', async () => {
		await openWindow();
		const added = bp(uri, 1);
		setBreakpoints([added]);
		aplDocuments.delete(uri);
		setBreakpoints([]);

		(manager as any)._onBreakpointsChanged({ added: [], removed: [added], changed: [] });

		await new Promise(r => setTimeout(r, 100));
		assert.strictEqual(server.getReceived('SaveChanges').length, 0);
		assert.strictEqual(server.getReceived('Execute').length, 0);
	});
});
