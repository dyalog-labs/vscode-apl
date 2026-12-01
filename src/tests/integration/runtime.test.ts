import assert = require('assert');
import Path = require('path');
import { AplRuntime, FileAccessor } from '../../debug/aplRuntime';
import { AplDocuments, aplDocuments } from '../../editor/aplDocuments';
import { EditWindowManager } from '../../editor/editWindowManager';
import { AplSession } from '../../session/aplSession';
import { AplDebugSession } from '../../debug/aplDebug';
import { MockRideServer } from '../helpers/mockRideServer';
import { seedLinkInfo } from '../helpers/sessionTestUtils';
import { normPath } from '../../utils';

const mockFileAccessor: FileAccessor = {
	isWindows: false,
	checkExists: async () => false,
	deleteFile: async () => {},
	readFile: async () => new Uint8Array(),
	writeFile: async () => {},
};

/** Helper: create a wired-up server + session + runtime, ready for tests. */
async function createTestRuntime(): Promise<{
	server: MockRideServer;
	session: AplSession;
	runtime: AplRuntime;
}> {
	const server = new MockRideServer();
	await server.start();
	const session = new AplSession();

	const readyPromise = new Promise<void>(resolve => {
		session.once('ready', resolve);
	});
	await session.connect('127.0.0.1', server.port);
	await readyPromise;

	const runtime = new AplRuntime(mockFileAccessor);
	(runtime as any)._session = session;
	session.setDebugHandler((command: string, args: any) => {
		(runtime as any).handleMessage([command, args]);
	});

	return { server, session, runtime };
}

function teardownTestRuntime(session: AplSession, server: MockRideServer) {
	session.clearDebugHandler();
	session.disconnect();
	server.stop();
}

/** Lets what the runtime just sent reach the mock server. */
const delivered = () => new Promise(resolve => setTimeout(resolve, 50));

// ─── Breakpoint handling ────────────────────────────────────────────

suite('AplRuntime — breakpoint handling', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('breakpoint after header line is matched and verified', async () => {
		seedLinkInfo(session, [
			{ aplName: 'MyFunc', filePath: '/test/file.aplf', startLine: 5 }
		]);

		const bp = await runtime.setBreakPoint('/test/file.aplf', 6);
		await delivered();

		assert.strictEqual(bp.verified, true);
		const stopCmd = server.getReceived('Execute').find((m: any) => m.text.includes('⎕STOP'));
		assert.ok(stopCmd, 'should have sent ⎕STOP');
	});

	test('breakpoint on function header line is matched', async () => {
		seedLinkInfo(session, [
			{ aplName: 'MyFunc', filePath: '/test/file.aplf', startLine: 5 }
		]);

		const bp = await runtime.setBreakPoint('/test/file.aplf', 5);
		assert.strictEqual(bp.verified, true,
			'breakpoint on header line should be verified (startLine <= bp.line)');
	});

	test('breakpoint line offset is calculated from startLine', async () => {
		seedLinkInfo(session, [
			{ aplName: 'MyFunc', filePath: '/test/file.aplf', startLine: 10 }
		]);

		await runtime.setBreakPoint('/test/file.aplf', 13);
		await delivered();

		const stopCmd = server.getReceived('Execute').find((m: any) => m.text.includes('⎕STOP'));
		assert.ok(stopCmd);
		// line 13 - startLine 10 = offset 3
		assert.ok(stopCmd.text.includes('3 ⎕STOP'), `expected offset 3, got: ${stopCmd.text}`);
	});

	test('multiple breakpoints in same function are batched into one ⎕STOP', async () => {
		seedLinkInfo(session, [
			{ aplName: 'MyFunc', filePath: '/test/file.aplf', startLine: 0 }
		]);

		await runtime.setBreakPoint('/test/file.aplf', 2);
		// Second setBreakPoint re-sends for all bps in the file
		await runtime.setBreakPoint('/test/file.aplf', 5);
		await delivered();

		// The last ⎕STOP should include both lines
		const stopCmds = server.getReceived('Execute').filter((m: any) => m.text.includes('⎕STOP'));
		const lastCmd = stopCmds[stopCmds.length - 1];
		assert.ok(lastCmd.text.includes('2') && lastCmd.text.includes('5'),
			`expected both offsets in last ⎕STOP, got: ${lastCmd.text}`);
	});

	test('breakpoints across multiple functions in one file', async () => {
		seedLinkInfo(session, [
			{ aplName: 'Fn1', filePath: '/test/file.aplf', startLine: 0 },
			{ aplName: 'Fn2', filePath: '/test/file.aplf', startLine: 20 },
		]);

		await runtime.setBreakPoint('/test/file.aplf', 5);
		await runtime.setBreakPoint('/test/file.aplf', 25);
		await delivered();

		const stopCmds = server.getReceived('Execute')
			.filter((m: any) => m.text.includes('⎕STOP') && !m.text.includes('⍬'));
		const stopTexts = stopCmds.map((m: any) => m.text);
		assert.ok(stopTexts.some((t: string) => t.includes("'Fn1'")), 'should set ⎕STOP on Fn1');
		assert.ok(stopTexts.some((t: string) => t.includes("'Fn2'")), 'should set ⎕STOP on Fn2');
	});

	test('breakpoint in unlinked file stays unverified', async () => {
		seedLinkInfo(session, [
			{ aplName: 'Fn1', filePath: '/other/file.aplf', startLine: 0 }
		]);

		const bp = await runtime.setBreakPoint('/test/file.aplf', 5);
		assert.strictEqual(bp.verified, false, 'breakpoint in unlinked file should be unverified');
	});

	test('clearBreakpoints sends clear commands for all functions in file', async () => {
		seedLinkInfo(session, [
			{ aplName: 'Fn1', filePath: '/test/file.aplf', startLine: 0 },
			{ aplName: 'Fn2', filePath: '/test/file.aplf', startLine: 20 },
		]);

		await runtime.setBreakPoint('/test/file.aplf', 5);
		await runtime.setBreakPoint('/test/file.aplf', 25);
		await delivered();

		const countBefore = server.received.length;
		await runtime.clearBreakpoints('/test/file.aplf');
		await delivered();

		const newMsgs = server.received.slice(countBefore);
		const clearCmds = newMsgs
			.filter(([cmd]: [string, any]) => cmd === 'Execute')
			.filter(([, args]: [string, any]) => args.text.includes('⍬ ⎕STOP'));
		assert.strictEqual(clearCmds.length, 2, 'should clear both functions');
	});

	test('clearBreakpoints is awaitable', async () => {
		seedLinkInfo(session, [
			{ aplName: 'Fn1', filePath: '/test/file.aplf', startLine: 0 },
		]);
		const result: any = runtime.clearBreakpoints('/test/file.aplf');
		assert.ok(result && typeof result.then === 'function',
			'clearBreakpoints should return a thenable');
		await result;
	});

	test('setBreakPoint with empty linkInfo stays unverified', async () => {
		seedLinkInfo(session, []);
		const bp = await runtime.setBreakPoint('/test/file.aplf', 5);
		assert.strictEqual(bp.verified, false);
	});

	test('setBreakPoint deduplicates by line', async () => {
		seedLinkInfo(session, [
			{ aplName: 'Fn1', filePath: '/test/file.aplf', startLine: 0 }
		]);
		const bp1 = await runtime.setBreakPoint('/test/file.aplf', 5);
		const bp2 = await runtime.setBreakPoint('/test/file.aplf', 5);
		assert.strictEqual(bp1.id, bp2.id, 'same line should return same breakpoint');
	});
});

