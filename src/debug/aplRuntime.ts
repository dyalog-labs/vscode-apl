/*---------------------------------------------------------
 * Copyright (C) Tiamatica, martanit. All rights reserved.
 *--------------------------------------------------------*/

import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as Path from 'path';
import type { AplSession } from '../session/aplSession';
import * as vscode from 'vscode';
import { mapBreakpointsToStops, setStopsStatement } from '../session/linkBreakpoints';
import { APL_SCHEME, aplDocuments, nameOf, objectName, sessionOf, windowUri } from '../editor/aplDocuments';
import { normPath, PendingRequest, PendingRequests } from '../utils';
import type {
	AppendSessionOutputMessage, CloseWindowMessage, DisconnectMessage, EchoInputMessage,
	GetHelpInformationMessage, GotoWindowMessage, HadErrorMessage, IdentifyMessage,
	InterpreterStatusMessage, InternalErrorMessage, NotificationMessage, OpenWindowMessage,
	ReplyGetAutocompleteMessage, ReplyGetHelpInformationMessage,
	ReplyGetLogMessage, ReplyGetSIStackMessage, ReplySaveChangesMessage,
	ReplyTreeListMessage, RideMessage, SetHighlightLineMessage, SetPromptTypeMessage,
	ShowHTMLMessage, StatusOutputMessage, SysErrorMessage,
	TaskDialogMessage, UnknownCommandMessage, UpdateDisplayNameMessage, ValueTipMessage,
	WindowTypeChangedMessage,
} from '../session/rideMessages';

/**
 * Parse a stack frame description in `name[line]` format.
 * Returns the function name and line offset within the function.
 */
export function parseStackDescription(description: string): { name: string; lineOffset: number } {
	const m = /(.*)\[(\d+)\]/.exec(description);
	if (!m) {
		return { name: description || '', lineOffset: 0 };
	}
	return { name: m[1], lineOffset: +m[2] };
}

export interface FileAccessor {
	isWindows: boolean;
	checkExists(filePath: string, timeout: number): Promise<boolean>;
	deleteFile(path: string): Promise<void>;
	readFile(path: string): Promise<Uint8Array>;
	writeFile(path: string, contents: Uint8Array): Promise<void>;
}

export interface IAplBreakpoint {
	id: number;
	line: number;
	verified: boolean;
}

interface IStepInTargets {
	id: number;
	label: string;
}

interface IStackFrame {
	index: number;
	name: string;
	file: string;
	line: number;
	column?: number;
}

interface IStack {
	count: number;
	frames: IStackFrame[];
}

/**
 * APL runtime with minimal debugger functionality.
 */
export class AplRuntime extends EventEmitter {

	// the initial file we are debugging
	private _sourceFile: string = '';
	public get sourceFile() {
		return this._sourceFile;
	}
	
	// the current interpreterStatus
	private _status?: InterpreterStatusMessage;
	public get status(): InterpreterStatusMessage | undefined {
		return this._status;
	}

	// maps from sourceFile to array of APL breakpoints
	private _breakPoints = new Map<string, IAplBreakpoint[]>();

	// since we want to send breakpoint events, we will assign an id to every event
	// so that the frontend can match events with breakpoints.
	private _breakpointId = 1;

	private _breakAddresses = new Set<string>();

	private _noDebug = false;
	private _trace = false;
	private _folder = '.';

	private _session?: AplSession;
	private _autoDebug = false;  // True when debug session was auto-started on error
	/** Each window's source: a file path or an apl: URI. */
	private _sources = new Map<number, string>();
	/** Sources by object name, kept after the window moves on. */
	private _sourcesByName = new Map<string, string>();

	private _winId = 0; // current window id
	public get winId(): number { return this._winId; }
	public get currentWindow(): OpenWindowMessage | undefined { return this._windows[this._winId]; }

	private _executeText = '';
	private _echoReceived = new PendingRequest<void>();
	private _execTimeoutMs = 10000;
	private _windows: OpenWindowMessage[] = [];


	constructor(private _fileAccessor: FileAccessor) {
		super();
	}

