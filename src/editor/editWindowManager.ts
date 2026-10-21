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

const NOT_CONVERTED = 'The value cannot be edited as array notation';

interface Window {
	uri: vscode.Uri;
	tracer: boolean;
	/** A value in display form is read-only until its array notation arrives; a save waits for that. */
	editable: boolean;
	/** Documents the tracer showed before; the stack may still refer to them. */
	visited: vscode.Uri[];
}

/** A save waiting for its turn, then for its ReplySaveChanges. */
interface Save {
	text: string[];
	stop: number[];
	resolve: () => void;
	reject: (e: Error) => void;
}

/** A save waiting for an editable window for its document (opening or converting). */
interface Waiter {
	resolve: (token: number) => void;
	reject: (e: Error) => void;
	timer: ReturnType<typeof setTimeout>;
}

/**
 * The documents behind one session's windows. A window with a file VS Code
 * can open is that file, kept in step by Link; any other is an apl:
 * document whose saves go out as SaveChanges to its window, reopened if
 * gone, with its breakpoints as their stop lines. A document is dropped
 * once nothing refers to it, and all go when the session ends.
 */
export class EditWindowManager implements vscode.Disposable {

	private _session: AplSession;
	/** RIDE token → window. Several windows may show one document. */
	private _windows = new Map<number, Window>();
	/** Saves by token, the first in flight: a reply names only the window, so one goes out at a time. */
	private _saves = new Map<number, Save[]>();
	/** Saves waiting for an editable window for their document, by URI. */
	private _editableWaiters = new Map<string, Waiter[]>();
	/** Longest a save waits for its window to open and become editable. */
	public windowTimeoutMs = 5000;
	/** Tokens awaiting the array-notation UpdateWindow; the timer shows the display form if none comes. */
	private _pendingArrayNotation = new Map<number, ReturnType<typeof setTimeout>>();
	/** Longest a read-only value is given to convert to array notation before the save gives up. */
	public arrayNotationTimeoutMs = 1000;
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
			const queue = this._saves.get(args.win);
			const save = queue?.shift();
			if (!queue || !save) { return; }
			if (args.err) { save.reject(new Error(`The interpreter rejected the save (error ${args.err})`)); }
			else { save.resolve(); }
			if (queue.length) { this._sendSave(args.win, queue[0]); } else { this._saves.delete(args.win); }
		});

		this._onSession('stateChanged', (state: string) => {
			if (state !== 'disconnected') { return; }
			this._failSaves('Disconnected from the interpreter');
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
			// The array notation arrived: the window is now editable, and its saves can go out.
			clearTimeout(fallback);
			this._pendingArrayNotation.delete(args.token);
			aplDocuments.update(w.uri, text);
			w.editable = true;
			this._wakeWaiters(w.uri.toString(), args.token);
			this._showDoc(w.uri);
		} else if (!this._openDoc(w.uri)?.isDirty) {
			aplDocuments.update(w.uri, text);
		}
	}

	private _attach(args: OpenWindowMessage, visited: vscode.Uri[]): void {
		const uri = windowUri(this._session, args);
		const editable = !(uri.scheme === APL_SCHEME && args.readOnly === 1);
		this._windows.set(args.token, { uri, tracer: !!args.debugger, editable, visited });
		// A dirty editor keeps its edits, unless its document is gone: then the window brings it back.
		if (uri.scheme === APL_SCHEME && (!aplDocuments.has(uri) || !this._openDoc(uri)?.isDirty)) {
			aplDocuments.set(uri, (args.text || []).join('\n'), text => this._save(uri, text));
		}

		if (!editable) {
			// A value arrives in display form: ask for array notation and show the
			// editor on the UpdateWindow that brings it, or after a second as is
			// (a class instance cannot be converted; a ref comes back by value).
			// Saves wait for the editable form.
			this._pendingArrayNotation.set(args.token, setTimeout(() => {
				this._pendingArrayNotation.delete(args.token);
				this._failEditable(uri.toString(), NOT_CONVERTED);
				this._showDoc(uri);
			}, this.arrayNotationTimeoutMs));
			this._session.sendMessage('ShowAsArrayNotation', { win: args.token });
		} else {
			// The window is ready: any saves that asked for it go out now.
			this._wakeWaiters(uri.toString(), args.token);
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
		for (const s of this._saves.get(token) ?? []) { s.reject(new Error('The window was closed')); }
		this._saves.delete(token);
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

	/** Save an apl: document: SaveChanges once an editable window shows it, opening or converting as needed. */
	private _save(uri: vscode.Uri, text: string): Promise<void> {
		if (!this._session.isConnected) {
			return Promise.reject(new Error('Not connected to the interpreter'));
		}
		const save = { text: lines(text), stop: this._breakpointLines(uri) };
		return this._editableWindow(uri).then(token =>
			new Promise<void>((resolve, reject) => this._enqueue(token, { ...save, resolve, reject })));
	}

	/**
	 * The token of an editable window showing `uri`: at once if one does, else
	 * once the window asked for by name opens and (for a value) converts to
	 * array notation. Rejects if none becomes editable in time.
	 */
	private _editableWindow(uri: vscode.Uri): Promise<number> {
		const token = this._tokenFor(uri);
		if (token !== undefined && this._windows.get(token)?.editable) { return Promise.resolve(token); }
		if (token !== undefined && !this._pendingArrayNotation.has(token)) {
			return Promise.reject(new Error(NOT_CONVERTED));
		}
		const key = uri.toString();
		return new Promise<number>((resolve, reject) => {
			const timer = setTimeout(() => {
				const rest = (this._editableWaiters.get(key) ?? []).filter(w => w !== waiter);
				if (rest.length) { this._editableWaiters.set(key, rest); } else { this._editableWaiters.delete(key); }
				reject(new Error('No window opened for the object in time'));
			}, this.windowTimeoutMs);
			const waiter: Waiter = { resolve, reject, timer };
			const list = this._editableWaiters.get(key);
			if (list) { list.push(waiter); return; }
			this._editableWaiters.set(key, [waiter]);
			// No window at all: ask for one; a read-only window is already converting.
			if (token === undefined) { this.editDefinition(nameOf(uri)); }
		});
	}

	/** An editable window for `key` opened or converted: its saves go out on it. */
	private _wakeWaiters(key: string, token: number): void {
		const list = this._editableWaiters.get(key);
		if (!list) { return; }
		this._editableWaiters.delete(key);
		for (const w of list) { clearTimeout(w.timer); w.resolve(token); }
	}

	private _failEditable(key: string, why: string): void {
		const list = this._editableWaiters.get(key);
		if (!list) { return; }
		this._editableWaiters.delete(key);
		for (const w of list) { clearTimeout(w.timer); w.reject(new Error(why)); }
	}

	/** The first save on a window goes out now; the rest follow the replies. */
	private _enqueue(token: number, save: Save): void {
		const queue = this._saves.get(token);
		if (queue) { queue.push(save); return; }
		this._saves.set(token, [save]);
		this._sendSave(token, save);
	}

	private _sendSave(token: number, save: Save): void {
		this._session.sendMessage('SaveChanges', { win: token, text: save.text, stop: save.stop, trace: [], monitor: [] });
	}

	/** Fail every save still waiting, in flight or for its window. */
	private _failSaves(why: string): void {
		for (const queue of this._saves.values()) {
			for (const s of queue) { s.reject(new Error(why)); }
		}
		this._saves.clear();
		for (const key of [...this._editableWaiters.keys()]) { this._failEditable(key, why); }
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
		this._failSaves('The session was closed');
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
