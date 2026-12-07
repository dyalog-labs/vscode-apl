import assert = require('assert');
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import * as Path from 'path';
import * as vscode from 'vscode';
import { AplSession } from '../../session/aplSession';
import { MockRideServer } from '../helpers/mockRideServer';

suite('AplSession — connection lifecycle', () => {
	let server: MockRideServer;
	let session: AplSession;

	setup(async () => {
		server = new MockRideServer();
		await server.start();
		session = new AplSession();
	});

	teardown(() => {
		session.disconnect();
		server.stop();
	});

	test('connect transitions through states correctly', async () => {
		const states: string[] = [];
		session.on('stateChanged', (s: string) => states.push(s));

		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});

		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		// Should have gone connecting → connected (after SetPromptType)
		assert.ok(states.includes('connecting'), 'should have been connecting');
		assert.ok(states.includes('connected'), 'should have been connected');
		assert.strictEqual(session.isConnected, true);
	});

	test('ready event fires after handshake', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});

		await session.connect('127.0.0.1', server.port);
		await readyPromise;
		assert.strictEqual(session.state, 'connected');
	});

	test('disconnect clears state', async () => {
		await session.connect('127.0.0.1', server.port);
		await server.clientConnected;

		session.disconnect();
		assert.strictEqual(session.state, 'disconnected');
		assert.strictEqual(session.isConnected, false);
	});

	test('connect to non-existent port fails', async () => {
		await assert.rejects(
			session.connect('127.0.0.1', 1), // port 1 should be refused
			() => {
				assert.strictEqual(session.state, 'disconnected');
				return true;
			}
		);
	});

	test('execute sends message and receives output', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});

		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		const outputPromise = new Promise<string>(resolve => {
			session.once('output', (text: string) => resolve(text));
		});

		session.execute('1+1');
		const output = await outputPromise;
		assert.ok(output.includes('mock result'));
	});

	test('multiple connects are idempotent', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		// Second connect should return immediately (already connected)
		await session.connect('127.0.0.1', server.port);
		assert.strictEqual(session.isConnected, true);
	});
});

suite('AplSession — debug handler delegation', () => {
	let server: MockRideServer;
	let session: AplSession;

	setup(async () => {
		server = new MockRideServer();
		await server.start();
		session = new AplSession();
	});

	teardown(() => {
		session.disconnect();
		server.stop();
	});

	test('debug handler receives forwarded messages', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		const receivedCommands: string[] = [];
		session.setDebugHandler((command) => {
			receivedCommands.push(command);
		});

		session.execute('test');

		// Wait for messages to propagate
		await new Promise(resolve => setTimeout(resolve, 100));

		assert.ok(receivedCommands.length > 0, 'debug handler should have received messages');
		assert.ok(receivedCommands.includes('EchoInput'), 'should forward EchoInput');
	});

	test('clearDebugHandler stops forwarding', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		let handlerCalled = false;
		session.setDebugHandler(() => { handlerCalled = true; });
		session.clearDebugHandler();

		session.execute('test');
		await new Promise(resolve => setTimeout(resolve, 100));

		assert.strictEqual(handlerCalled, false);
	});

	test('hasDebugHandler reflects state', () => {
		assert.strictEqual(session.hasDebugHandler, false);
		session.setDebugHandler(() => {});
		assert.strictEqual(session.hasDebugHandler, true);
		session.clearDebugHandler();
		assert.strictEqual(session.hasDebugHandler, false);
	});

	test('pending debug messages are buffered without handler', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		// Send messages that would be buffered (debug-specific)
		server.send('OpenWindow', { token: 1, name: 'test', filename: 'test.aplf', text: ['header'], debugger: 1, stop: [], trace: [], monitor: [] });
		server.send('SetHighlightLine', { win: 1, line: 0 });

		await new Promise(resolve => setTimeout(resolve, 100));

		assert.ok(session.isSuspended, 'should be in suspended state');
		assert.ok(session.pendingDebugMessageCount >= 2, `expected at least 2 pending messages, got ${session.pendingDebugMessageCount}`);
	});

	test('replayPendingMessages forwards to handler', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		// Buffer some debug messages
		server.send('HadError', { error: 1001 });
		server.send('OpenWindow', { token: 1, name: 'test', filename: 'test.aplf', text: ['header'], debugger: 1, stop: [], trace: [], monitor: [] });
		server.send('SetHighlightLine', { win: 1, line: 0 });

		await new Promise(resolve => setTimeout(resolve, 100));

		const replayed: string[] = [];
		session.setDebugHandler((command) => {
			replayed.push(command);
		});

		session.replayPendingMessages();

		assert.ok(replayed.length >= 2, `expected at least 2 replayed messages, got ${replayed.length}`);
		assert.ok(replayed.includes('OpenWindow'));
		assert.ok(replayed.includes('SetHighlightLine'));
	});
});

