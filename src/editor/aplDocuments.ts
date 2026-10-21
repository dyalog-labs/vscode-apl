import * as fs from 'fs';
import * as Path from 'path';
import * as vscode from 'vscode';
import type { AplSession } from '../session/aplSession';
import type { OpenWindowMessage } from '../session/rideMessages';
import { normPath } from '../utils';

export const APL_SCHEME = 'apl';

interface Doc {
	text: string;
	mtime: number;
	/** Fixes the text in the interpreter; rejects if it refuses. */
	save: (text: string) => Promise<void>;
}

/**
 * Documents for objects that live only in the interpreter, at
 * `apl:/<session>/<name>.apl`, which VS Code edits and saves like files. A
 * rejected `save` keeps the editor dirty. One instance serves every session.
 */
export class AplDocuments implements vscode.FileSystemProvider {
	private _docs = new Map<string, Doc>();
	private _changes = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
	readonly onDidChangeFile = this._changes.event;

	static uri(session: string, name: string): vscode.Uri {
		return vscode.Uri.from({ scheme: APL_SCHEME, path: `/${session}/${name}.apl` });
	}

	/** Create or replace a document; in place, as a writeFile under way holds the object. */
	set(uri: vscode.Uri, text: string, save: Doc['save']): void {
		const doc = this._docs.get(uri.path);
		if (doc) { Object.assign(doc, { text, mtime: Date.now(), save }); }
		else { this._docs.set(uri.path, { text, mtime: Date.now(), save }); }
		this._changes.fire([{ type: doc ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri }]);
	}

	/** New text from the interpreter; an open, clean editor reloads it. */
	update(uri: vscode.Uri, text: string): void {
		const doc = this._get(uri);
		if (doc.text === text) { return; }
		doc.text = text;
		doc.mtime = Date.now();
		this._changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
	}

	text(uri: vscode.Uri): string {
		return this._get(uri).text;
	}

	has(uri: vscode.Uri): boolean {
		return this._docs.has(uri.path);
	}

	/** Breakpoints in apl: documents that do not exist: leftovers of an earlier run. */
	stale(breakpoints: readonly vscode.Breakpoint[]): vscode.Breakpoint[] {
		return breakpoints.filter(bp =>
			bp instanceof vscode.SourceBreakpoint && bp.location.uri.scheme === APL_SCHEME && !this._docs.has(bp.location.uri.path));
	}

	delete(uri: vscode.Uri): void {
		if (this._docs.delete(uri.path)) {
			this._changes.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
		}
	}

	/** Drop every document of a session. */
	clear(session: string): void {
		for (const path of [...this._docs.keys()]) {
			if (path.startsWith(`/${session}/`)) {
				this.delete(vscode.Uri.from({ scheme: APL_SCHEME, path }));
			}
		}
	}

	// --- vscode.FileSystemProvider ---

	watch(): vscode.Disposable {
		return new vscode.Disposable(() => { /* nothing to watch */ });
	}

	stat(uri: vscode.Uri): vscode.FileStat {
		const doc = this._get(uri);
		return { type: vscode.FileType.File, ctime: doc.mtime, mtime: doc.mtime, size: Buffer.byteLength(doc.text) };
	}

	readFile(uri: vscode.Uri): Uint8Array {
		return Buffer.from(this._get(uri).text);
	}

	async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
		const doc = this._get(uri);
		// An editor set to UTF-8 with BOM sends the mark; it is no part of the text.
		const text = Buffer.from(content).toString().replace(/^\uFEFF/, '');
		await doc.save(text);
		doc.text = text;
		doc.mtime = Date.now();
		// VS Code sends breakpoints moved by edits to the debugger on this event, not before.
		this._changes.fire([{ type: vscode.FileChangeType.Changed, uri }]);
	}

	readDirectory(): [string, vscode.FileType][] { return []; }
	createDirectory(): void { throw vscode.FileSystemError.NoPermissions(); }
	rename(): void { throw vscode.FileSystemError.NoPermissions(); }

	private _get(uri: vscode.Uri): Doc {
		const doc = this._docs.get(uri.path);
		if (!doc) { throw vscode.FileSystemError.FileNotFound(uri); }
		return doc;
	}
}

export const aplDocuments = new AplDocuments();

/** The session segment of an apl: URI. */
export function sessionOf(uri: vscode.Uri): string {
	return uri.path.split('/')[1] ?? '';
}

/** The object's absolute name, for ⎕STOP from any namespace. */
export function nameOf(uri: vscode.Uri): string {
	const name = Path.posix.basename(uri.path, '.apl');
	return name.startsWith('⎕') ? name : `#.${name}`;
}

/**
 * What VS Code shows for a window: its file if it exists here (a read-only
 * window of a linked value has none, so the Link table is asked by the
 * object's name), else the apl: document of the session and object.
 */
export function windowUri(session: AplSession, win: OpenWindowMessage): vscode.Uri {
	const doc = AplDocuments.uri(session.name, objectName(session, win));
	const file = win.filename || (win.readOnly ? session.linkedFileFor(nameOf(doc)) : '') || '';
	return file && fs.existsSync(file) ? vscode.Uri.file(Path.resolve(file)) : doc;
}

/**
 * A window's object relative to #: the name the session qualified, else the
 * Link table's name for its file, else the local name.
 */
export function objectName(session: AplSession, win: OpenWindowMessage): string {
	if (win.qualifiedName) { return win.qualifiedName; }
	if (win.filename) {
		const file = normPath(Path.resolve(win.filename));
		const row = session.linkInfo.find(r => normPath(Path.resolve(r.filePath)) === file && r.aplName.split('.').pop() === win.name);
		if (row) { return row.aplName.replace(/^#\./, ''); }
	}
	return win.name;
}