	/**
	 * Attach to an existing AplSession (REPL) instead of spawning new interpreter.
	 * This allows debugging within the same Dyalog session as the REPL.
	 */
	public async attachToSession(session: AplSession, program: string, folder: string, stopOnEntry: boolean, noDebug: boolean): Promise<void> {
		this._session = session;
		this._noDebug = noDebug;
		this._sourceFile = program;
		this._folder = folder;
		this._trace = stopOnEntry;

		// Register as the debug message handler
		session.setDebugHandler((command, args) => {
			this.handleMessage([command, args] as RideMessage);
		});

		// Refresh link info — REPL activity since the last load may have ⎕FIX'd
		// or re-Linked things. Matches the pre-consolidation behaviour where
		// the runtime always re-fetched on attach.
		await session.refreshLinkInfo(this._folder);

		// Debugging a file requires Link — without it there's no mapping
		// between file lines and APL functions for breakpoints and source
		// navigation.  REPL tracing (Ctrl+Enter) works without Link since
		// the function just needs to exist in the workspace.
		if (this._sourceFile && session.linkInfo.length === 0) {
			this.detachFromSession();
			throw new Error('Link is not active. Please link your workspace to debug files.');
		}

		// ⎕FIX the file to ensure the latest save is loaded (Link may lag)
		if (this._sourceFile) {
			await this.exec(0, `name←⊃2 ⎕FIX 'file://${this._sourceFile}'`, 1);
		}

		// Set breakpoints AFTER ⎕FIX (⎕FIX clears stops on the function)
		await this.initialiseBreakpoints();

		if (this._sourceFile) {
			if (this._trace) {
				// stopOnEntry: add line 1 to existing stops and execute.
				// (1,⎕STOP name) preserves breakpoints set by initialiseBreakpoints.
				// Don't await — the interpreter suspends at the first stop.
				this.exec(0, '{}(1,⎕STOP name)⎕STOP name ⋄ ⍎name').catch(e => {
					this.log(`stopOnEntry exec failed: ${e?.message ?? e}`);
				});
			} else {
				await this.exec(0, '⍎name', 1);
			}
		}
	}

	/**
	 * Detach from the shared session (called when debug session ends).
	 */
	public detachFromSession(): void {
		if (this._session) {
			this._session.clearDebugHandler();
			this._session = undefined;
		}
		this._autoDebug = false;
	}

	/**
	 * Attach to an AplSession that is already in a suspended state due to an untrapped error.
	 * Registers as the debug handler, gets link info, then replays buffered messages
	 * so the debugger renders the suspended state.
	 */
	public async attachToSuspendedSession(session: AplSession, folder: string): Promise<void> {
		this._session = session;
		this._noDebug = false;
		this._sourceFile = '';
		this._folder = folder;
		this._trace = false;

		this.log(`attachToSuspendedSession: isSuspended=${session.isSuspended}, pendingCount=${session.pendingDebugMessageCount}`);

		// Register as the debug message handler
		session.setDebugHandler((command, args) => {
			this.handleMessage([command, args] as RideMessage);
		});

		// Check if still suspended (user might have resolved it already)
		if (!session.isSuspended) {
			this.log('attachToSuspendedSession: no longer suspended, aborting');
			this.detachFromSession();
			this.sendEvent('end');
			return;
		}

		// Get link info from existing session (interpreter can execute while suspended).
		// Refresh: the suspended interpreter may have ⎕FIX'd things since the last load.
		this.log('attachToSuspendedSession: refreshing link info...');
		await session.refreshLinkInfo(this._folder);

		this.log(`attachToSuspendedSession: replaying ${session.pendingDebugMessageCount} buffered messages`);
		// Replay the buffered messages (OpenWindow, HadError, SetHighlightLine)
		// This triggers openWindow() -> sets _winId, setHighlightLine() -> emits stopOnStep
		session.replayPendingMessages();
		this.log(`attachToSuspendedSession: done, _winId=${this._winId}`);

		// Only now: the link query above brings statuses before any tracer is known.
		this._autoDebug = true;
	}

	private async initialiseBreakpoints() {
		for (const [filePath, bps] of this._breakPoints) {
			await this.setBreakPointOnFile(bps, filePath);
		}
	}

	/**
	 * Stop debug session.
	 */
	public terminate(): void {
		this._autoDebug = false;
		this.detachFromSession();
	}

	private err(e: Error | string): void {
		console.error(e);
	}

	private log(msg: String): void {
		console.log(msg);
	}

