import * as vscode from 'vscode';
import type { AplSession } from '../session/aplSession';
import type { CloseWindowMessage, GotoWindowMessage, OpenWindowMessage, ReplySaveChangesMessage } from '../session/rideMessages';
import { APL_SCHEME, aplDocuments, nameOf, sessionOf, windowUri } from './aplDocuments';
import { setStopsStatement } from '../session/linkBreakpoints';

/** Editor text as RIDE lines: no trailing empty line. */
function lines(text: string): string[] {
	const out = text.split(/\r?\n/);
	if (out[out.length - 1] === '') { out.pop(); }
	return out;
}

interface Window {
	uri: vscode.Uri;
	tracer: boolean;
	/** Documents the tracer showed before; the stack may still refer to them. */
	visited: vscode.Uri[];
}

/**
 * The documents behind one session's windows. A window with a file VS Code
 * can open is that file, kept in step by Link; any other is an apl:
 * document whose saves go out as SaveChanges, or ⎕FIX once the window is
 * gone, with its breakpoints as their stop lines. A document is dropped
 * once nothing refers to it, and all go when the session ends.
 */
export class EditWindowManager implements vscode.Disposable {

	private _session: AplSession;
	/** RIDE token → window. Several windows may show one document. */
	private _windows = new Map<number, Window>();
	/** Saves waiting for ReplySaveChanges, by token. */
	private _pendingSaves = new Map<number, { resolve: () => void; reject: (e: Error) => void }>();
	/** Tokens awaiting the array-notation UpdateWindow; the timer shows the display form if none comes. */
	private _pendingArrayNotation = new Map<number, ReturnType<typeof setTimeout>>();
	/** Documents whose breakpoints changed and whose stops are still to send, by URI. */
	private _stopsDue = new Map<string, vscode.Uri>();

	private _disposables: vscode.Disposable[] = [];
	private _sessionListeners: Array<{ event: string; fn: (...args: any[]) => void }> = [];

	constructor(session: AplSession) {
		this._session = session;
		this._setupListeners();
	}

	private _onSession(event: string, fn: (...args: any[]) => void): void {
		this._session.on(event, fn);
		this._sessionListeners.push({ event, fn });
	}

	private _setupListeners(): void {
		this._onSession('openWindow', (args: OpenWindowMessage) => this.openWindow(args));
		this._onSession('gotoWindow', (args: GotoWindowMessage) => this.gotoWindow(args.win));
		this._onSession('updateWindow', (args: OpenWindowMessage) => this.updateWindow(args));
		this._onSession('closeWindow', (args: CloseWindowMessage) => this.closeWindow(args.win));

		this._onSession('replySaveChanges', (args: ReplySaveChangesMessage) => {
			const pending = this._pendingSaves.get(args.win);
			if (!pending) { return; }
			this._pendingSaves.delete(args.win);
			if (args.err) { pending.reject(new Error(`The interpreter rejected the save (error ${args.err})`)); }
			else { pending.resolve(); }
		});

		this._onSession('stateChanged', (state: string) => {
			if (state !== 'disconnected') { return; }
			for (const p of this._pendingSaves.values()) { p.reject(new Error('Disconnected from the interpreter')); }
			this._pendingSaves.clear();
			for (const token of [...this._windows.keys()]) { this._forget(token); }
			aplDocuments.clear(this._session.name);
		});
		// The interpreter closes the windows; the documents and their breakpoints go now.
		this._onSession('workspaceReplaced', () => aplDocuments.clear(this._session.name));
		this._onSession('debuggerDetached', () => this._sendStops());

		this._disposables.push(
			vscode.debug.onDidChangeBreakpoints(e => this._onBreakpointsChanged(e)),
			vscode.window.tabGroups.onDidChangeTabs(event => {
				for (const tab of event.closed) {
					if (tab.input instanceof vscode.TabInputText) { this._handleTabClosed(tab.input.uri); }
				}
			}),
		);
	}

	/** Ask the interpreter to open a definition; it replies with OpenWindow. */
	public editDefinition(name: string): void {
		this._session.sendMessage('Edit', { win: 0, pos: 0, text: name });
	}

	// --- Windows ---

	/** Show the window's document, creating or refreshing an apl: one. */
	public openWindow(args: OpenWindowMessage): void {
		this._attach(args, []);
	}

	public gotoWindow(win: number): void {
		const uri = this._windows.get(win)?.uri;
		if (uri) { this._showDoc(uri); }
	}