// ─── Breakpoints without an echo ────────────────────────────────────

suite('AplRuntime — breakpoints do not wait for an echo', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
		// No echo: a busy interpreter echoes a line only when it gets to it, if at all.
		server.onCommand('Execute', () => {});
	});

	teardown(() => teardownTestRuntime(session, server));

	/** Whether `p` settles within 500 ms, far short of the 10 s echo timeout. */
	const settles = (p: Promise<unknown>) => Promise.race([
		p.then(() => true),
		new Promise<boolean>(resolve => setTimeout(() => resolve(false), 500)),
	]);

	const executed = async () => {
		await delivered();
		return server.getReceived('Execute').map((m: any) => m.text);
	};

	test('a breakpoint is sent and verified without waiting for its echo', async () => {
		seedLinkInfo(session, [{ aplName: 'Fn1', filePath: '/test/file.aplf', startLine: 0 }]);

		const pending = runtime.setBreakPoint('/test/file.aplf', 2);

		assert.ok(await settles(pending), 'setBreakPoint waited for an echo');
		assert.ok((await pending).verified);
		assert.deepStrictEqual(await executed(), ["{}2 ⎕STOP 'Fn1'\n"]);
	});

	test('clearing a file\'s breakpoints does not wait either', async () => {
		seedLinkInfo(session, [
			{ aplName: 'Fn1', filePath: '/test/file.aplf', startLine: 0 },
			{ aplName: 'Fn2', filePath: '/test/file.aplf', startLine: 20 },
		]);

		assert.ok(await settles(runtime.clearBreakpoints('/test/file.aplf')), 'clearBreakpoints waited for an echo');
		assert.deepStrictEqual(await executed(), ["{}⍬ ⎕STOP 'Fn1'\n", "{}⍬ ⎕STOP 'Fn2'\n"]);
	});

	test('a breakpoint in an apl: document with no window open goes by name without waiting', async () => {
		const source = AplDocuments.uri('Session', 'Fn').toString();

		const pending = runtime.setBreakPoint(source, 2);

		assert.ok(await settles(pending), 'setBreakPoint waited for an echo');
		assert.ok((await pending).verified);
		assert.deepStrictEqual(await executed(), ["{}{0::0 ⋄ 2 ⎕STOP ⍵}'#.Fn'\n"]);
	});
});

// ─── Window management ──────────────────────────────────────────────

