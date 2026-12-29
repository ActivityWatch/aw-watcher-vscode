// The module 'vscode' contains the VS Code extensibility API
// Import the necessary extensibility types to use in your code below
import {
    Disposable,
    ExtensionContext,
    commands,
    window,
    workspace,
    Uri,
    Extension,
    extensions,
    env,
    debug,
} from 'vscode';
import { AWClient, IAppEditorEvent } from '../aw-client-js/src/aw-client';
import { hostname } from 'os';
import { relative } from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { API, GitExtension, Repository } from './git';
import {
    DEFAULT_MAX_HEARTBEATS_PER_SEC,
    heartbeatIntervalMs,
    parseMaxHeartbeatsPerSec,
    shouldSendHeartbeat,
} from './throttle';
import { applyAuthorization, connectErrorMessage, resolveServer } from './server';
import { sanitizeRemoteUrl } from './git-remote';

const execFileAsync = promisify(execFile);

// The `vscode` npm type declarations in this project are old (1.x), while
// terminal runtimes (activeTerminal, terminals, shellIntegration) and
// window-state APIs exist at runtime in VS Code 1.37+/1.60+. Access them
// through a narrow structural interface instead of `any`.
interface RuntimeTerminal {
    readonly name: string;
    readonly processId?: Thenable<number | undefined>;
    readonly shellIntegration?: { readonly cwd?: unknown };
}
interface RuntimeWindow {
    readonly activeTerminal?: RuntimeTerminal;
    readonly terminals?: readonly RuntimeTerminal[];
    readonly state?: { readonly focused: boolean };
    onDidChangeActiveTerminal?: (listener: () => void, thisArgs?: unknown, disposables?: Disposable[]) => Disposable;
    onDidOpenTerminal?: (listener: () => void, thisArgs?: unknown, disposables?: Disposable[]) => Disposable;
    onDidCloseTerminal?: (listener: () => void, thisArgs?: unknown, disposables?: Disposable[]) => Disposable;
    onDidChangeWindowState?: (listener: () => void, thisArgs?: unknown, disposables?: Disposable[]) => Disposable;
}
const runtimeWindow: RuntimeWindow = window as unknown as RuntimeWindow;

// This method is called when your extension is activated. Activation is
// controlled by the activation events defined in package.json.
export function activate(context: ExtensionContext) {
    // Log to a dedicated Output channel instead of the console, so the
    // extension does not spam the Extension Host debug console (#30).
    const output = window.createOutputChannel('ActivityWatch');
    context.subscriptions.push(output);
    const log = (message: string) => output.appendLine(`[${new Date().toISOString()}] ${message}`);
    log('Extension activated');

    // Init ActivityWatch
    const controller = new ActivityWatch(log);
    controller.init();
    context.subscriptions.push(controller);

    // Command:Reload
    const reloadCommand = commands.registerCommand('extension.reload', () => controller.init());
    context.subscriptions.push(reloadCommand);
}

// Each VS Code-compatible editor gets a distinct client/bucket name so
// activity streams don't overlap when several are installed (PR #50).
// Default VS Code behavior is preserved via the fallback.
function activityWatchClientName(): string {
    const appName = env.appName.toLowerCase();

    if (appName.includes('cursor')) {
        return 'aw-watcher-cursor';
    }
    if (appName.includes('antigravity')) {
        return 'aw-watcher-antigravity';
    }
    if (appName.includes('codium')) {
        return 'aw-watcher-vscodium';
    }
    if (appName.includes('windsurf')) {
        return 'aw-watcher-windsurf';
    }

    return 'aw-watcher-vscode';
}

// How often to look for a server that could not be reached
const CONNECT_RETRY_MS = 30_000;

// How often the periodic heartbeat asks whether the user is at the computer
const AWAY_CHECK_MS = 30_000;
// The AFK watcher extends its last event every few seconds while it runs. An
// older one says nothing about now: the watcher was stopped or has crashed.
const AFK_EVENT_MAX_AGE_MS = 60_000;
// Between two tabs VS Code has no active editor for some milliseconds
const TAB_SWITCH_MS = 500;