	private handleMessage(rideMessage: RideMessage) {
		switch (rideMessage[0]) {
			case 'AppendSessionOutput': this.appendSessionOutput(rideMessage[1] as AppendSessionOutputMessage); break;
			case 'CloseWindow': this.closeWindow(rideMessage[1] as CloseWindowMessage); break;
			case 'Disconnect': this.disconnect(rideMessage[1] as DisconnectMessage); break;
			case 'EchoInput': this.echoInput(rideMessage[1] as EchoInputMessage); break;
			case 'GotoWindow': break;  // shown by the EditWindowManager
			case 'HadError': this.hadError(rideMessage[1] as HadErrorMessage); break;
			case 'Identify': this.identify(rideMessage[1] as IdentifyMessage); break;
			case 'InternalError': this.internalError(rideMessage[1] as InternalErrorMessage); break;
			case 'InterpreterStatus': this.interpreterStatus(rideMessage[1] as InterpreterStatusMessage); break;
			case 'InvalidSyntax': this.invalidSyntax(); break;
			case 'NotificationMessage': this.notificationMessage(rideMessage[1] as NotificationMessage); break;
			case 'OpenWindow': this.updateWindow(rideMessage[1] as OpenWindowMessage); break;
			case 'ReplyGetAutocomplete': this.replyGetAutocomplete(rideMessage[1] as ReplyGetAutocompleteMessage); break;
			case 'ReplyGetHelpInformation': this.replyGetHelpInformation(rideMessage[1] as ReplyGetHelpInformationMessage); break;
			case 'ReplyGetLog': this.replyGetLog(rideMessage[1] as ReplyGetLogMessage); break;
			case 'ReplyGetSIStack': this.replyGetSIStack(rideMessage[1] as ReplyGetSIStackMessage); break;
			case 'ReplySaveChanges': this.replySaveChanges(rideMessage[1] as ReplySaveChangesMessage); break;
			case 'ReplyTreeList': this.replyTreeList(rideMessage[1] as ReplyTreeListMessage); break;
			case 'ShowHTML': this.showHTML(rideMessage[1] as ShowHTMLMessage); break;
			case 'SetHighlightLine': this.setHighlightLine(rideMessage[1] as SetHighlightLineMessage); break;
			case 'SetPromptType': this.setPromptType(rideMessage[1] as SetPromptTypeMessage); break;
			case 'StatusOutput': this.statusOutput(rideMessage[1] as StatusOutputMessage); break;
			case 'SysError': this.sysError(rideMessage[1] as SysErrorMessage); break;
			case 'TaskDialog': this.taskDialog(rideMessage[1] as TaskDialogMessage); break;
			case 'UnknownCommand': this.unknownCommand(rideMessage[1] as UnknownCommandMessage); break;
			case 'UpdateDisplayName': this.updateDisplayName(rideMessage[1] as UpdateDisplayNameMessage); break;
			case 'UpdateWindow': this.updateWindow(rideMessage[1] as OpenWindowMessage); break;
			case 'ValueTip': this.valueTip(rideMessage[1] as ValueTipMessage); break;
			case 'WindowTypeChanged': this.windowTypeChanged(rideMessage[1] as WindowTypeChangedMessage); break;
			// RIDE editor features this extension does not implement; ignored
			// rather than answered with UnknownCommand.
			case 'OptionsDialog':
			case 'ReplyClearTraceStopMonitor':
			case 'ReplyFormatCode':
			case 'ReplyGetConfiguration':
			case 'ReplyGetLanguageBar':
			case 'ReplyGetSyntaxInformation':
			case 'ReplyGetThreads':
			case 'StringDialog':
				break;
			default: this.send('UnknownCommand', { name: rideMessage[0] });
		}
	}

	private add(text: string) {
		this.sendEvent('output', text, this._sourceFile, 'stdout');
	}

	private send(command: string, args: object): void {
		if (this._session) {
			this._session.sendMessage(command, args);
		}
	}

	private async exec(trace: number, expression: string, awaitEcho?: number) {
		const text = `${expression}\n`;
		this._executeText = text;
		const echoPromise = awaitEcho ? this._echoReceived.create(this._execTimeoutMs) : undefined;
		this.send('Execute', { trace, text });
		if (echoPromise) {
			await echoPromise;
		}
	}

	// RIDE protocol message handlers
	private appendSessionOutput(x: AppendSessionOutputMessage) {
		this.add(x.result);
	}