suite('AplRuntime — window management', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;
	/** Keeps the documents, as in the extension: a frame's source is one only while it exists. */
	let manager: EditWindowManager;

	/** A tracer window without a file waits for the SI stack: wait until the runtime has it, showing `source` if given. */
	async function windowKnown(token: number, source?: string): Promise<void> {
		const deadline = Date.now() + 2000;
		const sources: Map<number, string> = (runtime as any)._sources;
		while (!(source === undefined ? sources.has(token) : sources.get(token) === source)) {
			if (Date.now() > deadline) { assert.fail(`window ${token} never arrived`); }
			await new Promise(resolve => setTimeout(resolve, 20));
		}
	}

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
		manager = new EditWindowManager(session);
	});

	teardown(() => {
		manager.dispose();
		teardownTestRuntime(session, server);
	});

	test('OpenWindow sets the current window; a file VS Code cannot open makes its source the apl: document', async () => {
		server.send('OpenWindow', {
			token: 42,
			name: 'TestFn',
			filename: 'TestFn.aplf',
			text: ['Z←TestFn X', 'Z←X+1'],
			stop: [],
			trace: [],
			monitor: [],
			debugger: 1,
		});

		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual((runtime as any)._winId, 42);
		assert.ok(runtime.currentWindow);
		assert.strictEqual(runtime.currentWindow!.name, 'TestFn');
		assert.strictEqual((runtime as any)._sources.get(42), AplDocuments.uri('Session', 'TestFn').toString());
	});

	test('a breakpoint in an apl: document shown only in an edit window goes by name too: an edit window ignores SetLineAttributes', async () => {
		const source = AplDocuments.uri('Session', 'Fn').toString();
		server.send('OpenWindow', { token: 1, name: 'Fn', filename: '', text: ['Fn', 'line1'], stop: [], trace: [], monitor: [] });
		await new Promise(resolve => setTimeout(resolve, 50));

		const bp = await runtime.setBreakPoint(source, 1);
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.ok(bp.verified);
		assert.deepStrictEqual(server.getReceived('SetLineAttributes'), [{ win: 1, stop: [1], trace: [], monitor: [] }]);
		assert.deepStrictEqual(server.getReceived('Execute').map((m: any) => m.text), ["{}{0::0 ⋄ 1 ⎕STOP ⍵}'#.Fn'\n"]);

		await runtime.clearBreakpoints(source);
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.deepStrictEqual(server.getReceived('SetLineAttributes')[1], { win: 1, stop: [], trace: [], monitor: [] });
		assert.deepStrictEqual(server.getReceived('Execute').map((m: any) => m.text)[1], "{}{0::0 ⋄ ⍬ ⎕STOP ⍵}'#.Fn'\n");
	});

	test('stops go to every window of the document: the tracer applies them, the edit window keeps them', async () => {
		const source = AplDocuments.uri('Session', 'Fn').toString();
		server.send('OpenWindow', { token: 1, name: 'Fn', filename: '', text: ['Fn', 'a'], stop: [], trace: [], monitor: [] });
		server.send('OpenWindow', { token: 2, name: 'Fn', filename: '', text: ['Fn', 'a'], stop: [], trace: [], monitor: [], debugger: 1 });
		await windowKnown(2);

		await runtime.setBreakPoint(source, 1);
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(server.getReceived('SetLineAttributes').map((m: any) => m.win), [1, 2]);
		assert.strictEqual(server.getReceived('Execute').length, 0, 'the tracer applies them: nothing is typed into the session');
	});

	test('breakpoints in the documents of another session are not this session\'s to set or clear', async () => {
		const foreign = AplDocuments.uri('Session 9', 'Fn').toString();

		const bp = await runtime.setBreakPoint(foreign, 1);
		await runtime.clearBreakpoints(foreign);
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.ok(!bp.verified);
		assert.strictEqual(server.getReceived('Execute').length, 0);
		assert.strictEqual(server.getReceived('SetLineAttributes').length, 0);
	});

	test('a breakpoint with no window open goes by name, and is pushed to the window when one opens', async () => {
		const source = AplDocuments.uri('Session', 'Fn').toString();
		const bp = await runtime.setBreakPoint(source, 2);
		await delivered();
		assert.ok(bp.verified);
		assert.deepStrictEqual(server.getReceived('Execute').map((m: any) => m.text), ["{}{0::0 ⋄ 2 ⎕STOP ⍵}'#.Fn'\n"]);
		assert.strictEqual(server.getReceived('SetLineAttributes').length, 0);

		server.send('OpenWindow', { token: 1, name: 'Fn', filename: '', text: ['Fn', 'a', 'b'], stop: [], trace: [], monitor: [] });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(server.getReceived('SetLineAttributes'), [{ win: 1, stop: [2], trace: [], monitor: [] }]);
	});

	test('the tracer moving into another function with the same token moves the source with it', async () => {
		const outer = AplDocuments.uri('Session', 'outer').toString();
		const inner = AplDocuments.uri('Session', 'inner').toString();
		server.send('OpenWindow', { token: 3, name: 'outer', filename: '', text: ['outer', 'inner 1'], stop: [], trace: [], monitor: [], debugger: 1 });
		server.send('UpdateWindow', { token: 3, name: 'inner', filename: '', text: ['inner', 'a'], stop: [], trace: [], monitor: [], debugger: 1 });
		await windowKnown(3, inner);
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.inner[1]', filename: '', fileline: 0 }, { description: '#.outer[1]', filename: '', fileline: 0 }],
		}));

		const stack = await runtime.getSIStack();

		assert.strictEqual((runtime as any)._sources.get(3), inner);
		assert.deepStrictEqual(stack.frames.map(f => f.file), [inner, outer], 'the frame below the top still finds its document');
	});

	test('a tracer window the session qualified has its document under the qualified name', async () => {
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.ns.inner[1]', filename: '', fileline: 0 }],
		}));
		server.send('OpenWindow', { token: 3, name: 'inner', filename: '', text: ['inner', 'a'], stop: [], trace: [], monitor: [], debugger: 1 });
		await windowKnown(3);

		const source = AplDocuments.uri('Session', 'ns.inner').toString();
		assert.strictEqual((runtime as any)._sources.get(3), source);
		const stack = await runtime.getSIStack();
		assert.strictEqual(stack.frames[0].file, source);
	});

	test('a frame whose document went with its tracer takes the file the interpreter reports', async () => {
		const foo = AplDocuments.uri('Session', 'foo');
		server.send('OpenWindow', { token: 3, name: 'foo', filename: '', text: ['foo'], stop: [], trace: [], monitor: [], debugger: 1 });
		await windowKnown(3, foo.toString());
		server.send('CloseWindow', { win: 3 });
		await delivered();
		assert.ok(!aplDocuments.has(foo), 'the manager dropped the document');
		// foo has been linked to a file since.
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.foo[1]', filename: '/ws/foo.aplf', fileline: 0 }],
		}));

		const stack = await runtime.getSIStack();

		assert.strictEqual(stack.frames[0].file, '/ws/foo.aplf');
	});

	test('a frame takes no document of another object with its local name', async () => {
		server.send('OpenWindow', { token: 1, name: 'bar', filename: '', text: ['bar'], stop: [], trace: [], monitor: [] });
		await windowKnown(1);
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.N.bar[1]', filename: '', fileline: 0 }],
		}));

		const stack = await runtime.getSIStack();

		assert.strictEqual(stack.frames[0].file, '', '#.bar\'s document is not #.N.bar\'s');
	});

	test('the frame of a method finds its class\'s document, at the method\'s line in it', async () => {
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.ns.C.foo[2]*r←÷0', filename: '', fileline: 1 }],
		}));
		const text = [':Class C', '∇ r←foo', ':Access Public', 'r←÷0', '∇', ':EndClass'];
		server.send('OpenWindow', { token: 3, name: 'C', filename: '', text, stop: [], trace: [], monitor: [], debugger: 1 });
		await windowKnown(3);

		const stack = await runtime.getSIStack();

		assert.deepStrictEqual(stack.frames.map(f => [f.file, f.line]), [[AplDocuments.uri('Session', 'ns.C').toString(), 3]]);
	});

	test('the stack frame of an apl: window points at its document, not at the interpreter\'s path', async () => {
		const source = AplDocuments.uri('Session', 'Fn').toString();
		server.send('OpenWindow', { token: 1, name: 'Fn', filename: '', text: ['Fn', 'a'], stop: [], trace: [], monitor: [] });
		await new Promise(resolve => setTimeout(resolve, 50));
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [{ description: '#.Fn[1]', filename: 'M:/elsewhere/Fn.aplf', fileline: 0 }],
		}));

		const stack = await runtime.getSIStack();

		assert.strictEqual(stack.frames[0].file, source);
	});

	test('an edit window opening while suspended does not take Continue away from the tracer', async () => {
		server.send('OpenWindow', {
			token: 1, name: 'Outer', filename: 'Outer.aplf', text: ['Outer', 'Inner'], stop: [], trace: [], monitor: [], debugger: 1,
		});
		// What the interpreter answers to Edit (go to definition): an editor, not a tracer.
		server.send('OpenWindow', {
			token: 2, name: 'Inner', filename: 'Inner.aplf', text: ['Inner'], stop: [], trace: [], monitor: [], debugger: 0,
		});
		await delivered();

		runtime.continue();
		await delivered();

		assert.deepStrictEqual(server.getReceived('Continue'), [{ win: 1 }]);
		assert.strictEqual(runtime.currentWindow!.name, 'Outer');
	});

	test('a tracer that was already open when debugging started is the one Continue acts on', async () => {
		// No OpenWindow: the interpreter only updates the tracer it already has.
		server.send('UpdateWindow', {
			token: 1, name: 'Outer', filename: 'Outer.aplf', text: ['Outer', 'Inner'], stop: [], trace: [], monitor: [], debugger: 1,
		});
		server.send('SetHighlightLine', { win: 1, line: 1 });
		await delivered();

		runtime.continue();
		await delivered();

		assert.deepStrictEqual(server.getReceived('Continue'), [{ win: 1 }]);
	});

	test('CloseWindow removes window and emits event', async () => {
		const closeEvents: any[] = [];
		runtime.on('closeWindow', (e: any) => closeEvents.push(e));

		// Open a window first
		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn'], stop: [], trace: [], monitor: [], debugger: 1,
		});
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.ok(runtime.currentWindow);

		// Close it
		server.send('CloseWindow', { win: 1 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual((runtime as any)._windows[1], undefined);
		assert.strictEqual(closeEvents.length, 1);
	});

	test('CloseWindow on missing window is a no-op', async () => {
		const events: any[] = [];
		runtime.on('closeWindow', (e: any) => events.push(e));

		server.send('CloseWindow', { win: 999 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual(events.length, 0, 'should not emit for missing window');
	});

	test('CloseWindow on an edit window removes it without the event: the program has not continued', async () => {
		const events: any[] = [];
		runtime.on('closeWindow', (e: any) => events.push(e));
		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn'], stop: [], trace: [], monitor: [], debugger: 1,
		});
		server.send('OpenWindow', {
			token: 2, name: 'Other', filename: 'Other.aplf',
			text: ['Other'], stop: [], trace: [], monitor: [], debugger: 0,
		});
		await delivered();
		assert.ok((runtime as any)._windows[2]);

		server.send('CloseWindow', { win: 2 });
		await delivered();

		assert.strictEqual((runtime as any)._windows[2], undefined);
		assert.strictEqual(events.length, 0, 'the tracer is still open');
	});

	test('an OptionsDialog during debugging is answered, so the interpreter is not left waiting', async () => {
		server.send('OptionsDialog', {
			token: 7, type: 1, title: 'Dyalog', text: 'Cannot fix object without a name', options: ['Yes', 'No', 'Cancel'],
		});
		await delivered();
		await delivered();

		// The stub dismisses the modal, which answers with the last option.
		assert.deepStrictEqual(server.getReceived('ReplyOptionsDialog'), [{ token: 7, index: 2 }]);
	});

	test('UpdateWindow updates existing window data', async () => {
		server.send('OpenWindow', {
			token: 5, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn', 'line1'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		server.send('UpdateWindow', {
			token: 5, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn', 'line1', 'line2'], stop: [2], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		const win = (runtime as any)._windows[5];
		assert.strictEqual(win.text.length, 3, 'window text should be updated');
	});

	test('GotoWindow is left to the EditWindowManager, not reported as unknown', async () => {
		server.send('GotoWindow', { win: 999 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual(server.getReceived('UnknownCommand').length, 0);
	});
});

// ─── Auto-debug lifetime ────────────────────────────────────────────

suite('AplRuntime — auto-debug lifetime', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;
	let events: string[];

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
		(runtime as any)._autoDebug = true;
		events = [];
		runtime.on('end', () => events.push('end'));
		runtime.on('stopOnBreakpoint', () => events.push('stopOnBreakpoint'));
	});

	teardown(() => teardownTestRuntime(session, server));

	const tracer = (name: string, token = 1) => server.send('OpenWindow', {
		token, name, filename: `${name}.aplf`, text: [name, 'line1'], stop: [], trace: [], monitor: [], debugger: 1,
	});
	const sendStatus = (SI: number) => server.send('InterpreterStatus', {
		SI, IO: 1, ML: 1, DQ: 0, WA: -1, TRAP: 0, NumThreads: 1, TID: 0, CompactCount: 0, GarbageCount: 0,
	});
	/** Sends a status and waits until the runtime has dealt with it and all before it. */
	const status = async (SI: number) => {
		const seen = new Promise(resolve => runtime.once('dyalogStatus', resolve));
		sendStatus(SI);
		await seen;
		await new Promise(resolve => setImmediate(resolve));
	};

	// The message orders below are what Dyalog sends.

	test('Continue closing the tracer on its way to the next stop does not end it', async () => {
		tracer('Outer');
		server.send('CloseWindow', { win: 1 });
		server.send('SetPromptType', { type: 0 });
		server.send('HadError', { error: 1001, dmx: 0 });
		tracer('Inner');
		server.send('SetHighlightLine', { win: 1, line: 1 });
		server.send('SetPromptType', { type: 1 });
		await status(2);

		assert.deepStrictEqual(events, ['stopOnBreakpoint']);
	});

	test('the run finishing ends it', async () => {
		tracer('Outer');
		server.send('CloseWindow', { win: 1 });
		server.send('SetPromptType', { type: 0 });
		server.send('AppendSessionOutput', { result: '113\n', type: 2, group: 0 });
		server.send('SetPromptType', { type: 1 });
		await status(0);

		assert.deepStrictEqual(events, ['end']);
	});

	test('cutting back the last frame ends it', async () => {
		tracer('Outer');
		server.send('CloseWindow', { win: 1 });
		await status(0);

		assert.deepStrictEqual(events, ['end']);
	});

	test('a status from a busy interpreter does not end it', async () => {
		tracer('Outer');
		server.send('CloseWindow', { win: 1 });
		server.send('SetPromptType', { type: 0 });
		await status(1);

		assert.deepStrictEqual(events, []);
	});

	test('an edit window left open does not keep it going after the run finishes', async () => {
		tracer('Outer');
		server.send('OpenWindow', {
			token: 2, name: 'Inner', filename: 'Inner.aplf', text: ['Inner'], stop: [], trace: [], monitor: [], debugger: 0,
		});
		server.send('CloseWindow', { win: 1 });
		server.send('SetPromptType', { type: 0 });
		server.send('SetPromptType', { type: 1 });
		await status(0);

		assert.deepStrictEqual(events, ['end']);
	});

	test('statuses while it attaches to the suspension do not end it', async () => {
		(runtime as any)._autoDebug = false;
		session.clearDebugHandler();
		// The Link query the attach sends is answered as Dyalog does, status included.
		server.onCommand('Execute', (args: any) => {
			server.send('EchoInput', { input: args.text });
			server.send('SetPromptType', { type: 1 });
			sendStatus(1);
		});
		const suspended = new Promise(resolve => session.once('suspended', resolve));
		server.send('HadError', { error: 1001, dmx: 0 });
		tracer('Outer');
		server.send('SetHighlightLine', { win: 1, line: 1 });
		await suspended;

		await runtime.attachToSuspendedSession(session, '/folder');
		await delivered();

		assert.deepStrictEqual(events, ['stopOnBreakpoint']);
		assert.ok((runtime as any)._autoDebug, 'it is an auto-debug session once attached');
	});

	test('a debug session that was not started on a suspension does not end this way', async () => {
		(runtime as any)._autoDebug = false;
		tracer('Outer');
		server.send('CloseWindow', { win: 1 });
		await status(0);

		assert.deepStrictEqual(events, []);
	});
});

