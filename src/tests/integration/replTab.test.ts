import assert = require('assert');
import * as os from 'os';
import * as Path from 'path';
import { ReplTab } from '../../repl/replTab';
import type { ReplManager } from '../../repl/replManager';
import { AplSession } from '../../session/aplSession';

suite('ReplTab — connecting with a file', () => {
	const file = Path.join(os.tmpdir(), 'app.dcfg');
	let tab: ReplTab;
	let started: Array<string | undefined>;

	setup(() => {
		const session = new AplSession();
		started = [];
		// No interpreter starts: only the file the tab asks for is recorded.
		session.spawn = async (_exe?: string, f?: string) => { started.push(f); };
		tab = new ReplTab('repl-1', 'Session 1', session, { activeReplId: 'repl-1' } as ReplManager);
	});

	teardown(() => {
		tab.dispose();
	});

	test('connecting with a file starts the interpreter with it and adds its name to the tab', async () => {
		await tab.handleConnect(file);

		assert.deepStrictEqual(started, [file]);
		assert.strictEqual(tab.title, 'Session 1: app.dcfg');
	});

	test('connecting again without a file starts a clean interpreter, and the tab is back to its plain name', async () => {
		await tab.handleConnect(file);
		await tab.handleConnect();

		assert.deepStrictEqual(started, [file, undefined]);
		assert.strictEqual(tab.title, 'Session 1');
	});

	test('connecting without a file leaves the tab its plain name', async () => {
		await tab.handleConnect();

		assert.deepStrictEqual(started, [undefined]);
		assert.strictEqual(tab.title, 'Session 1');
	});
});