class ActivityWatch {
    private _disposable: Disposable;
    private _client!: AWClient;
    private _git: API | undefined;

    // Bucket info
    private _bucket: {
        id: string;
        hostName: string;
        clientName: string;
        eventType: string;
    };
    private _bucketCreated: boolean = false;
    private _initGeneration: number = 0;
    private _connectTimer: ReturnType<typeof setTimeout> | undefined;

    // Heartbeat handling
    private _pulseTime: number = 20;
    private _maxHeartbeatsPerSec: number = DEFAULT_MAX_HEARTBEATS_PER_SEC;
    private _lastFilePath: string = '';
    private _lastHeartbeatTime: number = 0; // Date.getTime()
    private _focusGeneration: number = 0;
    private _lastHeartbeat: IAppEditorEvent | undefined;
    private _lastBranch: string = '';
    private _lastTerminalKey: string = '';
    private _isDebugging: boolean = false;
    private _tabSwitchTimer: ReturnType<typeof setTimeout> | undefined;

    // Server configuration (loaded in init via loadConfigurations)
    private _enabled: boolean = true;
    private _serverUrl: string = '';
    private _authUser: string = '';
    private _authPassword: string = '';
    private _apiKey: string = '';

    // Cache PID -> cwd for terminals without shellIntegration
    private _pidCwdCache: Map<number, { cwd: string; time: number }> = new Map();
    private _heartbeatTimer: ReturnType<typeof setInterval> | undefined;
    private _away: boolean = false;
    private _awayCheckedAt: number = 0;

    // _onEvent is async and awaits terminal lookups; overlapping VS Code
    // events must not run the send path concurrently (duplicate/out-of-order
    // heartbeats), so overlapping calls collapse into one trailing rerun.
    private _eventInFlight: boolean = false;
    private _eventQueued: boolean = false;

    constructor(private readonly _log: (message: string) => void) {
        this._bucket = {
            id: '',
            hostName: hostname(),
            clientName: activityWatchClientName(),
            eventType: 'app.editor.activity',
        };
        this._bucket.id = `${this._bucket.clientName}_${this._bucket.hostName}`;

        // NOTE: AWClient is (re)created in init() so the Reload command
        // picks up serverUrl/auth changes.

        // subscribe to VS Code Events
        const subscriptions: Disposable[] = [];
        window.onDidChangeTextEditorSelection(this._onEvent, this, subscriptions);
        window.onDidChangeActiveTextEditor(this._onEditorChanged, this, subscriptions);

        // Terminal events (runtime APIs, guarded for older hosts)
        if (runtimeWindow.onDidChangeActiveTerminal) {
            runtimeWindow.onDidChangeActiveTerminal(this._onTerminalEvent, this, subscriptions);
        }
        if (runtimeWindow.onDidOpenTerminal) {
            runtimeWindow.onDidOpenTerminal(this._onTerminalEvent, this, subscriptions);
        }
        if (runtimeWindow.onDidCloseTerminal) {
            runtimeWindow.onDidCloseTerminal(this._onTerminalEvent, this, subscriptions);
        }

        // Debug session events
        debug.onDidStartDebugSession(
            () => {
                this._isDebugging = true;
                this._onEvent();
            },
            this,
            subscriptions
        );
        debug.onDidTerminateDebugSession(
            () => {
                this._isDebugging = false;
                this._onEvent();
            },
            this,
            subscriptions
        );

        // Window focus events (used to close the current event on blur)
        if (runtimeWindow.onDidChangeWindowState) {
            runtimeWindow.onDidChangeWindowState(this._onWindowStateChanged, this, subscriptions);
        }

        // Periodic heartbeat so event durations keep building via pulse
        // merge while the user works without switching editors. Only the
        // focused window sends (see _onEvent focus guard).
        this._heartbeatTimer = setInterval(() => void this._onTimer(), 5000);

        this._disposable = Disposable.from(...subscriptions);
    }

