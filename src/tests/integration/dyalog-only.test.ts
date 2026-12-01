import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ReplBreakpointSync } from '../../repl/replBreakpointSync';
import type { OpenWindowMessage } from '../../session/rideMessages';
import { DyalogBackend, isDyalogAvailable } from '../helpers/testBackend';

/**
 * Tests that require a real Dyalog interpreter — things that can't be
 * meaningfully faked by the mock server.
 *
 * Skipped unless DYALOG_TESTS=1 is set and dyalog is on PATH.
 */
const skip = !process.env.DYALOG_TESTS || !isDyalogAvailable();

(skip ? suite.skip : suite)('Real Dyalog — ⎕STOP suspends execution', () => {
	let backend: DyalogBackend;

	setup(async () => {
		backend = await DyalogBackend.create();
	});

	teardown(async () => {
		await backend.teardown();
	});

	test('breakpoint causes suspension on function call', async () => {
		const { filePath, startLine } = await backend.defineFunction('StopMe', [
			'r←StopMe x',
			'r←x+1',
			'r←r×2',
		]);

		// Set breakpoint on line "r←x+1" (startLine + 1)
		const bp = await backend.runtime.setBreakPoint(filePath, startLine + 1);
		assert.ok(bp.verified, 'breakpoint should be verified');

		// Execute the function — should suspend at the breakpoint
		const stopped = new Promise<string>(resolve => {
			backend.runtime.once('stopOnStep', () => resolve('step'));
			backend.runtime.once('stopOnBreakpoint', () => resolve('breakpoint'));
		});

		// Execute with trace so the interpreter opens a tracer window
		backend.session.execute('StopMe 5\n');

		const reason = await Promise.race([
			stopped,
			new Promise<string>(resolve => setTimeout(() => resolve('timeout'), 5000)),
		]);

		assert.ok(reason !== 'timeout', 'function should have suspended at breakpoint');

		// Verify a tracer window is open
		const win = backend.runtime.currentWindow;
		assert.ok(win, 'should have an open tracer window');
		assert.ok(win!.name.includes('StopMe'), `tracer should show StopMe, got: ${win!.name}`);

		// Continue execution to clean up the suspension
		backend.runtime.continue();

		// Wait for the window to close
		await new Promise(resolve => setTimeout(resolve, 500));
	});

	test('⎕STOP is cleared after clearBreakpoints', async () => {
		const { filePath, startLine } = await backend.defineFunction('ClearMe', [
			'r←ClearMe x',
			'r←x+1',
		]);

		// Set then clear
		await backend.runtime.setBreakPoint(filePath, startLine + 1);
		await backend.runtime.clearBreakpoints(filePath);

		// Execute — should NOT suspend (no breakpoint)
		const output = await backend.execute('ClearMe 10');
		assert.ok(output.trim().includes('11'), `should get result 11, got: "${output.trim()}"`);
	});

	test('a breakpoint set while the interpreter is busy does not wait, and is there once it is free', async () => {
		const { filePath, startLine } = await backend.defineFunction('BusyStop', [
			'r←BusyStop x',
			'r←x+1',
		]);

		const busy = new Promise<void>(resolve => {
			const onState = (state: string) => {
				if (state !== 'busy') { return; }
				backend.session.removeListener('stateChanged', onState);
				resolve();
			};
			backend.session.on('stateChanged', onState);
		});
		backend.session.execute('⎕DL 3');
		await busy;

		const started = Date.now();
		const bp = await backend.runtime.setBreakPoint(filePath, startLine + 1);
		const waited = Date.now() - started;
		assert.ok(waited < 1000, `setBreakPoint waited ${waited} ms for the busy interpreter`);
		assert.ok(bp.verified, 'breakpoint should be verified');

		// Queued behind ⎕DL and the stop: the call suspends on it.
		const stopped = new Promise<boolean>(resolve => {
			backend.runtime.once('stopOnStep', () => resolve(true));
			backend.runtime.once('stopOnBreakpoint', () => resolve(true));
			setTimeout(() => resolve(false), 8000);
		});
		backend.session.execute('BusyStop 5');
		assert.ok(await stopped, 'the call should have suspended at the breakpoint');

		backend.runtime.continue();
		await new Promise(resolve => setTimeout(resolve, 500));
	});

	test('opening another function in the editor while suspended does not swallow Continue', async () => {
		const inner = await backend.defineFunction('EditInner', ['r←EditInner x', 'r←x×2']);
		const outer = await backend.defineFunction('EditOuter', ['r←EditOuter x', 'r←x+1', 'r←EditInner r']);
		await backend.runtime.setBreakPoint(outer.filePath, outer.startLine + 1);

		const within = (event: string) => new Promise<boolean>(resolve => {
			backend.runtime.once(event, () => resolve(true));
			setTimeout(() => resolve(false), 5000);
		});
		let stopped = within('stopOnBreakpoint');
		backend.session.execute('EditOuter 5');
		assert.ok(await stopped, 'should have stopped in EditOuter');

		// What go to definition sends: the interpreter answers with an edit window.
		backend.session.sendMessage('Edit', { win: 0, pos: 0, text: 'EditInner' });
		const editorOpen = () => Object.values<any>((backend.runtime as any)._windows).some(w => w.name === 'EditInner');
		for (let i = 0; i < 50 && !editorOpen(); i++) { await new Promise(resolve => setTimeout(resolve, 100)); }
		assert.ok(editorOpen(), 'the interpreter should have opened EditInner in an editor');
		await backend.runtime.setBreakPoint(inner.filePath, inner.startLine + 1);

		stopped = within('stopOnBreakpoint');
		backend.runtime.continue();
		assert.ok(await stopped, 'Continue should have run on to the stop in EditInner');
		assert.ok(backend.runtime.currentWindow?.name.includes('EditInner'), 'should be suspended in EditInner');

		backend.runtime.continue();
		await new Promise(resolve => setTimeout(resolve, 500));
	});

	test('a debug session started on a suspension outlives Continue into a stop in another function', async () => {
		const inner = await backend.defineFunction('StopInner', ['r←StopInner x', 'r←x×2']);
		const outer = await backend.defineFunction('StopOuter', ['r←StopOuter x', 'r←x+1', 'r←StopInner r']);
		await backend.runtime.setBreakPoint(outer.filePath, outer.startLine + 1);

		// As the REPL does: run with no debugger attached, then attach to the suspension.
		backend.session.clearDebugHandler();
		const suspended = new Promise<void>(resolve => backend.session.once('suspended', () => resolve()));
		backend.session.execute('StopOuter 5');
		await suspended;
		let ended = false;
		backend.runtime.once('end', () => { ended = true; });
		await backend.runtime.attachToSuspendedSession(backend.session, path.dirname(outer.filePath));
		await new Promise(resolve => setTimeout(resolve, 200));
		assert.ok(backend.runtime.currentWindow?.name.includes('StopOuter'), 'should be suspended in StopOuter');

		await backend.runtime.setBreakPoint(inner.filePath, inner.startLine + 1);

		const within = (event: string) => new Promise<boolean>(resolve => {
			backend.runtime.once(event, () => resolve(true));
			setTimeout(() => resolve(false), 5000);
		});
		const stopped = within('stopOnBreakpoint');
		backend.runtime.continue();
		assert.ok(await stopped, 'should have stopped in StopInner');
		await new Promise(resolve => setTimeout(resolve, 200));
		assert.ok(!ended, 'the debug session ended before the run did');
		assert.ok(backend.runtime.currentWindow?.name.includes('StopInner'), 'should be suspended in StopInner');

		const finished = within('end');
		backend.runtime.continue();
		assert.ok(await finished, 'the debug session should end when the run finishes');
	});
});