suite('AplSession — message framing', () => {
	let server: MockRideServer;
	let session: AplSession;

	setup(async () => {
		server = new MockRideServer();
		await server.start();
		session = new AplSession();
	});

	teardown(() => {
		session.disconnect();
		server.stop();
	});

	test('handles large messages requiring buffer growth', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		const outputs: string[] = [];
		session.on('output', (text: string) => outputs.push(text));

		// Send a large output message (100KB of data)
		const largeContent = 'x'.repeat(100000) + '\n';
		server.send('AppendSessionOutput', { result: largeContent });

		await new Promise(resolve => setTimeout(resolve, 200));

		const allOutput = outputs.join('');
		assert.ok(allOutput.length >= 100000, `should receive large output, got ${allOutput.length} chars`);
	});

	test('handles multiple messages in one TCP chunk', async () => {
		const readyPromise = new Promise<void>(resolve => {
			session.once('ready', resolve);
		});
		await session.connect('127.0.0.1', server.port);
		await readyPromise;

		const outputs: string[] = [];
		session.on('output', (text: string) => outputs.push(text));

		// Send two output messages rapidly
		server.send('AppendSessionOutput', { result: 'line1\n' });
		server.send('AppendSessionOutput', { result: 'line2\n' });

		await new Promise(resolve => setTimeout(resolve, 150));

		// Output may be batched or separate — verify all content received
		const allOutput = outputs.join('');
		assert.ok(allOutput.includes('line1'), 'should receive line1');
		assert.ok(allOutput.includes('line2'), 'should receive line2');
	});
});

suite('AplSession — spawning the interpreter', () => {
	// The module object itself, so the session's own cp.spawn sees the fake.
	const childProcess = require('child_process');
	const realSpawn = childProcess.spawn;
	const realGetConfiguration = vscode.workspace.getConfiguration;
	let session: AplSession;
	let spawned: Array<{ args: string[]; cwd?: string }>;
	let tmp: string;

	setup(() => {
		session = new AplSession();
		spawned = [];
		tmp = fs.mkdtempSync(Path.join(os.tmpdir(), 'apl-spawn-'));
		// No interpreter starts: the fake child never connects back.
		childProcess.spawn = (_exe: string, args: string[], options: { cwd?: string }) => {
			spawned.push({ args, cwd: options.cwd });
			return Object.assign(new EventEmitter(), { kill: () => true });
		};
	});

	teardown(() => {
		childProcess.spawn = realSpawn;
		(vscode.workspace as any).workspaceFolders = undefined;
		(vscode.workspace as any).getConfiguration = realGetConfiguration;
		session.disconnect();
		fs.rmSync(tmp, { recursive: true, force: true });
	});

	function openFolder(dir: string): void {
		(vscode.workspace as any).workspaceFolders = [{ uri: vscode.Uri.file(dir) }];
	}

	/** One of the user's `apl.*` settings. */
	function configure(key: string, value: unknown): void {
		(vscode.workspace as any).getConfiguration = () => ({ get: (k: string) => k === key ? value : undefined });
	}

	async function spawnCall(file?: string): Promise<{ args: string[]; cwd?: string }> {
		session.spawn('dyalog-for-test', file).catch(() => { /* it never connects */ });
		const deadline = Date.now() + 2000;
		while (!spawned.length) {
			if (Date.now() > deadline) { assert.fail('the interpreter was never spawned'); }
			await new Promise(r => setTimeout(r, 20));
		}
		return spawned[0];
	}

	test('the interpreter starts in the workspace folder, not where VS Code was launched', async () => {
		openFolder(os.tmpdir());

		assert.strictEqual((await spawnCall()).cwd, os.tmpdir());
	});

	test('with no folder open, it starts where VS Code did', async () => {
		assert.strictEqual((await spawnCall()).cwd, undefined);
	});

	test('apl.interpreter.cwd is where it starts, rather than the workspace folder', async () => {
		openFolder(os.tmpdir());
		configure('interpreter.cwd', tmp);

		assert.strictEqual((await spawnCall()).cwd, tmp);
	});

	test('a relative apl.interpreter.cwd is taken from the workspace folder', async () => {
		fs.mkdirSync(Path.join(tmp, 'sub'));
		openFolder(tmp);
		configure('interpreter.cwd', 'sub');

		assert.strictEqual((await spawnCall()).cwd, Path.join(tmp, 'sub'));
	});

	test('an apl.interpreter.cwd that does not exist is reported, and nothing is spawned', async () => {
		const missing = Path.join(tmp, 'missing');
		configure('interpreter.cwd', missing);

		await assert.rejects(session.spawn('dyalog-for-test'),
			(e: Error) => e.message.includes('apl.interpreter.cwd') && e.message.includes(missing));
		assert.strictEqual(spawned.length, 0);
		assert.strictEqual(session.state, 'disconnected');
	});

	test('a configuration file to start with is named by ConfigFile', async () => {
		const file = Path.join(tmp, 'app.dcfg');

		const { args } = await spawnCall(file);

		assert.strictEqual(args[args.length - 1], `ConfigFile=${file}`);
	});

	test('a workspace to start with is named by Load', async () => {
		const file = Path.join(tmp, 'app.dws');

		const { args } = await spawnCall(file);

		assert.strictEqual(args[args.length - 1], `Load=${file}`);
	});

	test('with a file to start with, the interpreter still starts in the workspace folder', async () => {
		openFolder(os.tmpdir());

		assert.strictEqual((await spawnCall(Path.join(tmp, 'app.dcfg'))).cwd, os.tmpdir());
	});

	test('with a file to start with, apl.interpreter.cwd is still where it starts', async () => {
		fs.mkdirSync(Path.join(tmp, 'cfg'));
		fs.mkdirSync(Path.join(tmp, 'run'));
		configure('interpreter.cwd', Path.join(tmp, 'run'));

		assert.strictEqual((await spawnCall(Path.join(tmp, 'cfg', 'app.dcfg'))).cwd, Path.join(tmp, 'run'));
	});
});