    public init() {
        const generation = ++this._initGeneration;
        clearTimeout(this._connectTimer);
        this._lastHeartbeat = undefined;
        this.loadConfigurations();

        if (!this._enabled) {
            this._log('Extension disabled via aw-watcher-vscode.enabled setting');
            this._bucketCreated = false;
            return;
        }

        // The new client has no bucket yet: hold heartbeats until ensureBucket
        // resolves instead of sending them through it as soon as Reload runs.
        this._bucketCreated = false;

        // (Re)create client so serverUrl/auth changes apply on Reload
        const server = resolveServer(this._serverUrl, this._authUser, this._authPassword, this._apiKey);
        this._client = new AWClient(this._bucket.clientName, {
            testing: false,
            baseURL: server.baseURL,
        });
        applyAuthorization(this._client, server.authorization);

        this._ensureBucket(generation, server.authorization);
        this.initGit().then((res) => (this._git = res));
    }

    // Create new Bucket (if not existing). The server may still be starting
    // (both launched at login), so keep trying, but show each error only once.
    private _ensureBucket(generation: number, authorization: string | undefined, shown = new Set<string>()) {
        this._client
            .ensureBucket(this._bucket.id, this._bucket.eventType, this._bucket.hostName)
            .then((res) => {
                if (generation !== this._initGeneration) {
                    return;
                }
                if (res.alreadyExist) {
                    this._log(`Bucket ${this._bucket.id} already exists`);
                } else {
                    this._log(`Created bucket ${this._bucket.id}`);
                }
                this._bucketCreated = true;
            })
            .catch((err) => {
                if (generation !== this._initGeneration) {
                    return;
                }
                const message = connectErrorMessage(err, authorization);
                if (!shown.has(message)) {
                    shown.add(message);
                    this._handleError(message, true);
                }
                this._bucketCreated = false;
                this._log(`Error creating bucket: ${err instanceof Error ? err.message : String(err)}`);
                this._connectTimer = setTimeout(
                    () => this._ensureBucket(generation, authorization, shown),
                    CONNECT_RETRY_MS
                );
            });
    }

    private async initGit() {
        try {
            const extension = extensions.getExtension('vscode.git') as Extension<GitExtension> | undefined;
            if (!extension) {
                return undefined;
            }
            const gitExtension = extension.isActive ? extension.exports : await extension.activate();
            return gitExtension.getAPI(1);
        } catch {
            this._log('Git extension not available, branch info will be unknown');
            return undefined;
        }
    }

    public loadConfigurations() {
        const extConfigurations = workspace.getConfiguration('aw-watcher-vscode');
        this._maxHeartbeatsPerSec = parseMaxHeartbeatsPerSec(extConfigurations.get('maxHeartbeatsPerSec'));
        // Include one timer tick plus scheduling slack at low configured rates.
        this._pulseTime = Math.max(20, heartbeatIntervalMs(this._maxHeartbeatsPerSec) / 1000 + 10);
        const enabled = extConfigurations.get('enabled');
        if (typeof enabled === 'boolean') {
            this._enabled = enabled;
        }
        const serverUrl = extConfigurations.get('serverUrl');
        if (typeof serverUrl === 'string') {
            this._serverUrl = serverUrl.trim().replace(/\/+$/, '');
        }
        const authUser = extConfigurations.get('authUser');
        if (typeof authUser === 'string') {
            this._authUser = authUser;
        }
        const authPassword = extConfigurations.get('authPassword');
        if (typeof authPassword === 'string') {
            this._authPassword = authPassword;
        }
        const apiKey = extConfigurations.get('apiKey');
        if (typeof apiKey === 'string') {
            this._apiKey = apiKey;
        }
    }

    public dispose() {
        if (this._heartbeatTimer) {
            clearInterval(this._heartbeatTimer);
        }
        ++this._initGeneration;
        clearTimeout(this._connectTimer);
        clearTimeout(this._tabSwitchTimer);
        this._disposable.dispose();
    }