(skip ? suite.skip : suite)('Real Dyalog — exception info', () => {
	let backend: DyalogBackend;

	setup(async () => {
		backend = await DyalogBackend.create();
	});

	teardown(async () => {
		await backend.teardown();
	});

	test('division by zero triggers HadError', async () => {
		await backend.defineFunction('DivZero', [
			'r←DivZero x',
			'r←x÷0',
		]);

		// Execute with trace — error will cause suspension
		const stopped = new Promise<void>(resolve => {
			backend.runtime.once('stopOnStep', resolve);
			backend.runtime.once('stopOnBreakpoint', resolve);
		});

		backend.session.execute('DivZero 1\n');

		await Promise.race([
			stopped,
			new Promise<void>(resolve => setTimeout(resolve, 5000)),
		]);

		// Check that HadError was received
		const lastError = backend.runtime.lastError;
		assert.ok(lastError, 'should have received HadError');
		assert.ok(lastError!.error > 0, `error code should be > 0, got: ${lastError!.error}`);

		// Clean up suspension
		backend.runtime.cutback();
		await new Promise(resolve => setTimeout(resolve, 500));
	});

	test('⎕DM is queryable after error', async () => {
		await backend.defineFunction('ErrFunc', [
			'r←ErrFunc x',
			'r←x÷0',
		]);

		const stopped = new Promise<void>(resolve => {
			backend.runtime.once('stopOnStep', resolve);
			backend.runtime.once('stopOnBreakpoint', resolve);
		});

		backend.session.execute('ErrFunc 1\n');

		const result = await Promise.race([
			stopped.then(() => 'stopped' as const),
			new Promise<'timeout'>(resolve => setTimeout(() => resolve('timeout'), 5000)),
		]);
		assert.strictEqual(result, 'stopped', 'function should have suspended');

		// Small delay to let the interpreter settle
		await new Promise(resolve => setTimeout(resolve, 200));

		// Query ⎕DM via getValueTip — use a longer timeout via a fresh call
		// The win must match the open tracer window
		const win = backend.runtime.winId;
		assert.ok(win > 0, `should have a tracer window open, got winId: ${win}`);

		// Use session directly to query ⎕DM since getValueTip has a short timeout
		const dmOutput = await backend.execute('⎕DM');
		assert.ok(dmOutput.length > 0, `⎕DM should return content, got: "${dmOutput}"`);
		assert.ok(dmOutput.includes('DOMAIN ERROR') || dmOutput.includes('÷'),
			`⎕DM should mention the error, got: "${dmOutput}"`);

		// Clean up
		backend.runtime.cutback();
		await new Promise(resolve => setTimeout(resolve, 500));
	});
});