// ─── Debug events ───────────────────────────────────────────────────

suite('AplRuntime — debug events', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('SetHighlightLine emits stopOnStep', async () => {
		const events: string[] = [];
		runtime.on('stopOnStep', () => events.push('step'));
		runtime.on('stopOnBreakpoint', () => events.push('breakpoint'));

		// Open a window first so SetHighlightLine has something to update
		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn', 'line1', 'line2'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		server.send('SetHighlightLine', { win: 1, line: 1 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(events, ['step']);
		assert.strictEqual((runtime as any)._windows[1].currentRow, 1);
	});

	test('HadError 1001 + SetHighlightLine emits stopOnBreakpoint', async () => {
		const events: string[] = [];
		runtime.on('stopOnStep', () => events.push('step'));
		runtime.on('stopOnBreakpoint', () => events.push('breakpoint'));

		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn', 'line1'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		// HadError 1001 means "hit breakpoint"
		server.send('HadError', { error: 1001 });
		server.send('SetHighlightLine', { win: 1, line: 0 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(events, ['breakpoint']);
	});

	test('HadError flag resets after being consumed', async () => {
		const events: string[] = [];
		runtime.on('stopOnStep', () => events.push('step'));
		runtime.on('stopOnBreakpoint', () => events.push('breakpoint'));

		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: 'Fn.aplf',
			text: ['Fn', 'line1', 'line2'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		server.send('HadError', { error: 1001 });
		server.send('SetHighlightLine', { win: 1, line: 0 });
		await new Promise(resolve => setTimeout(resolve, 50));

		// Next highlight without HadError should be a step, not breakpoint
		server.send('SetHighlightLine', { win: 1, line: 1 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(events, ['breakpoint', 'step']);
	});

	test('Disconnect emits end', async () => {
		const events: string[] = [];
		runtime.on('end', () => events.push('end'));

		server.send('Disconnect', { message: 'test disconnect' });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(events, ['end']);
	});

	test('SysError emits end', async () => {
		const events: string[] = [];
		runtime.on('end', () => events.push('end'));

		server.send('SysError', { text: 'fatal error', stack: '' });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(events, ['end']);
	});

	test('AppendSessionOutput emits output', async () => {
		const outputs: string[] = [];
		runtime.on('output', (text: string) => outputs.push(text));

		server.send('AppendSessionOutput', { result: 'hello world\n' });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.ok(outputs.some(o => o.includes('hello world')));
	});

	test('StatusOutput emits output as stderr', async () => {
		const outputs: Array<{ text: string; type: string }> = [];
		runtime.on('output', (text: string, _file: string, type: string) => {
			outputs.push({ text, type });
		});

		server.send('StatusOutput', { text: 'warning message' });
		await new Promise(resolve => setTimeout(resolve, 50));

		const found = outputs.find(o => o.text.includes('warning message'));
		assert.ok(found, 'should emit status output');
		assert.strictEqual(found!.type, 'stderr');
	});
});

// ─── Debug commands ─────────────────────────────────────────────────

suite('AplRuntime — debug commands', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
		(runtime as any)._winId = 7;
	});

	teardown(() => teardownTestRuntime(session, server));

	test('continue sends Continue with current window', async () => {
		runtime.continue();
		await new Promise(resolve => setTimeout(resolve, 50));
		const msgs = server.getReceived('Continue');
		assert.strictEqual(msgs.length, 1);
		assert.strictEqual(msgs[0].win, 7);
	});

	test('stepOver sends RunCurrentLine', async () => {
		runtime.stepOver();
		await new Promise(resolve => setTimeout(resolve, 50));
		const msgs = server.getReceived('RunCurrentLine');
		assert.strictEqual(msgs.length, 1);
		assert.strictEqual(msgs[0].win, 7);
	});

	test('stepIn sends StepInto', async () => {
		runtime.stepIn(undefined);
		await new Promise(resolve => setTimeout(resolve, 50));
		const msgs = server.getReceived('StepInto');
		assert.strictEqual(msgs.length, 1);
		assert.strictEqual(msgs[0].win, 7);
	});

	test('stepOut sends ContinueTrace', async () => {
		runtime.stepOut();
		await new Promise(resolve => setTimeout(resolve, 50));
		const msgs = server.getReceived('ContinueTrace');
		assert.strictEqual(msgs.length, 1);
		assert.strictEqual(msgs[0].win, 7);
	});

	test('cutback sends Cutback', async () => {
		runtime.cutback();
		await new Promise(resolve => setTimeout(resolve, 50));
		const msgs = server.getReceived('Cutback');
		assert.strictEqual(msgs.length, 1);
		assert.strictEqual(msgs[0].win, 7);
	});

	test('traceForward sends TraceForward', async () => {
		runtime.traceForward();
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.strictEqual(server.getReceived('TraceForward').length, 1);
	});

	test('traceBackward sends TraceBackward', async () => {
		runtime.traceBackward();
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.strictEqual(server.getReceived('TraceBackward').length, 1);
	});
});

// ─── Stack frames & autocomplete ────────────────────────────────────

suite('AplRuntime — stack frames', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
		// Set up mock GetSIStack response
		server.onCommand('GetSIStack', () => {
			server.send('ReplyGetSIStack', {
				stack: [
					{ description: 'foo[3]', filename: '/src/foo.aplf', fileline: 10 },
					{ description: '#.NS.bar[1]', filename: '', fileline: 0 },
				]
			});
		});
	});

	teardown(() => teardownTestRuntime(session, server));

	test('getSIStack resolves with parsed frames', async () => {
		const stack = await runtime.getSIStack();

		assert.strictEqual(stack.count, 2);
		assert.strictEqual(stack.frames[0].name, 'foo');
		assert.strictEqual(stack.frames[0].line, 13); // fileline 10 + lineOffset 3
		assert.strictEqual(stack.frames[0].file, '/src/foo.aplf');
		assert.strictEqual(stack.frames[1].name, '#.NS.bar');
		assert.strictEqual(stack.frames[1].line, 1); // fileline 0 + lineOffset 1
	});

	test('getSIStack uses linkMap for file resolution when filename is empty', async () => {
		seedLinkInfo(session, [
			{ aplName: '#.NS.bar', filePath: '/src/bar.aplf', startLine: 0 }
		]);

		const stack = await runtime.getSIStack();

		// bar has empty filename in the stack, so linkMap should provide it
		assert.strictEqual(stack.frames[1].file, '/src/bar.aplf');
	});

	test('getSIStack deduplicates concurrent calls', async () => {
		let callCount = 0;
		server.onCommand('GetSIStack', () => {
			callCount++;
			server.send('ReplyGetSIStack', {
				stack: [{ description: 'foo[1]', filename: 'f', fileline: 0 }]
			});
		});

		// Fire two concurrent getSIStack calls
		const [s1, s2] = await Promise.all([
			runtime.getSIStack(),
			runtime.getSIStack(),
		]);

		// Both should resolve to the same result, but only one GetSIStack sent
		assert.strictEqual(callCount, 1, 'should only send one GetSIStack');
		assert.strictEqual(s1.count, 1);
		assert.strictEqual(s2.count, 1);
	});
});