    private _isFocused(): boolean {
        // Default to focused when the API is unavailable (older hosts).
        return runtimeWindow.state?.focused ?? true;
    }

    // A window keeps the focus when its user leaves, so the timer stops while
    // they are away. Typing, clicking and switching files still send at once.
    private async _onTimer() {
        if (!this._enabled || !this._bucketCreated || !this._isFocused()) {
            return;
        }
        if (Date.now() - this._awayCheckedAt >= AWAY_CHECK_MS) {
            this._awayCheckedAt = Date.now();
            this._away = await this._isUserAway();
        }
        if (!this._away) {
            this._onEvent();
        }
    }

    // Ask the AFK watcher: it sees all input, while VS Code's own
    // `window.state.active` misses typing in panels such as an agent chat.
    // Without an answer the user counts as present.
    private async _isUserAway(): Promise<boolean> {
        try {
            const [last] = await this._client.getEvents(`aw-watcher-afk_${this._bucket.hostName}`, { limit: 1 });
            const end = last.timestamp.getTime() + (last.duration ?? 0) * 1000;
            return last.data.status === 'afk' && Date.now() - end < AFK_EVENT_MAX_AGE_MS;
        } catch {
            return false;
        }
    }

    // Resolve cwd for a terminal PID via lsof. The terminal's processId is
    // its shell PID, so lsof on it gives the cwd directly. Async so a slow
    // lookup (macOS lsof can take hundreds of ms) never blocks the extension
    // host. Both hits and misses are cached briefly (10s TTL): a shell in `/`
    // or one lsof can't read would otherwise re-spawn lsof on every heartbeat.
    // Unavailable on web/Windows: returns ''.
    private async _getTerminalCwd(pid: number): Promise<string> {
        const cached = this._pidCwdCache.get(pid);
        if (cached && Date.now() - cached.time < 10000) {
            return cached.cwd;
        }

        // In Remote-SSH/WSL/containers the extension runs locally while the
        // terminal's PID belongs to the remote host: lsof would read an
        // unrelated local process.
        // `remoteName` is newer than the bundled vscode typings.
        if ((env as { remoteName?: string }).remoteName) {
            return '';
        }

        let cwd = '';
        try {
            const { stdout } = await execFileAsync('lsof', ['-p', String(pid), '-Fn'], {
                timeout: 2000,
                encoding: 'utf-8',
            });
            const lines = stdout.split('\n');
            for (let i = 0; i < lines.length; i++) {
                if (lines[i] === 'fcwd' && i + 1 < lines.length && lines[i + 1].startsWith('n')) {
                    const candidate = lines[i + 1].substring(1);
                    if (candidate && candidate !== '/' && !candidate.startsWith('/dev')) {
                        cwd = candidate;
                    }
                    break;
                }
            }
        } catch {
            // lsof missing/denied/timed out (Windows, sandboxed env): no cwd.
        }

        // Bound the cache: PIDs churn, entries are TTL-checked.
        if (this._pidCwdCache.size > 200) {
            this._pidCwdCache.clear();
        }
        this._pidCwdCache.set(pid, { cwd, time: Date.now() });
        return cwd;
    }

    private _onEditorChanged() {
        clearTimeout(this._tabSwitchTimer);
        this._tabSwitchTimer = undefined;
        if (!window.activeTextEditor) {
            this._tabSwitchTimer = setTimeout(() => {
                this._tabSwitchTimer = undefined;
                this._onEvent();
            }, TAB_SWITCH_MS);
        }
        this._onEvent();
    }

    private _onTerminalEvent() {
        if (!this._enabled || !this._bucketCreated) {
            return;
        }

        const terminal = runtimeWindow.activeTerminal;
        if (!terminal) {
            return;
        }

        // Distinguish terminals sharing a name (e.g. multiple "zsh") by
        // their index in the terminals array.
        const terminals = runtimeWindow.terminals || [];
        const termIndex = terminals.indexOf(terminal);
        const termKey = `${terminal.name || ''}|${termIndex}`;

        if (termKey !== this._lastTerminalKey) {
            this._lastTerminalKey = termKey;
            this._onEvent();
        }
    }