(skip ? suite.skip : suite)('Real Dyalog — Link round-trip', () => {
	let backend: DyalogBackend;

	setup(async () => {
		backend = await DyalogBackend.create();
	});

	teardown(async () => {
		await backend.teardown();
	});

	test('defined function is callable after Link', async () => {
		await backend.defineFunction('AddTwo', [
			'r←AddTwo x',
			'r←x+2',
		]);

		const output = await backend.execute('AddTwo 10');
		assert.ok(output.trim().includes('12'), `expected 12, got: "${output.trim()}"`);
	});

	test('multiple functions in same directory', async () => {
		await backend.defineFunction('FuncA', [
			'r←FuncA x',
			'r←x×10',
		]);
		await backend.defineFunction('FuncB', [
			'r←FuncB x',
			'r←x+100',
		]);

		const outputA = await backend.execute('FuncA 3');
		assert.ok(outputA.trim().includes('30'), `FuncA 3 should be 30, got: "${outputA.trim()}"`);

		const outputB = await backend.execute('FuncB 5');
		assert.ok(outputB.trim().includes('105'), `FuncB 5 should be 105, got: "${outputB.trim()}"`);
	});

	test('function composition works across linked functions', async () => {
		await backend.defineFunction('Inner', [
			'r←Inner x',
			'r←x×2',
		]);
		await backend.defineFunction('Outer', [
			'r←Outer x',
			'r←Inner x+1',
		]);

		const output = await backend.execute('Outer 4');
		assert.ok(output.trim().includes('10'), `Outer 4 → Inner 5 → 10, got: "${output.trim()}"`);
	});
});

