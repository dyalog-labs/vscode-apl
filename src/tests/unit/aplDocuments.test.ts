import assert = require('assert');
import * as vscode from 'vscode';
import { AplDocuments, nameOf, objectName, windowUri } from '../../editor/aplDocuments';

suite('AplDocuments — apl: documents served from memory', () => {
	const uri = AplDocuments.uri('Session 1', 'foo');
	const { Created: created, Changed: changed } = vscode.FileChangeType;
	let docs: AplDocuments;
	let events: vscode.FileChangeType[];

	setup(() => {
		docs = new AplDocuments();
		events = [];
		docs.onDidChangeFile(es => events.push(...es.map(e => e.type)));
	});

	test('uri: session and name under the apl scheme, with the .apl extension', () => {
		assert.strictEqual(uri.scheme, 'apl');
		assert.strictEqual(uri.path, '/Session 1/foo.apl');
	});

	test('nameOf: the absolute name, for ⎕STOP from any namespace', () => {
		assert.strictEqual(nameOf(uri), '#.foo');
		assert.strictEqual(nameOf(AplDocuments.uri('Session 1', 'X.foo')), '#.X.foo');
		assert.strictEqual(nameOf(AplDocuments.uri('Session 1', '⎕SE.foo')), '⎕SE.foo');
	});

	test('stale: breakpoints in apl: documents that do not exist, and nothing else', () => {
		docs.set(uri, 'foo', async () => {});
		const at = (u: vscode.Uri) => new vscode.SourceBreakpoint({
			uri: u, range: new vscode.Range(new vscode.Position(1, 0), new vscode.Position(1, 0)),
		});
		const kept = at(uri);
		const gone = at(AplDocuments.uri('Session 2', 'foo'));
		const file = at(vscode.Uri.file('/ws/foo.aplf'));

		assert.deepStrictEqual(docs.stale([kept, gone, file]), [gone]);
		assert.ok(docs.has(uri) && !docs.has(AplDocuments.uri('Session 2', 'foo')));
	});

	test('set: stat and readFile see the text, with a Created event', () => {
		docs.set(uri, 'r←foo x\nr←x', async () => {});
		assert.strictEqual(docs.stat(uri).type, vscode.FileType.File);
		assert.strictEqual(Buffer.from(docs.readFile(uri)).toString(), 'r←foo x\nr←x');
		assert.strictEqual(docs.text(uri), 'r←foo x\nr←x');
		assert.deepStrictEqual(events, [created]);
	});

	test('an unknown document: stat and readFile throw FileNotFound', () => {
		assert.throws(() => docs.stat(uri), vscode.FileSystemError);
		assert.throws(() => docs.readFile(uri), vscode.FileSystemError);
	});

	test('writeFile hands the text to save, then keeps it, with a Changed event', async () => {
		const saved: string[] = [];
		docs.set(uri, 'old', async t => { saved.push(t); });
		await docs.writeFile(uri, Buffer.from('new'));
		assert.deepStrictEqual(saved, ['new']);
		assert.strictEqual(docs.text(uri), 'new');
		// VS Code sends breakpoints moved by edits to the debugger on this event, not before.
		assert.deepStrictEqual(events, [created, changed]);
	});

	test('writeFile drops the byte order mark that an editor set to UTF-8 with BOM adds', async () => {
		const saved: string[] = [];
		docs.set(uri, 'old', async t => { saved.push(t); });
		await docs.writeFile(uri, Buffer.from('\uFEFFnew'));
		assert.deepStrictEqual(saved, ['new']);
		assert.strictEqual(docs.text(uri), 'new');
	});

	test('a refused save rejects writeFile and leaves the text unchanged, with no event', async () => {
		docs.set(uri, 'old', async () => { throw new Error('rejected'); });
		await assert.rejects(docs.writeFile(uri, Buffer.from('new')), /rejected/);
		assert.strictEqual(docs.text(uri), 'old');
		assert.deepStrictEqual(events, [created]);
	});

	test('update: new text with a Changed event; identical text is silent', () => {
		docs.set(uri, 'a', async () => {});
		docs.update(uri, 'b');
		docs.update(uri, 'b');
		assert.strictEqual(docs.text(uri), 'b');
		assert.deepStrictEqual(events, [created, changed]);
	});

	test('set on an existing document replaces it with a Changed event', () => {
		docs.set(uri, 'a', async () => {});
		docs.set(uri, 'b', async () => {});
		assert.strictEqual(docs.text(uri), 'b');
		assert.deepStrictEqual(events, [created, changed]);
	});

	test('delete removes the document with a Deleted event; again is silent', () => {
		docs.set(uri, 'a', async () => {});
		docs.delete(uri);
		docs.delete(uri);
		assert.throws(() => docs.stat(uri), vscode.FileSystemError);
		assert.deepStrictEqual(events, [created, vscode.FileChangeType.Deleted]);
	});

	test('clear drops the documents of one session only', () => {
		const other = AplDocuments.uri('Session 2', 'foo');
		docs.set(uri, 'a', async () => {});
		docs.set(other, 'b', async () => {});
		docs.clear('Session 1');
		assert.throws(() => docs.stat(uri), vscode.FileSystemError);
		assert.strictEqual(docs.text(other), 'b');
	});

	test('names differing only in case are different documents', () => {
		const upper = AplDocuments.uri('Session 1', 'M');
		const lower = AplDocuments.uri('Session 1', 'm');
		docs.set(upper, 'upper', async () => {});
		docs.set(lower, 'lower', async () => {});
		assert.strictEqual(docs.text(upper), 'upper');
		assert.strictEqual(docs.text(lower), 'lower');
	});

	test('stat size counts bytes, as VS Code expects', () => {
		docs.set(uri, '⍳', async () => {});
		assert.strictEqual(docs.stat(uri).size, 3);
	});

	test('objectName: the session\'s qualified name, else the Link table\'s, else the window\'s', () => {
		const session: any = {
			name: 'Session 1',
			linkInfo: [{ aplName: '#.ns.foo', filePath: 'M:/p/ns/foo.aplf', startLine: 0 }],
			linkedFileFor: () => undefined,
		};
		const win = (w: object) => w as any;
		assert.strictEqual(objectName(session, win({ name: 'foo', filename: '', qualifiedName: 'ns.foo' })), 'ns.foo');
		assert.strictEqual(objectName(session, win({ name: 'foo', filename: 'M:/p/ns/foo.aplf' })), 'ns.foo');
		assert.strictEqual(objectName(session, win({ name: 'bar', filename: 'M:/p/ns/foo.aplf' })), 'bar', 'another name in that file');
		assert.strictEqual(objectName(session, win({ name: 'foo', filename: '' })), 'foo');
	});

	test('windowUri: a read-only window of a linked value finds its file by the qualified name', () => {
		const linked: Record<string, string> = { '#.v': __filename, '#.ns.v': __filename };
		const session: any = { name: 'Session 1', linkInfo: [], linkedFileFor: (name: string) => linked[name] };
		const win = (w: object) => w as any;
		assert.strictEqual(windowUri(session, win({ name: 'v', filename: '', readOnly: 1, qualifiedName: 'v' })).scheme, 'file');
		assert.strictEqual(windowUri(session, win({ name: 'v', filename: '', readOnly: 1, qualifiedName: 'ns.v' })).scheme, 'file');
		assert.strictEqual(windowUri(session, win({ name: 'w', filename: '', readOnly: 1, qualifiedName: 'w' })).toString(),
			'apl:/Session 1/w.apl', 'not linked: a document');
		assert.strictEqual(windowUri(session, win({ name: 'v', filename: '', readOnly: 0, qualifiedName: 'v' })).toString(),
			'apl:/Session 1/v.apl', 'an editable window never asks the table');
	});

	test('the directory operations are refused', () => {
		assert.deepStrictEqual(docs.readDirectory(), []);
		assert.throws(() => docs.createDirectory(), vscode.FileSystemError);
		assert.throws(() => docs.rename(), vscode.FileSystemError);
	});
});