    private _onWindowStateChanged() {
        ++this._focusGeneration;
        if (this._isFocused()) {
            this._onEvent();
        } else {
            // Close synchronously with the last sent data, not a new asynchronous
            // metadata lookup. A different window may already be sending into
            // the same bucket by the time such a lookup completes.
            const previous = this._lastHeartbeat;
            this._lastHeartbeat = undefined;
            if (previous && this._enabled && this._bucketCreated) {
                this._lastHeartbeatTime = Date.now();
                this._sendHeartbeat({ ...previous, timestamp: new Date(), duration: 0 });
            }
        }
    }

    private _onEvent() {
        if (this._eventInFlight) {
            this._eventQueued = true;
            return;
        }
        // Fire-and-forget: _runEvent never rejects (all paths handled).
        void this._runEvent();
    }

    private async _runEvent() {
        this._eventInFlight = true;
        try {
            do {
                this._eventQueued = false;
                await this._collectAndSendHeartbeat();
            } while (this._eventQueued);
        } finally {
            this._eventInFlight = false;
        }
    }

    private async _collectAndSendHeartbeat() {
        if (!this._enabled || !this._bucketCreated) {
            return;
        }

        // Only the focused window collects. The focus callback sends the one
        // closing heartbeat without waiting for terminal metadata.
        if (!this._isFocused()) {
            return;
        }

        // An `unknown` heartbeat in the middle of a tab switch would end the
        // file's event (#57). If there is still no editor after that (settings,
        // an image, a chat tab), _tabSwitchTimer reports it.
        if (!window.activeTextEditor && this._tabSwitchTimer) {
            return;
        }

        // Create and send heartbeat
        try {
            const generation = this._initGeneration;
            const focusGeneration = this._focusGeneration;
            const heartbeat = await this._createHeartbeat();
            if (
                generation !== this._initGeneration ||
                focusGeneration !== this._focusGeneration ||
                !this._isFocused() ||
                !this._enabled ||
                !this._bucketCreated
            ) {
                return;
            }
            const current = {
                file: heartbeat.data.file,
                branch: String(heartbeat.data.branch),
                time: heartbeat.timestamp.getTime(),
            };
            const last = { file: this._lastFilePath, branch: this._lastBranch, time: this._lastHeartbeatTime };

            // Start each focused episode immediately, then throttle repeats.
            if (!this._lastHeartbeat || shouldSendHeartbeat(last, current, this._maxHeartbeatsPerSec)) {
                this._lastFilePath = current.file;
                this._lastBranch = current.branch;
                this._lastHeartbeatTime = current.time;
                this._lastHeartbeat = heartbeat;
                this._sendHeartbeat(heartbeat);
            }
        } catch (err: unknown) {
            const message = err instanceof Error ? err.message : String(err);
            this._handleError(message);
        }
    }

    private _sendHeartbeat(event: IAppEditorEvent) {
        return this._client.heartbeat(this._bucket.id, this._pulseTime, event).catch((err: unknown) => {
            // Log-only: heartbeat failures are transient (server restart,
            // network blip) and a modal on every failure spams the user
            // (#12, #13). Bucket-creation failure still raises a toast.
            const message = err instanceof Error ? err.message : String(err);
            this._log(`Error sending heartbeat: ${message}`);
        });
    }