suite('AplRuntime — autocomplete', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('getAutocomplete round-trip', async () => {
		server.onCommand('GetAutocomplete', (args: any) => {
			server.send('ReplyGetAutocomplete', {
				options: ['⎕IO', '⎕CT', '⎕PP'],
				token: args.token,
				skip: 0,
			});
		});

		const result = await runtime.getAutocomplete('⎕', 1, 42);
		assert.deepStrictEqual(result.options, ['⎕IO', '⎕CT', '⎕PP']);
	});
});

// ─── Lifecycle ──────────────────────────────────────────────────────

suite('AplRuntime — lifecycle', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('terminate clears autoDebug and detaches', () => {
		(runtime as any)._autoDebug = true;
		runtime.terminate();
		assert.strictEqual((runtime as any)._autoDebug, false);
		assert.strictEqual((runtime as any)._session, undefined);
		assert.strictEqual(session.hasDebugHandler, false);
	});

	test('detachFromSession clears session and debug handler', () => {
		assert.ok((runtime as any)._session);
		assert.ok(session.hasDebugHandler);

		runtime.detachFromSession();

		assert.strictEqual((runtime as any)._session, undefined);
		assert.strictEqual(session.hasDebugHandler, false);
	});

	test('noDebug mode suppresses breakpoint verification', async () => {
		(runtime as any)._noDebug = true;
		(runtime as any)._breakPoints.set('/test.aplf', [
			{ id: 1, line: 3, verified: false }
		]);

		// OpenWindow would normally trigger verifyBreakpoints
		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: '/test.aplf',
			text: ['Fn', 'line1', 'line2', 'line3'], stop: [3], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		const bps = (runtime as any)._breakPoints.get('/test.aplf');
		assert.strictEqual(bps[0].verified, false, 'noDebug should suppress verification');
	});
});