	/**
	 * New text from the interpreter. An update naming another object (the
	 * tracer moved) shows that object's document and keeps the old one for
	 * the stack; otherwise a clean apl: document takes the text.
	 */
	public updateWindow(args: OpenWindowMessage): void {
		const w = this._windows.get(args.token);
		if (!w) { return; }
		const next = windowUri(this._session, args);
		if (next.toString() !== w.uri.toString()) {
			// The documents shown before, each once, without the one shown now.
			const visited = new Map<string, vscode.Uri>([...w.visited, w.uri].map(u => [u.toString(), u]));
			visited.delete(next.toString());
			this._attach(args, [...visited.values()]);
			return;
		}
		// Link writes files itself; a non-APLAN variable's update would be its display form.
		if (w.uri.scheme !== APL_SCHEME) { return; }

		const text = (args.text || []).join('\n');
		const fallback = this._pendingArrayNotation.get(args.token);
		if (fallback) {
			clearTimeout(fallback);
			this._pendingArrayNotation.delete(args.token);
			aplDocuments.update(w.uri, text);
			this._showDoc(w.uri);
		} else if (!this._openDoc(w.uri)?.isDirty) {
			aplDocuments.update(w.uri, text);
		}
	}

	private _attach(args: OpenWindowMessage, visited: vscode.Uri[]): void {
		const uri = windowUri(this._session, args);
		this._windows.set(args.token, { uri, tracer: !!args.debugger, visited });
		// A dirty editor keeps its edits, unless its document is gone: then the window brings it back.
		if (uri.scheme === APL_SCHEME && (!aplDocuments.has(uri) || !this._openDoc(uri)?.isDirty)) {
			aplDocuments.set(uri, (args.text || []).join('\n'), text => this._save(uri, text));
		}

		// A value arrives in display form: ask for array notation and show the
		// editor on the UpdateWindow that brings it, or after 1 s as is (refs
		// cannot be converted).
		if (uri.scheme === APL_SCHEME && args.readOnly === 1) {
			this._pendingArrayNotation.set(args.token, setTimeout(() => {
				this._pendingArrayNotation.delete(args.token);
				this._showDoc(uri);
			}, 1000));
			this._session.sendMessage('ShowAsArrayNotation', { win: args.token });
		} else {
			this._showDoc(uri);
		}
	}

	/** The interpreter closed a window: its apl: tabs go too unless another window shows them. */
	public closeWindow(win: number): void {
		const w = this._windows.get(win);
		if (!w) { return; }
		this._forget(win);
		for (const uri of [w.uri, ...w.visited]) {
			if (uri.scheme === APL_SCHEME && !this._referenced(uri)) {
				this._closeTabs(uri);
				this._dropIfUnused(uri);
			}
		}
	}

	/** A tab closed: close its edit windows in the interpreter, unless another tab shows it; a tracer window stays. */
	private _handleTabClosed(uri: vscode.Uri): void {
		if (this._shown(uri)) { return; }
		for (const [token, w] of this._windows) {
			if (w.uri.toString() === uri.toString() && !w.tracer) {
				this._session.sendMessage('CloseWindow', { win: token });
				this._forget(token);
			}
		}
		this._dropIfUnused(uri);
	}

	/** Drop one of our apl: documents once no window, tab or breakpoint refers to it. */
	private _dropIfUnused(uri: vscode.Uri): void {
		if (!this._mine(uri) || this._referenced(uri) || this._hasBreakpoints(uri) || this._shown(uri)) { return; }
		aplDocuments.delete(uri);
	}

	private _shown(uri: vscode.Uri): boolean {
		const key = uri.toString();
		return vscode.window.tabGroups.all.some(g => g.tabs.some(
			t => t.input instanceof vscode.TabInputText && t.input.uri.toString() === key));
	}

	/** Tab and breakpoint events are global; we act only on our own apl: documents. */
	private _mine(uri: vscode.Uri): boolean {
		return uri.scheme === APL_SCHEME && sessionOf(uri) === this._session.name;
	}

	private _hasBreakpoints(uri: vscode.Uri): boolean {
		const key = uri.toString();
		return vscode.debug.breakpoints.some(bp => bp instanceof vscode.SourceBreakpoint && bp.location.uri.toString() === key);
	}

	private _forget(token: number): void {
		this._windows.delete(token);
		const timer = this._pendingArrayNotation.get(token);
		if (timer) { clearTimeout(timer); this._pendingArrayNotation.delete(token); }
		this._pendingSaves.get(token)?.reject(new Error('The window was closed'));
		this._pendingSaves.delete(token);
	}