    private async _createHeartbeat(): Promise<IAppEditorEvent> {
        const timestamp = new Date();
        const editor = window.activeTextEditor;
        const projectPath = this._getProjectFolder();
        const projectName = this._getProjectName();
        const filePath = this._getFilePath();
        const branch = this._getCurrentBranch() || 'unknown';

        // `project` stays a path (per IAppEditorEvent docs and pre-0.7.0
        // behavior); `relative_path` gives the cleaner short form.
        const isTerminal = !editor && runtimeWindow.activeTerminal;
        const data: Record<string, string | number | boolean> = {
            editor: env.appName || 'VS Code',
            language: this._getFileLanguage() || (isTerminal ? 'terminal' : 'unknown'),
            project: projectPath || 'unknown',
            file: filePath || (isTerminal && projectName ? `${projectName} (terminal)` : 'unknown'),
            branch: branch,
        };

        // Workspace name from the .code-workspace file (PR #36)
        if (workspace.name) {
            data.workspace = workspace.name;
        }

        // File path relative to the project root
        if (filePath && projectPath) {
            const relPath = relative(projectPath, filePath);
            if (relPath && !relPath.startsWith('..')) {
                data.relative_path = relPath;
            }
        }

        // Git status, resolved per-file so multi-repo windows report the
        // repo of the active file instead of repositories[0] (#41)
        const gitInfo = this._getGitInfo();
        if (gitInfo) {
            if (gitInfo.remote_url) {
                data.git_remote = gitInfo.remote_url;
            }
        }

        // Debug session state
        if (this._isDebugging || debug.activeDebugSession) {
            data.is_debugging = true;
            const session = debug.activeDebugSession;
            if (session) {
                data.debug_type = session.type;
            }
        }

        // Active terminal: name plus cwd resolved via shellIntegration,
        // with an lsof PID fallback for terminals lacking integration
        const terminal = runtimeWindow.activeTerminal;
        if (terminal) {
            data.active_terminal = terminal.name;

            const termCwd = await this._resolveTerminalCwd(terminal);
            if (termCwd) {
                data.terminal_cwd = termCwd;
                const desc =
                    termCwd
                        .replace(/[\\/]+$/, '')
                        .split(/[\\/]/)
                        .pop() || '';
                if (desc) {
                    data.terminal_description = desc;
                    data.active_terminal_label = `${terminal.name} ${desc}`;
                }
            }
        }

        // All terminals, labelled with their cwd project for context.
        // Resolved concurrently so one hung lookup can't stall the rest.
        const terminals = runtimeWindow.terminals || [];
        if (terminals.length > 0) {
            const cwdList = await Promise.all(terminals.map((t) => this._resolveTerminalCwd(t)));
            const termLabels: string[] = [];
            for (let i = 0; i < terminals.length; i++) {
                const name = terminals[i].name || '';
                let label = name;
                const cwdStr = cwdList[i];
                if (cwdStr) {
                    const dirName =
                        cwdStr
                            .replace(/[\\/]+$/, '')
                            .split(/[\\/]/)
                            .pop() || '';
                    if (dirName) {
                        label = `${name} ${dirName}`;
                    }
                }
                if (label) {
                    termLabels.push(label);
                }
            }
            if (termLabels.length > 0) {
                data.terminal_names = termLabels.join(';');
            }
        }

        // Multi-root workspace folder names
        const folders = workspace.workspaceFolders;
        if (folders && folders.length > 1) {
            data.workspace_folders = folders.map((f) => f.name).join(';');
        }

        return {
            timestamp,
            duration: 0,
            data: data as unknown as IAppEditorEvent['data'],
        };
    }

    // Resolve a terminal's cwd: shellIntegration first, then the lsof PID
    // fallback (capped at 500ms so a hung lookup can't stall heartbeats).
    private async _resolveTerminalCwd(terminal: RuntimeTerminal): Promise<string> {
        const direct = this._terminalCwd(terminal);
        if (direct) {
            return direct;
        }
        if (!terminal.processId) {
            return '';
        }
        try {
            const pid = await Promise.race([
                terminal.processId,
                new Promise<undefined>((r) => setTimeout(() => r(undefined), 500)),
            ]);
            if (pid !== undefined) {
                // lsof keeps running (and fills the cache) after the race is
                // lost, so a slow lookup only costs this heartbeat its cwd.
                return await Promise.race([
                    this._getTerminalCwd(pid),
                    new Promise<string>((r) => setTimeout(() => r(''), 500)),
                ]);
            }
        } catch {
            // processId lookup failed: continue without cwd
        }
        return '';
    }

