import assert = require('assert');
import { AplSession } from '../../session/aplSession';
import type { OpenWindowMessage } from '../../session/rideMessages';
import { MockRideServer } from '../helpers/mockRideServer';

/**
 * How AplSession qualifies a window without a file: a tracer window from
 * the SI stack, an edit window from the )ED line or Edit request behind it.
 */
suite('AplSession — qualified names for windows without a file', () => {
	let server: MockRideServer;
	let session: AplSession;
	let windows: OpenWindowMessage[];

	async function waitFor(cond: () => boolean, what: string): Promise<void> {
		const deadline = Date.now() + 2000;
		while (!cond()) {
			if (Date.now() > deadline) { assert.fail(`timed out waiting for ${what}`); }
			await new Promise(r => setTimeout(r, 20));
		}
	}

	async function connect(): Promise<void> {
		const ready = new Promise<void>(r => session.once('ready', r));
		await session.connect('127.0.0.1', server.port);
		await ready;
	}

	setup(async () => {
		server = new MockRideServer();
		await server.start();
		session = new AplSession();
		await connect();
		windows = [];
		session.on('openWindow', (w: OpenWindowMessage) => windows.push(w));
	});

	teardown(() => {
		session.disconnect();
		server.stop();
	});

	test('a tracer window waits for the SI stack, whose top names it', async () => {
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.ns.foo[2]', filename: '', fileline: 0 }],
		}));
		const seen: string[] = [];
		session.setDebugHandler(cmd => seen.push(cmd));

		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 1, stop: [] });
		server.send('SetHighlightLine', { win: 3, line: 2 });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.foo');
		assert.ok(seen.indexOf('OpenWindow') < seen.indexOf('SetHighlightLine'), `the window comes first: ${seen}`);
	});

	test('a stack whose top is another function leaves the local name', async () => {
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.other[1]', filename: '', fileline: 0 }],
		}));

		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 1, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'foo');
	});

	test('the tracer of a method shows its class script, and is named after the class', async () => {
		// As 22.0 sends for a method foo of class C, here in ns.
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.ns.C.foo[2]*r←÷0', filename: '', fileline: 1 }],
		}));

		server.send('OpenWindow', { token: 3, name: 'C', filename: '', text: [':Class C'], debugger: 1, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.C');
	});

	test('an edit window takes the name from the )ED line that asked for it', async () => {
		session.execute(')ED ns.bar');

		server.send('OpenWindow', { token: 3, name: 'bar', filename: '', text: ['bar'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.bar');
	});

	test(')ED answers its names right to left', async () => {
		session.execute(')ED foo');
		server.send('OpenWindow', { token: 1, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'foo');

		// What Dyalog 20.0 and 22.0 send, foo being open: bar, foo, then X.foo.
		session.execute(')ED X.foo foo bar');
		server.send('OpenWindow', { token: 2, name: 'bar', filename: '', text: ['bar'], debugger: 0, stop: [] });
		server.send('GotoWindow', { win: 1 });
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 3, 'bar and X.foo');
		assert.deepStrictEqual(windows.map(w => w.qualifiedName), ['foo', 'bar', 'X.foo']);
	});

	test(')ED strips only its type prefixes: a name may start with a letter beyond ASCII', async () => {
		session.execute(')ED ∇Øl.foo');
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'Øl.foo');
	});

	test('an Edit request names its window, relative to #', async () => {
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.ns.goo' });

		server.send('OpenWindow', { token: 3, name: 'goo', filename: '', text: ['goo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.goo');
	});

	test('an Edit answered by a file-backed window clears its request for the next window', async () => {
		// foo opens backed by a file: it is named from the file, but it still answers our Edit.
		session.sendMessage('Edit', { win: 0, pos: 0, text: 'foo' });
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '/ws/foo.aplf', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'the file-backed window');
		assert.strictEqual(windows[0].qualifiedName, undefined);

		// A windowless object of the same short name opens next; it must keep its own name.
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.c.foo' });
		server.send('OpenWindow', { token: 4, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 2, 'the windowless window');
		assert.strictEqual(windows[1].qualifiedName, 'c.foo');
	});

	test('a GotoWindow for a file-backed window clears its request too', async () => {
		session.sendMessage('Edit', { win: 0, pos: 0, text: 'foo' });
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '/ws/foo.aplf', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'the file-backed window');

		// Re-editing it answers with GotoWindow to the open file-backed window.
		session.sendMessage('Edit', { win: 0, pos: 0, text: 'foo' });
		server.send('GotoWindow', { win: 3 });

		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.c.foo' });
		server.send('OpenWindow', { token: 4, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 2, 'the windowless window');
		assert.strictEqual(windows[1].qualifiedName, 'c.foo');
	});

	test('an Edit answered by GotoWindow does not leave its name for the next window', async () => {
		// a.foo is open, so the session knows its window's name.
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.a.foo' });
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'the first window');
		assert.strictEqual(windows[0].qualifiedName, 'a.foo');

		// Editing it again answers with GotoWindow to the open window, not a new OpenWindow.
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.a.foo' });
		server.send('GotoWindow', { win: 3 });

		// A different object opens next; it must keep its own name, not inherit a.foo's.
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.c.foo' });
		server.send('OpenWindow', { token: 4, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 2, 'the second window');
		assert.strictEqual(windows[1].qualifiedName, 'c.foo');
	});

	test('two Edit requests for same-named objects are qualified in the order the windows arrive', async () => {
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.a.foo' });
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.b.foo' });

		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		server.send('OpenWindow', { token: 4, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 2, 'both windows');
		assert.deepStrictEqual(windows.map(w => w.qualifiedName), ['a.foo', 'b.foo']);
	});

	test('inside a namespace, )ED names the window relative to #, unless the request is absolute', async () => {
		server.send('UpdateSessionCaption', { text: 'CLEAR WS (X.Y)- Dyalog APL/W-64 20.0 Unicode' });
		await new Promise(r => setTimeout(r, 50));

		session.execute(')ED foo');
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'the first window');
		session.execute(')ED #.foo');
		server.send('OpenWindow', { token: 4, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 2, 'the second window');
		server.send('UpdateSessionCaption', { text: 'CLEAR WS - Dyalog APL/W-64 20.0 Unicode' });
		await new Promise(r => setTimeout(r, 50));
		session.execute(')ED foo');
		server.send('OpenWindow', { token: 5, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 3, 'the third window');

		assert.deepStrictEqual(windows.map(w => w.qualifiedName), ['X.Y.foo', 'foo', 'foo']);
	});

	test('an edit window keeps its qualified name across updates, the request being spent', async () => {
		const updates: OpenWindowMessage[] = [];
		session.on('updateWindow', (w: OpenWindowMessage) => updates.push(w));
		session.execute(')ED ns.value');
		server.send('OpenWindow', { token: 3, name: 'value', filename: '', text: ['1 2'], debugger: 0, readOnly: 1, stop: [] });
		await waitFor(() => windows.length === 1, 'the window');

		server.send('UpdateWindow', { token: 3, name: 'value', filename: '', text: ['[1 2]'], debugger: 0, readOnly: 0, stop: [] });

		await waitFor(() => updates.length === 1, 'the update');
		assert.strictEqual(updates[0].qualifiedName, 'ns.value');
	});

	test('a closed window\'s token, which the interpreter reuses, keeps no name', async () => {
		session.execute(')ED X.foo');
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'X.foo');
		server.send('CloseWindow', { win: 3 });

		session.execute(')ED foo');
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 2, 'foo');
		assert.strictEqual(windows[1].qualifiedName, 'foo');
	});

	test('a tracer update with the same local name asks the stack again: it may be another function', async () => {
		const updates: OpenWindowMessage[] = [];
		session.on('updateWindow', (w: OpenWindowMessage) => updates.push(w));
		let top = '#.foo[1]';
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', { stack: [{ description: top, filename: '', fileline: 0 }] }));
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 1, stop: [] });
		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'foo');

		top = '#.X.foo[1]';
		server.send('UpdateWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 1, stop: [] });

		await waitFor(() => updates.length === 1, 'the update');
		assert.strictEqual(updates[0].qualifiedName, 'X.foo');
	});

	test('a )ED the debugger sends, which bypasses execute, names its window too', async () => {
		session.setDebugHandler(() => { /* the debugger */ });

		session.sendMessage('Execute', { trace: 0, text: ')ED ns.bar\n' });
		server.send('OpenWindow', { token: 3, name: 'bar', filename: '', text: ['bar'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.bar');
	});

	test('## in a request is the parent of the current namespace', async () => {
		server.send('UpdateSessionCaption', { text: 'CLEAR WS (X.Y)- Dyalog APL/W-64 20.0 Unicode' });
		await new Promise(r => setTimeout(r, 50));

		session.execute(')ED ##.foo');
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'the first window');
		session.execute(')ED ##.##.foo');
		server.send('OpenWindow', { token: 4, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 2, 'the second window');

		assert.deepStrictEqual(windows.map(w => w.qualifiedName), ['X.foo', 'foo']);
	});

	test('an Edit request the interpreter never answered does not name a later window', async () => {
		session.editRequestTimeoutMs = 50;
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.ns.foo' });
		await new Promise(r => setTimeout(r, 100));

		session.sendMessage('Edit', { win: 0, pos: 0, text: 'foo' });
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'foo');
	});

	test('an Edit asked for while disconnected is not remembered', async () => {
		session.disconnect();
		session.sendMessage('Edit', { win: 0, pos: 0, text: '#.ns.foo' });
		await connect();

		session.sendMessage('Edit', { win: 0, pos: 0, text: 'foo' });
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'foo');
	});

	test('names do not outlive a connection the interpreter ended', async () => {
		session.execute(')ED ns.foo');
		server.send('OpenWindow', { token: 1, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });
		await waitFor(() => windows.length === 1, 'ns.foo');
		const ended = new Promise<void>(r => session.once('end', r));
		server.hangUp();  // as after )off: disconnect() is not called
		await ended;
		await connect();

		// The next interpreter numbers its windows from the start.
		server.send('OpenWindow', { token: 1, name: 'foo', filename: '', text: ['foo'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 2, 'foo');
		assert.strictEqual(windows[1].qualifiedName, 'foo');
	});

	test('a request that does not match leaves the local name', async () => {
		session.execute(')ED ns.bar');

		server.send('OpenWindow', { token: 3, name: 'other', filename: '', text: ['other'], debugger: 0, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'other');
	});

	const edit = (token: number, name: string) =>
		server.send('OpenWindow', { token, name, filename: '', text: [name], debugger: 0, stop: [] });

	test('a ⎕ED line names its window, as )ED does', async () => {
		// The interpreter's answer to ⎕ED 'ns.foo' typed in #: a window named foo.
		session.execute("⎕ED 'ns.foo'");
		edit(3, 'foo');

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.foo');
	});

	test('⎕ED answers its names right to left too', async () => {
		// The interpreter opens #.foo first, then ns.foo.
		session.execute("⎕ED 'ns.foo' 'foo'");
		edit(3, 'foo');
		edit(4, 'foo');

		await waitFor(() => windows.length === 2, 'both windows');
		assert.deepStrictEqual(windows.map(w => w.qualifiedName), ['foo', 'ns.foo']);
	});

	test('the left argument of ⎕ED, an object type, is no name', async () => {
		session.execute("'∇'⎕ED'ns.foo'");
		edit(3, 'foo');

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'ns.foo');
	});

	test('a request for a method names the window of its class script, and is spent', async () => {
		// The interpreter's answer to )ED ns.C.foo, and to an Edit of it: a window named C.
		session.execute(')ED ns.C.foo');
		edit(3, 'C');
		await waitFor(() => windows.length === 1, 'the class');
		assert.strictEqual(windows[0].qualifiedName, 'ns.C');

		// A foo that opens next is not the method.
		edit(4, 'foo');
		await waitFor(() => windows.length === 2, 'foo');
		assert.strictEqual(windows[1].qualifiedName, 'foo');
	});

	/** The interpreter's answer to a line that changes the display name: the new name before the prompt. */
	function updateDisplayName(): void {
		server.onCommand('Execute', args => {
			server.send('EchoInput', { input: args.text });
			server.send('UpdateDisplayName', { displayName: 'ws' });
			server.send('SetPromptType', { type: 1 });
		});
	}

	const prompt = () => new Promise<void>(r => session.once('ready', r));

	test(')clear, )load and )xload announce the workspace replaced once the interpreter confirms the new display name', async () => {
		let replaced = 0;
		session.on('workspaceReplaced', () => replaced++);
		updateDisplayName();

		for (const line of [')clear', ')LOAD ws', ')xload ws']) { session.execute(line); await prompt(); }
		assert.strictEqual(replaced, 3);

		// )wsid changes the display name without replacing the workspace; other lines do not arm the drop.
		for (const line of [')wsid ws', ')ed foo', 'x←1', ')clearer']) { session.execute(line); await prompt(); }
		assert.strictEqual(replaced, 3);
	});

	test('a line with ⎕CLEAR or ⎕LOAD announces the workspace replaced too', async () => {
		let replaced = 0;
		session.on('workspaceReplaced', () => replaced++);
		updateDisplayName();

		for (const line of ['⎕CLEAR', "⎕LOAD 'ws'", "0 ⎕load 'ws'"]) { session.execute(line); await prompt(); }
		assert.strictEqual(replaced, 3);

		// ⎕WSID and ⎕SAVE change the display name without replacing the workspace.
		for (const line of ["⎕WSID←'ws'", "⎕SAVE 'ws'"]) { session.execute(line); await prompt(); }
		assert.strictEqual(replaced, 3);
	});

	test('a )load the interpreter refuses announces nothing, nor does the )wsid after it', async () => {
		let replaced = 0;
		session.on('workspaceReplaced', () => replaced++);

		// The mock echoes the line and returns the prompt without an UpdateDisplayName: "ws not found".
		session.execute(')load notthere');
		await prompt();
		updateDisplayName();
		session.execute(')wsid ws');
		await prompt();

		assert.strictEqual(replaced, 0);
	});

	test('a )clear sent by the debugger, which bypasses execute, announces the workspace replaced too', async () => {
		let replaced = 0;
		session.on('workspaceReplaced', () => replaced++);
		session.setDebugHandler(() => { /* the debugger */ });
		updateDisplayName();

		session.sendMessage('Execute', { trace: 0, text: ')clear\n' });

		await waitFor(() => replaced === 1, 'the announcement');
	});

	test('a window with a file is not qualified', async () => {
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '/ws/foo.aplf', text: ['foo'], debugger: 1, stop: [] });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, undefined);
		assert.strictEqual(server.getReceived('GetSIStack').length, 0);
	});

	test('a tracer window whose stack never comes goes on under its local name after a timeout, and the queue with it', async () => {
		server.onCommand('GetSIStack', () => { /* no reply */ });
		session.windowNameTimeoutMs = 100;
		const output: string[] = [];
		session.on('output', (text: string) => output.push(text));

		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 1, stop: [] });
		server.send('AppendSessionOutput', { result: 'behind the window' });

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'foo');
		await waitFor(() => output.includes('behind the window'), 'the output behind it');
	});

	test('what arrives behind a held window follows it in order; the stack reply is the session\'s own and goes no further', async () => {
		let reply = () => { /* not yet */ };
		server.onCommand('GetSIStack', () => {
			reply = () => server.send('ReplyGetSIStack', { stack: [{ description: '#.foo[1]', filename: '', fileline: 0 }] });
		});
		const seen: string[] = [];
		session.setDebugHandler(cmd => seen.push(cmd));
		const relevant = () => seen.filter(c => /^(OpenWindow|SetHighlightLine|SetPromptType|ReplyGetSIStack)$/.test(c));

		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], debugger: 1, stop: [] });
		server.send('SetHighlightLine', { win: 3, line: 1 });
		server.send('SetPromptType', { type: 0 });
		await waitFor(() => server.getReceived('GetSIStack').length === 1, 'the stack request');
		await new Promise(r => setTimeout(r, 50));
		assert.deepStrictEqual(relevant(), [], 'nothing moves before the reply');
		reply();

		await waitFor(() => relevant().length >= 3, 'the queue to drain');
		assert.deepStrictEqual(relevant(), ['OpenWindow', 'SetHighlightLine', 'SetPromptType']);
	});
});