	private identify(x: IdentifyMessage) {
	}

	private invalidSyntax() {
		this.err('Invalid syntax.');
	}

	private disconnect(x: DisconnectMessage) {
		this.log('Interpreter disconnected: ' + x.message);
		this.sendEvent('end');
	}

	private sysError(x: SysErrorMessage) {
		this.err('SysError: ' + x.text);
		this.sendEvent('end');
	}

	private internalError(x: InternalErrorMessage) {
		this.err(`An error (${x.error}) occurred processing ${x.message}`);
	}
	private notificationMessage(x: NotificationMessage) {
		// this.alert(x.message, 'Notification'); 
	}

	private updateDisplayName(x: UpdateDisplayNameMessage) {
		// this.wsid = x.displayName;
		// this.updTitle();
		// this.wse && this.wse.refresh();
	}

	private echoInput(x: EchoInputMessage) {
		if (x.input === this._executeText) {
			this._echoReceived.resolve(undefined);
		}
	}

	private setPromptType(x: SetPromptTypeMessage) {
	}

	private _hadError = 0;
	private _lastError: { dmx: number; error: number } | undefined;
	public get lastError() { return this._lastError; }
	private hadError(x: HadErrorMessage) {
		this._hadError = x.error;
		this._lastError = { dmx: x.dmx, error: x.error };
	}

	private windowTypeChanged(x: WindowTypeChangedMessage) {
		// return ide.wins[x.win].setTC(x.tracer); 
	}
	
	private replyGetAutocomplete(x: ReplyGetAutocompleteMessage) {
		this._autocompletion.resolve({ options: x.options, skip: x.skip });
	}

	private replyGetHelpInformation(x: ReplyGetHelpInformationMessage) {
		this.sendEvent("openHelp", x);
	}

	private valueTip(x: ValueTipMessage) {
		this.log('getValueTip');
		this._valueTip.resolve(x.token, x);
	}
	private setHighlightLine(x: SetHighlightLineMessage) {
		if (this._windows[x.win]) {
			this._windows[x.win].currentRow = x.line;
		}
		if (this._hadError === 1001) {
			this.sendEvent('stopOnBreakpoint');
			this._hadError = 0;
		} else {
			this.sendEvent('stopOnStep');
		}
	}
	private replySaveChanges(x: ReplySaveChangesMessage) {
		if (x.err) {
			this.log(`SaveChanges failed for win ${x.win}: error ${x.err}`);
		} else {
			this.log(`SaveChanges succeeded for win ${x.win}`);
		}
	}
	private closeWindow(x: CloseWindowMessage) {
		const w = this._windows[x.win];
		if (!w) { return; }
		delete this._windows[x.win];
		this._sources.delete(x.win);
		// Only a tracer closing means the program runs on; the adapter reports it as continued.
		if (w.debugger) { this.sendEvent('closeWindow', x); }
	}

	private _hasOpenTracer(): boolean {
		return Object.values(this._windows).some(w => w.debugger);
	}


	/**
	 * The manager shows windows; here they are sources for frames and breakpoints.
	 * The tracer reuses its token when it moves to another function. Only a tracer
	 * becomes the one Continue and the steps act on, never an edit window.
	 */
	private updateWindow(x: OpenWindowMessage) {
		if (!this._session) return;
		this._windows[x.token] = x;
		if (x.debugger) { this._winId = x.token; }
		const uri = windowUri(this._session, x);
		const source = uri.scheme === APL_SCHEME ? uri.toString() : uri.fsPath;
		this._sourcesByName.set(objectName(this._session, x), source);
		if (source === this._sources.get(x.token)) { return; }
		this._sources.set(x.token, source);
		if (uri.scheme === APL_SCHEME) {
			// The document's breakpoints win over the window's stops.
			const bps = this._breakPoints.get(normPath(source));
			if (bps?.length) { this.setStops(source, bps); }
		}
		this.verifyBreakpoints(source, x.stop);
	}