    // shellIntegration cwd may be a string or a Uri-like object.
    private _terminalCwd(terminal: RuntimeTerminal): string {
        try {
            const cwd = terminal.shellIntegration?.cwd as unknown;
            if (typeof cwd === 'string') {
                return cwd;
            }
            if (cwd && typeof cwd === 'object') {
                const uriLike = cwd as { fsPath?: unknown; path?: unknown };
                if (typeof uriLike.fsPath === 'string') {
                    return uriLike.fsPath;
                }
                if (typeof uriLike.path === 'string') {
                    return uriLike.path;
                }
            }
        } catch {
            // shellIntegration access failed: no cwd
        }
        return '';
    }

    private _getProjectName(): string | undefined {
        const fileUri = this._getActiveFileUri();
        if (!fileUri) {
            // Fall back to the first workspace folder (e.g. terminal active)
            const folders = workspace.workspaceFolders;
            if (folders && folders.length > 0) {
                return folders[0].name;
            }
            return undefined;
        }

        const workspaceFolder = workspace.getWorkspaceFolder(fileUri);
        if (!workspaceFolder) {
            return undefined;
        }

        return workspaceFolder.name;
    }

    private _getProjectFolder(): string | undefined {
        const fileUri = this._getActiveFileUri();
        if (!fileUri) {
            // Fall back to the first workspace folder (e.g. terminal active)
            const folders = workspace.workspaceFolders;
            if (folders && folders.length > 0) {
                return folders[0].uri.path;
            }
            return undefined;
        }
        const workspaceFolder = workspace.getWorkspaceFolder(fileUri);
        if (!workspaceFolder) {
            return undefined;
        }
        return workspaceFolder.uri.path;
    }

    private _getActiveFileUri(): Uri | undefined {
        const editor = window.activeTextEditor;
        if (!editor) {
            return undefined;
        }

        return editor.document.uri;
    }

    private _getFilePath(): string | undefined {
        const editor = window.activeTextEditor;
        if (!editor) {
            return undefined;
        }

        return editor.document.fileName;
    }

    private _getFileLanguage(): string | undefined {
        const editor = window.activeTextEditor;
        if (!editor) {
            return undefined;
        }

        return editor.document.languageId;
    }

    private _getCurrentBranch(): string | undefined {
        if (!this._git) {
            return undefined;
        }

        // Resolve the repository of the active file so multi-repo windows
        // report the right branch (#41)
        const fileUri = this._getActiveFileUri();
        if (fileUri) {
            return this._git.getRepository?.(fileUri)?.state.HEAD?.name;
        }

        // Fall back to the first repository only when no file is active.
        return this._git.repositories[0]?.state?.HEAD?.name;
    }

    private _getGitInfo(): { remote_url?: string } | null {
        if (!this._git || !this._git.repositories.length) {
            return null;
        }

        let repo: Repository | undefined;
        const fileUri = this._getActiveFileUri();
        if (fileUri) {
            repo = this._git.getRepository?.(fileUri) || undefined;
        } else {
            repo = this._git.repositories[0];
        }
        if (!repo) {
            return null;
        }

        const result: { remote_url?: string } = {};

        const state = repo.state;
        const origin = state.remotes?.find((r) => r.name === 'origin');
        if (origin?.fetchUrl) {
            // Credentials embedded in the remote must never reach a heartbeat.
            result.remote_url = sanitizeRemoteUrl(origin.fetchUrl);
        }

        return result;
    }

    private _handleError(err: string, isCritical = false): undefined {
        if (isCritical) {
            this._log(`Error: ${err}`);
            window.showErrorMessage(`[ActivityWatch] ${err}`);
        } else {
            this._log(`Warning: ${err}`);
        }
        return;
    }
}