// ─── Breakpoint verification ────────────────────────────────────────

suite('AplRuntime — breakpoint verification via OpenWindow', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('OpenWindow stop lines verify matching breakpoints', async () => {
		// Pre-register a breakpoint with line matching a stop line
		// Use the resolved+normalized path that openWindow() will compute
		const rawPath = __filename;  // a file VS Code can open
		const resolvedPath = normPath(Path.resolve(rawPath));
		(runtime as any)._breakPoints.set(resolvedPath, [
			{ id: 1, line: 3, verified: false },
			{ id: 2, line: 7, verified: false },
		]);

		const verified: number[] = [];
		runtime.on('breakpointValidated', (bp: any) => verified.push(bp.id));

		// OpenWindow with stop=[3] should verify bp at line 3 but not line 7
		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: rawPath,
			text: ['Fn', 'line1', 'line2', 'line3'], stop: [3], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		const bps = (runtime as any)._breakPoints.get(resolvedPath);
		assert.strictEqual(bps[0].verified, true, 'bp at line 3 should be verified');
		assert.strictEqual(bps[1].verified, false, 'bp at line 7 should remain unverified');
		assert.deepStrictEqual(verified, [1]);
	});

	test('already-verified breakpoints are not re-emitted', async () => {
		const rawPath = __filename;  // a file VS Code can open
		const resolvedPath = normPath(Path.resolve(rawPath));
		(runtime as any)._breakPoints.set(resolvedPath, [
			{ id: 1, line: 3, verified: true }, // already verified
		]);

		const events: any[] = [];
		runtime.on('breakpointValidated', (bp: any) => events.push(bp));

		server.send('OpenWindow', {
			token: 1, name: 'Fn', filename: rawPath,
			text: ['Fn', 'line1', 'line2', 'line3'], stop: [3], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual(events.length, 0, 'should not re-emit for already-verified bp');
	});
});

// ─── Value tips ─────────────────────────────────────────────────────

suite('AplRuntime — value tips', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('getValueTip round-trip', async () => {
		server.onCommand('GetValueTip', (args: any) => {
			server.send('ValueTip', {
				token: args.token,
				tip: ['42'],
				class: 0,
				startCol: 0,
				endCol: 3,
			});
		});

		const tip = await runtime.getValueTip('X←42', 0, 100);
		assert.strictEqual(tip.token, 100);
	});

	test('getValueTip timeout resolves with undefined', async () => {
		// Don't respond — let the 500ms timeout expire
		server.onCommand('GetValueTip', () => {});

		const tip = await runtime.getValueTip('X←42', 0, 200);
		assert.strictEqual(tip, undefined);
	}).timeout(2000);
});