	/**
	 * Stops on an apl: document go silently to each of its windows. A tracer
	 * applies them at once, an edit window only on its next save, so without a
	 * tracer they also go by name. Another session's documents are not ours.
	 */
	private async setStops(source: string, bps: IAplBreakpoint[]): Promise<void> {
		if (sessionOf(vscode.Uri.parse(source)) !== this._session?.name) { return; }
		const lines = bps.map(bp => bp.line);
		const tokens = [...this._sources].filter(([, s]) => s === source).map(([token]) => token);
		for (const token of tokens) {
			this.send('SetLineAttributes', { win: token, stop: lines, trace: [], monitor: [] });
		}
		if (!tokens.some(token => this._windows[token]?.debugger)) {
			await this.exec(0, setStopsStatement(nameOf(vscode.Uri.parse(source)), lines));
		}
		for (const bp of bps) {
			bp.verified = true;
			this.sendEvent('breakpointValidated', bp);
		}
	}
	private showHTML(x: ShowHTMLMessage) {
		this.sendEvent('openWebview', x);
	}
	private taskDialog(x: TaskDialogMessage) {
		this.sendEvent('taskDialog', x);
	}
	private replyGetSIStack(x: ReplyGetSIStackMessage) {
		this.log('getSIStack');
		const frames: IStackFrame[] = x.stack.map((s, i) => {
			const { name, lineOffset } = parseStackDescription(s.description);
			// A frame's name is qualified, as are windows; a method shows in its class script: #.C.foo in C.
			// A document that went with its windows is no source any more.
			const path = name.replace(/^#\./, '').split('.');
			let known: string | undefined;
			for (let n = path.length; n > 0 && !known; n--) {
				const source = this._sourcesByName.get(path.slice(0, n).join('.'));
				if (source && (!source.startsWith(`${APL_SCHEME}:`) || aplDocuments.has(vscode.Uri.parse(source)))) { known = source; }
			}
			return {
				index: i,
				name,
				file: known || s.filename || this._session?.linkedFileFor(name) || '',
				line: s.fileline + lineOffset,
			};
		});
		this._siStack.resolve({
			frames,
			count: x.stack.length
		});
	}
	private interpreterStatus(x: InterpreterStatusMessage) {
		this.sendEvent('dyalogStatus', x);
		this.endAutoDebugIfDone();
	}

	/**
	 * An auto-debug session ends once the interpreter is back at the prompt
	 * with no tracer open. Checked on a status, not on CloseWindow: Continue
	 * closes the tracer before it reaches the next stop.
	 */
	private endAutoDebugIfDone(): void {
		if (this._autoDebug && !this._hasOpenTracer() && this._session?.state !== 'busy') {
			this._autoDebug = false;
			this.sendEvent('end');
		}
	}
	private replyTreeList(x: ReplyTreeListMessage) {
		this._treelist.resolve(x.nodeId, x);
	}
	private statusOutput(x: StatusOutputMessage) {
		this.sendEvent('output', x.text, undefined, 'stderr');
	}
	private replyGetLog(x: ReplyGetLogMessage) {
		this.add(x.result.join('\n'));
	}
	private unknownCommand(x: UnknownCommandMessage) {
	}

	/**
	 * Execute expression
	 */
	public execute(expr: string) {
		this.exec(0, expr);
	}

	/**
	 * Execute expression with tracing enabled (for stepping through)
	 */
	public executeWithTrace(expr: string) {
		this.exec(1, expr);
	}

	private _autocompletion = new PendingRequest<{ options: string[]; skip: number }>();
	/**
	 * Get autocomplete
	 */
	public getAutocomplete(line: string, pos: number, token: number): Promise<{ options: string[]; skip: number }> {
		const promise = this._autocompletion.create();
		this.send('GetAutocomplete', { line, pos, token });
		return promise;
	}

	private _siStack = new PendingRequest<IStack>();
	/**
	 * Get stack
	 */
	public getSIStack(): Promise<IStack> {
		if (this._siStack.pending) {
			return this._siStack.promise!;
		}
		const promise = this._siStack.create();
		this.send('GetSIStack', {});
		return promise;
	}

	/**
	 * Trace backward
	 */
	 public traceBackward() {
		this.send('TraceBackward', { win: this._winId });
	}

	/**
	 * Trace forward
	 */
	 public traceForward() {
		this.send('TraceForward', { win: this._winId });
	}

	/**
	 * Cutback
	 */
	public cutback() {
		this.send('Cutback', { win: this._winId });
	}

	/**
	 * Step Over
	 */
	public stepOver() {
		this.send('RunCurrentLine', { win: this._winId });
	}

	/**
	 * Reply to TaskDialog
	 */
	public replyTaskDialog(index: number, token: number) {
		this.send('ReplyTaskDialog', { index, token });
	}

	/**
	 * Continue execution to the end/beginning.
	 */
	public continue() {
		this.send('Continue', { win: this._winId });
	}

	/**
	 * Step to the next/previous line.
	 */
	public step() {
		this.send('RunCurrentLine', { win: this._winId });
	}

	/**
	 * Step into
	 */
	public stepIn(targetId: number | undefined) {
		this.send('StepInto', { win: this._winId });
	}
	
	/**
	 * Request resume execution of the current function, but stop on the next line of the calling function.
	 */
	public stepOut() {
		this.send('ContinueTrace', { win: this._winId });
	}

	/**
	 * Sync file changes to any open tracer window for that file.
	 * Sends SaveChanges via RIDE protocol to update the suspended function
	 * in the interpreter, enabling "edit and continue" during debugging.
	 */
	public syncFileToTracer(filePath: string): void {
		const normalizedPath = normPath(Path.resolve(filePath));

		for (const token of Object.keys(this._windows)) {
			const win = this._windows[+token];
			const source = this._sources.get(+token);
			if (!win || !source || normPath(source) !== normalizedPath) continue;

			try {
				let content = fs.readFileSync(filePath, 'utf-8');
				// Strip BOM if present
				if (content.charCodeAt(0) === 0xFEFF) {
					content = content.slice(1);
				}
				const lines = content.split(/\r?\n/);
				// Remove trailing empty line from final newline
				if (lines.length > 0 && lines[lines.length - 1] === '') {
					lines.pop();
				}

				let text: string[];
				const hasNabla = lines.some(l => /^\s*∇/.test(l));

				if (!hasNabla) {
					// Single-function file (.aplf) - entire file is the function
					text = lines;
				} else {
					// Multi-function file (.apln, .aplc) - extract function between ∇ boundaries
					let startIdx = -1;
					// Try linkInfo first for accurate start line
					const linkRow = this._session?.linkInfo.find(row =>
						normPath(row.filePath) === normalizedPath &&
						(row.aplName.endsWith(`.${win.name}`) || row.aplName === win.name)
					);
					if (linkRow) {
						startIdx = linkRow.startLine;
					} else {
						// Fallback: search for ∇ line containing the function name
						startIdx = lines.findIndex(l => {
							const m = l.match(/^\s*∇\s*(.*)/);
							return m && m[1].includes(win.name);
						});
					}
					if (startIdx === -1) continue;

					// Extract header from the ∇ line (strip leading whitespace and ∇)
					const header = lines[startIdx].replace(/^\s*∇\s*/, '');
					// Find the closing ∇
					let endIdx = startIdx + 1;
					while (endIdx < lines.length && !/^\s*∇\s*$/.test(lines[endIdx])) {
						endIdx++;
					}
					text = [header, ...lines.slice(startIdx + 1, endIdx)];
				}

				// Calculate line shift to adjust the interpreter's execution pointer
				const oldRow = win.currentRow ?? 0;
				let delta = 0;
				if (win.text && oldRow < win.text.length) {
					const tracedContent = win.text[oldRow];
					const lineDelta = text.length - win.text.length;
					if (lineDelta !== 0 && oldRow + lineDelta >= 0 && oldRow + lineDelta < text.length && text[oldRow + lineDelta] === tracedContent) {
						delta = lineDelta;
					}
				}

				this.log(`syncFileToTracer: sending SaveChanges for win ${token} (${win.name}), line delta ${delta}`);
				this.send('SaveChanges', {
					win: +token,
					text,
					stop: win.stop || [],
					trace: win.trace || [],
					monitor: win.monitor || [],
				});
				win.text = text;

				// Move the execution pointer to follow the traced line
				if (delta > 0) {
					for (let i = 0; i < delta; i++) {
						this.send('TraceForward', { win: +token });
					}
				} else if (delta < 0) {
					for (let i = 0; i < -delta; i++) {
						this.send('TraceBackward', { win: +token });
					}
				}
			} catch (e) {
				this.log(`syncFileToTracer error: ${e}`);
			}
		}
	}

	/**
	 * Get help on current pos
	 */
	public getHelpInformation(message: GetHelpInformationMessage) {
		this.send('GetHelpInformation', message);
	}

	private _valueTip = new PendingRequests<ValueTipMessage>();
	/**
	 * Get Value Tip
	 */
	public getValueTip(
		line: string,
		pos: number,
		token: number,
		win: number = 0,
		maxWidth: number = 200,
		maxHeight: number = 100): Promise<ValueTipMessage> {
		const promise = this._valueTip.create(token, 500);
		this.send('GetValueTip', { win, token, line, pos, maxWidth, maxHeight });
		return promise;
	}

	private _treelist = new PendingRequests<ReplyTreeListMessage>();
	/**
	 * Get tree list
	 */
	public getTreeList(nodeId: number): Promise<ReplyTreeListMessage> {
		const promise = this._treelist.create(nodeId);
		this.send('TreeList', { nodeId });
		return promise;
	}

	public getStepInTargets(frameId: number): IStepInTargets[] {
		return [];
	}

	public getBreakpoints(path: string, line: number): number[] {
		const filePath = normPath(path);
		let bps = this._breakPoints.get(filePath);
		if (bps && bps.some(bp => bp.line === line)) {
			return [0];
		}
		return [];
	}

	/*
	 * Set breakpoint in file with given line.
	 */
	public async setBreakPoint(path: string, line: number): Promise<IAplBreakpoint> {

		const filePath = normPath(path);
		let bps = this._breakPoints.get(filePath);
		if (!bps) {
			bps = new Array<IAplBreakpoint>();
			this._breakPoints.set(filePath, bps);
		}
		let bp: IAplBreakpoint | undefined = bps.find(bp => bp.line === line);
		if (!bp) {
			bp = { verified: false, line, id: this._breakpointId++ };
			bps.push(bp);
		}
		await this.setBreakPointOnFile(bps, filePath);
		return bp;
	}

	private async setBreakPointOnFile(bps: IAplBreakpoint[], filePath: string): Promise<void> {
		if (filePath.startsWith(`${APL_SCHEME}:`)) {
			await this.setStops(filePath, bps);
			return;
		}
		const linkInfo = this._session?.linkInfo ?? [];
		if (linkInfo.length === 0) {
			return;
		}
		const { stops, matched } = mapBreakpointsToStops(
			bps.map(bp => ({ line: bp.line, bp })),
			filePath,
			linkInfo,
		);
		// Not waited for: the interpreter runs its input in order, and a busy one
		// echoes a line only when it gets to it, if it echoes at all.
		for (const aplName of Object.keys(stops)) {
			const lines = stops[aplName].join(' ');
			await this.exec(0, `{}${lines} ⎕STOP '${aplName}'`);
		}
		for (const bp of matched) {
			bp.verified = true;
			this.sendEvent('breakpointValidated', bp);
		}
	}

	/*
	 * Clear breakpoint in file with given line.
	 */
	public clearBreakPoint(path: string, line: number): IAplBreakpoint | undefined {
		const bps = this._breakPoints.get(normPath(path));
		if (bps) {
			const index = bps.findIndex(bp => bp.line === line);
			if (index >= 0) {
				const bp = bps[index];
				bps.splice(index, 1);
				return bp;
			}
		}
		return undefined;
	}

	/*
	 * Clear all breakpoints for file.
	 */
	public async clearBreakpoints(path: string): Promise<void> {
		const filePath = normPath(path);
		this._breakPoints.delete(filePath);
		if (path.startsWith(`${APL_SCHEME}:`)) {
			await this.setStops(path, []);
			return;
		}
		// Clear stops on ALL functions in this file, not just one
		for (const row of this._session?.linkInfo ?? []) {
			if (normPath(row.filePath) === filePath) {
				await this.exec(0, `{}⍬ ⎕STOP '${row.aplName}'`);
			}
		}
	}

	/*
	 * Clear all data breakpoints.
	 */
	public clearAllDataBreakpoints(): void {
		this._breakAddresses.clear();
	}

	// private methods

	private async verifyBreakpoints(path: string, lines: number[]): Promise<void> {

		if (this._noDebug) {
			return;
		}

		const bps = this._breakPoints.get(normPath(path));
		if (bps) {
			bps.forEach(bp => {
				if (!bp.verified && lines.includes(bp.line)) {
					bp.verified = true;
					this.sendEvent('breakpointValidated', bp);
				}
			});
		}
	}

	private sendEvent(event: string, ...args: any[]) {
		setImmediate(_ => {
			this.emit(event, ...args);
		});
	}
}