	/** The most recent window showing `uri` now, if any. */
	private _tokenFor(uri: vscode.Uri): number | undefined {
		const key = uri.toString();
		return [...this._windows].filter(([, w]) => w.uri.toString() === key).pop()?.[0];
	}

	/** Whether a window shows `uri`, or showed it before moving on. */
	private _referenced(uri: vscode.Uri): boolean {
		const key = uri.toString();
		return [...this._windows.values()].some(w => [w.uri, ...w.visited].some(u => u.toString() === key));
	}

	private _openDoc(uri: vscode.Uri): vscode.TextDocument | undefined {
		return vscode.workspace.textDocuments.find(d => d.uri.toString() === uri.toString());
	}

	private async _showDoc(uri: vscode.Uri): Promise<void> {
		try {
			const doc = await vscode.workspace.openTextDocument(uri);
			await vscode.window.showTextDocument(doc, { preview: false });
		} catch { /* gone in the meantime */ }
	}

	/** Close every tab showing `uri`; a dirty one asks the user first. */
	private _closeTabs(uri: vscode.Uri): void {
		const key = uri.toString();
		for (const group of vscode.window.tabGroups.all) {
			for (const tab of group.tabs) {
				if (tab.input instanceof vscode.TabInputText && tab.input.uri.toString() === key) {
					vscode.window.tabGroups.close(tab);
				}
			}
		}
	}

	// --- Saves and breakpoints ---

	/** Save an apl: document: SaveChanges to its window, or ⎕FIX once the window is gone. */
	private _save(uri: vscode.Uri, text: string): Promise<void> {
		if (!this._session.isConnected) {
			return Promise.reject(new Error('Not connected to the interpreter'));
		}
		const token = this._tokenFor(uri);
		if (token === undefined) {
			this._session.execute(`2 ⎕FIX ${lines(text).map(l => `'${l.replace(/'/g, "''")}'`).join(' ')}`);
			return Promise.resolve();
		}
		this._session.sendMessage('SaveChanges', {
			win: token, text: lines(text), stop: this._breakpointLines(uri), trace: [], monitor: [],
		});
		this._pendingSaves.get(token)?.reject(new Error('Superseded by a later save'));
		return new Promise((resolve, reject) => this._pendingSaves.set(token, { resolve, reject }));
	}

	private _breakpointLines(uri: vscode.Uri): number[] {
		const key = uri.toString();
		return vscode.debug.breakpoints
			.filter((bp): bp is vscode.SourceBreakpoint =>
				bp instanceof vscode.SourceBreakpoint && bp.enabled && bp.location.uri.toString() === key)
			.map(bp => bp.location.range.start.line);
	}

	/**
	 * A breakpoint toggled in a clean apl: document goes to the interpreter by
	 * name: re-fixing the document's text could undo a later change to the
	 * object. A dirty one's lines are not the object's yet, so its stops go
	 * with its save.
	 */
	private _onBreakpointsChanged(e: vscode.BreakpointsChangeEvent): void {
		for (const bp of [...e.added, ...e.removed, ...e.changed]) {
			if (bp instanceof vscode.SourceBreakpoint && this._mine(bp.location.uri)) {
				this._stopsDue.set(bp.location.uri.toString(), bp.location.uri);
			}
		}
		this._sendStops();
	}

	/** Not while a debugger holds the session, but once it lets go: one that runs without debugging never set them. */
	private _sendStops(): void {
		if (this._session.hasDebugHandler) { return; }
		for (const uri of this._stopsDue.values()) {
			// Breakpoints VS Code dropped with a deleted document: nothing to send.
			if (!aplDocuments.has(uri) || this._openDoc(uri)?.isDirty) { continue; }
			this._session.execute(setStopsStatement(nameOf(uri), this._breakpointLines(uri)));
			this._dropIfUnused(uri);
		}
		this._stopsDue.clear();
	}

	// --- Lifecycle ---

	public dispose(): void {
		for (const [token, w] of this._windows) {
			if (!w.tracer && this._session.isConnected) { this._session.sendMessage('CloseWindow', { win: token }); }
			this._forget(token);
		}
		aplDocuments.clear(this._session.name);

		for (const { event, fn } of this._sessionListeners) {
			this._session.removeListener(event, fn);
		}
		this._sessionListeners = [];

		this._disposables.forEach(d => d.dispose());
		this._disposables = [];
	}
}