// ─── Tree list ──────────────────────────────────────────────────────

suite('AplRuntime — tree list', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('getTreeList round-trip', async () => {
		server.onCommand('TreeList', (args: any) => {
			server.send('ReplyTreeList', {
				nodeId: args.nodeId,
				names: ['var1', 'var2'],
				classes: [2, 3],
			});
		});

		const result = await runtime.getTreeList(0);
		assert.strictEqual(result.nodeId, 0);
		assert.deepStrictEqual(result.names, ['var1', 'var2']);
	});
});

// ─── Multiple windows (sparse array) ───────────────────────────────

suite('AplRuntime — multiple windows', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('windows are indexed by token, not sequential', async () => {
		server.send('OpenWindow', {
			token: 100, name: 'A', filename: 'A.aplf',
			text: ['A'], stop: [], trace: [], monitor: [], debugger: 1,
		});
		server.send('OpenWindow', {
			token: 500, name: 'B', filename: 'B.aplf',
			text: ['B'], stop: [], trace: [], monitor: [], debugger: 1,
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual((runtime as any)._windows[100].name, 'A');
		assert.strictEqual((runtime as any)._windows[500].name, 'B');
		assert.strictEqual((runtime as any)._windows[200], undefined);
		// Current window is the last tracer opened
		assert.strictEqual(runtime.currentWindow!.name, 'B');
		assert.strictEqual(runtime.winId, 500);
	});

	test('closing one window does not affect others', async () => {
		server.send('OpenWindow', {
			token: 1, name: 'A', filename: 'A.aplf',
			text: ['A'], stop: [], trace: [], monitor: [],
		});
		server.send('OpenWindow', {
			token: 2, name: 'B', filename: 'B.aplf',
			text: ['B'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		server.send('CloseWindow', { win: 1 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual((runtime as any)._windows[1], undefined);
		assert.strictEqual((runtime as any)._windows[2].name, 'B');
	});

	test('SetHighlightLine updates correct window', async () => {
		server.send('OpenWindow', {
			token: 10, name: 'A', filename: 'A.aplf',
			text: ['A', 'line1', 'line2'], stop: [], trace: [], monitor: [],
		});
		server.send('OpenWindow', {
			token: 20, name: 'B', filename: 'B.aplf',
			text: ['B', 'line1'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		server.send('SetHighlightLine', { win: 10, line: 2 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.strictEqual((runtime as any)._windows[10].currentRow, 2);
		assert.strictEqual((runtime as any)._windows[20].currentRow, undefined);
	});

	test('SetHighlightLine for missing window does not crash', async () => {
		// No windows open — should silently skip the currentRow update
		server.send('SetHighlightLine', { win: 999, line: 5 });
		await new Promise(resolve => setTimeout(resolve, 50));
		// No crash = pass
	});
});

// ─── Exception info ─────────────────────────────────────────────────

suite('AplRuntime — exception info', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('HadError stores last error info', async () => {
		assert.strictEqual(runtime.lastError, undefined);

		server.send('HadError', { dmx: 11, error: 1001 });
		await new Promise(resolve => setTimeout(resolve, 50));

		assert.deepStrictEqual(runtime.lastError, { dmx: 11, error: 1001 });
	});

	test('HadError stores last error info with different error codes', async () => {
		server.send('HadError', { dmx: 5, error: 500 });
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.deepStrictEqual(runtime.lastError, { dmx: 5, error: 500 });

		// Overwrite with new error
		server.send('HadError', { dmx: 99, error: 2000 });
		await new Promise(resolve => setTimeout(resolve, 50));
		assert.deepStrictEqual(runtime.lastError, { dmx: 99, error: 2000 });
	});

	test('lastError persists after SetHighlightLine consumes _hadError', async () => {
		server.send('OpenWindow', {
			token: 1, name: 'Func', filename: 'func.aplf',
			text: ['Func', '1÷0'], stop: [], trace: [], monitor: [],
		});
		await new Promise(resolve => setTimeout(resolve, 50));

		server.send('HadError', { dmx: 11, error: 1001 });
		server.send('SetHighlightLine', { win: 1, line: 1 });
		await new Promise(resolve => setTimeout(resolve, 50));

		// _hadError is consumed (reset to 0) but lastError persists
		assert.strictEqual((runtime as any)._hadError, 0);
		assert.deepStrictEqual(runtime.lastError, { dmx: 11, error: 1001 });
	});
});

// ─── exec() timeout ─────────────────────────────────────────────────

suite('AplRuntime — exec timeout', () => {
	let server: MockRideServer;
	let session: AplSession;
	let runtime: AplRuntime;

	setup(async () => {
		({ server, session, runtime } = await createTestRuntime());
	});

	teardown(() => teardownTestRuntime(session, server));

	test('exec with awaitEcho resolves normally when echo is received', async () => {
		// Default mock auto-responds with EchoInput — this should resolve quickly
		await (runtime as any).exec(0, '1+1', 1);
		// No hang = pass
	});

	test('exec with awaitEcho resolves on timeout when echo is suppressed', async () => {
		// Use a short timeout so this test is fast
		(runtime as any)._execTimeoutMs = 200;

		// Suppress the echo so timeout kicks in
		server.onCommand('Execute', () => {
			// Don't send EchoInput — simulate interpreter not responding
		});

		const start = Date.now();
		await (runtime as any).exec(0, 'hung_command', 1);
		const elapsed = Date.now() - start;

		// Should have timed out (~200ms) rather than hung forever
		assert.ok(elapsed >= 150, `should have waited for timeout, took ${elapsed}ms`);
		assert.ok(elapsed < 2000, `should not have hung, took ${elapsed}ms`);
	});

	test('exec without awaitEcho resolves immediately', async () => {
		// Suppress echo to prove we don't wait
		server.onCommand('Execute', () => {});

		const start = Date.now();
		await (runtime as any).exec(0, '1+1');
		const elapsed = Date.now() - start;

		assert.ok(elapsed < 100, `should resolve immediately, took ${elapsed}ms`);
	});
});

// ─── DAP setBreakpoints uses args.breakpoints ───────────────────────

suite('AplDebugSession — setBreakpoints uses args.breakpoints', () => {
	let server: MockRideServer;
	let session: AplSession;
	let debugSession: AplDebugSession;

	setup(async () => {
		server = new MockRideServer();
		await server.start();
		session = new AplSession();
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		debugSession = new AplDebugSession(mockFileAccessor);
		(debugSession as any).sendResponse = () => {};

		const runtime = (debugSession as any)._runtime;
		(runtime as any)._session = session;
		session.setDebugHandler((command: string, args: any) => {
			(runtime as any).handleMessage([command, args]);
		});
		seedLinkInfo(session, [
			{ aplName: 'MyFunc', filePath: '/test/file.aplf', startLine: 0 }
		]);
	});

	teardown(() => {
		session.clearDebugHandler();
		session.disconnect();
		server.stop();
	});

	test('disabled breakpoint in args.lines is ignored when args.breakpoints excludes it', async () => {
		const response = { body: {} } as any;
		// Simulate VS Code sending setBreakpoints after disabling line 5:
		// args.lines (deprecated) still has both, args.breakpoints has only the enabled one
		const args = {
			source: { path: '/test/file.aplf' },
			lines: [3, 5],
			breakpoints: [{ line: 3 }]
		};

		await (debugSession as any).setBreakPointsRequest(response, args);
		await delivered();

		const stopCmds = server.getReceived('Execute')
			.filter((m: any) => m.text.includes('⎕STOP') && !m.text.includes('⍬'));
		const lastStop = stopCmds[stopCmds.length - 1];
		assert.ok(lastStop, 'should have sent ⎕STOP');
		// Client line 3 → debugger line 2 → offset 2: should be present
		assert.ok(lastStop.text.includes('2'),
			`enabled breakpoint (offset 2) should appear in ⎕STOP, got: ${lastStop.text}`);
		// Client line 5 → debugger line 4 → offset 4: should NOT be present
		assert.ok(!lastStop.text.includes('4'),
			`disabled breakpoint (offset 4) should not appear in ⎕STOP, got: ${lastStop.text}`);
	});

	test('a frame with no known source is sent without one: VS Code would try to open an empty path', async () => {
		// An unlinked caller the tracer never showed: no file, no document.
		server.onCommand('GetSIStack', () => server.send('ReplyGetSIStack', {
			stack: [
				{ description: '#.MyFunc[1]', filename: '/test/file.aplf', fileline: 0 },
				{ description: '#.caller[1]', filename: '', fileline: 0 },
			],
		}));
		const sent = new Promise<any>(resolve => { (debugSession as any).sendResponse = resolve; });

		(debugSession as any).stackTraceRequest({ body: {} }, {});

		const frames = (await sent).body.stackFrames;
		assert.strictEqual(frames[0].source.path, '/test/file.aplf');
		assert.strictEqual(frames[1].source, undefined);
	});
});