(skip ? suite.skip : suite)('Real Dyalog — breakpoint sync of a large file', () => {
	let backend: DyalogBackend;
	let sync: ReplBreakpointSync;

	setup(async () => {
		backend = await DyalogBackend.create();
		sync = new ReplBreakpointSync();
		(sync as unknown as { _session: unknown })._session = backend.session;
	});

	teardown(async () => {
		(vscode.debug as unknown as { breakpoints: vscode.Breakpoint[] }).breakpoints = [];
		sync.dispose();
		await backend.teardown();
	});

	test('moving a breakpoint in a file of 300 functions clears the old stop and sets the new one', async () => {
		// The table is only read while a Link exists.
		const { filePath: anchor } = await backend.defineFunction('Anchor', ['Anchor', '⍝']);
		const dir = path.dirname(anchor);
		const file = path.join(dir, 'Big.apln');
		const fns = Array.from({ length: 300 }, (_, i) => [` ∇ r←fn${i} x`, '   r←x', ' ∇']).flat();
		fs.writeFileSync(file, [':Namespace Big', ...fns, ':EndNamespace', ''].join('\n'));
		await backend._exec(`2 ⎕FIX 'file://${file.replace(/\\/g, '/')}'`);
		await backend.session.refreshLinkInfo(dir);
		const row = (n: number) => backend.session.linkInfo.find(r => r.aplName === `#.Big.fn${n}`)!;
		assert.ok(row(299), 'the table should list the functions of Big');

		const output: string[] = [];
		backend.session.on('output', (text: string) => output.push(text));
		/** Puts the only breakpoint on the first line of fn<n> and syncs the file, as a breakpoint change does. */
		const moveBreakpointTo = (n: number) => {
			const line = row(n).startLine + 1;
			(vscode.debug as unknown as { breakpoints: vscode.Breakpoint[] }).breakpoints = [new vscode.SourceBreakpoint({
				uri: vscode.Uri.file(row(n).filePath),
				range: new vscode.Range(new vscode.Position(line, 0), new vscode.Position(line, 0)),
			} as vscode.Location)];
			(sync as unknown as { _syncBreakpointsForFile(f: string): void })._syncBreakpointsForFile(row(n).filePath);
		};
		/** The stops on fn<n>. Input runs in order, so this is read after the sync's lines. */
		const stops = (n: number) => new Promise<string>((resolve, reject) => {
			const timer = setTimeout(() => reject(new Error(`no reply about fn${n}`)), 20000);
			const onOutput = (text: string) => {
				const m = /<<(.*)>>/.exec(text);
				if (!m) { return; }
				clearTimeout(timer);
				backend.session.removeListener('output', onOutput);
				resolve(m[1].trim());
			};
			backend.session.on('output', onOutput);
			backend.session.execute(`⎕←'<<',(⍕⎕STOP '#.Big.fn${n}'),'>>'`);
		});

		moveBreakpointTo(150);
		assert.strictEqual(await stops(150), '1', 'the stop should be set');

		moveBreakpointTo(151);
		assert.strictEqual(await stops(150), '', 'the old stop should be gone');
		assert.strictEqual(await stops(151), '1', 'the new stop should be set');
		assert.ok(!output.some(o => /ERROR/.test(o)), `the interpreter rejected a line: ${output.find(o => /ERROR/.test(o))}`);
	});
});

/**
 * What the window names rest on, as the interpreter sends it: )ED answers
 * right to left, the caption carries the current namespace, and the SI stack
 * names a tracer.
 */
(skip ? suite.skip : suite)('Real Dyalog — windows named by their qualified names', () => {
	let backend: DyalogBackend;
	let windows: OpenWindowMessage[];

	async function waitFor(cond: () => boolean, what: string): Promise<void> {
		const deadline = Date.now() + 5000;
		while (!cond()) {
			if (Date.now() > deadline) { assert.fail(`timed out waiting for ${what}`); }
			await new Promise(r => setTimeout(r, 20));
		}
	}

	setup(async () => {
		backend = await DyalogBackend.create();
		windows = [];
		backend.session.on('openWindow', (w: OpenWindowMessage) => windows.push(w));
		await backend.execute("'X'⎕NS''");
		await backend.execute("X.⎕FX 'r←foo' 'r←1'");
		await backend.execute("⎕FX 'r←foo' 'r←0'");
	});

	teardown(async () => {
		await backend.teardown();
	});

	test(')ED of two functions named foo names each window after its own', async () => {
		await backend.execute(')ED X.foo foo');

		await waitFor(() => windows.length === 2, 'both windows');
		assert.deepStrictEqual(windows.map(w => [w.qualifiedName, w.text[1].trim()]), [['foo', 'r←0'], ['X.foo', 'r←1']], 'right to left');
	});

	test(')ED inside a namespace names the window from the caption', async () => {
		await backend.execute(')CS X');
		await backend.execute(')ED foo');

		await waitFor(() => windows.length === 1, 'the window');
		assert.strictEqual(windows[0].qualifiedName, 'X.foo');
	});

	test('a tracer is named from the SI stack', async () => {
		await backend.execute("1 ⎕STOP 'X.foo'");
		backend.session.execute('X.foo');

		await waitFor(() => windows.some(w => w.debugger), 'the tracer');
		assert.strictEqual(windows.find(w => w.debugger)!.qualifiedName, 'X.foo');
	});
});
