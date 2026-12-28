import * as assert from 'assert';
import { readFileSync } from 'fs';
import { join } from 'path';
import { createRequire } from 'module';
import { runInNewContext } from 'vm';

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}

interface Controller {
    init(): void;
    dispose(): void;
    _bucketCreated: boolean;
    _git?: unknown;
    _collectAndSendHeartbeat(): Promise<void>;
    _createHeartbeat(): Promise<{ timestamp: Date; data: Record<string, string> }>;
}

// Load the real compiled controller with only its host/network boundaries stubbed.
// This also checks the activate export rather than just the compiled file's existence.
function harness() {
    const requests: ReturnType<typeof deferred<{ alreadyExist: boolean }>>[] = [];
    const sent: [string, number, { timestamp: Date; data: Record<string, unknown> }][] = [];
    const noop = () => ({ dispose() {} });
    let focusListener = () => {};
    let editorListener = () => {};
    let timer = () => {};
    // What the AFK watcher's bucket holds; undefined: there is no such bucket
    let afk: (() => { timestamp: Date; duration: number; data: { status: string } }[]) | undefined;
    const asked: string[] = [];
    const retries = new Map<number, () => void>();
    const errors: string[] = [];
    let now = Date.now();
    let rate = 1;
    const hostWindow = {
        state: { focused: true },
        onDidChangeWindowState: (listener: () => void, receiver: unknown) => {
            focusListener = () => listener.call(receiver);
            return noop();
        },
        createOutputChannel: () => ({ appendLine() {}, dispose() {} }),
        onDidChangeTextEditorSelection: noop,
        onDidChangeActiveTextEditor: (listener: () => void, receiver: unknown) => {
            editorListener = () => listener.call(receiver);
            return noop();
        },
        showErrorMessage: (message: string) => errors.push(message),
        activeTextEditor: undefined as { document: { uri: object; fileName: string; languageId: string } } | undefined,
        activeTerminal: undefined as
            { name: string; processId?: Promise<number | undefined>; shellIntegration?: { cwd: string } } | undefined,
        terminals: [] as { name: string; shellIntegration: { cwd: string } }[],
    };
    let enabled = true;
    const host = {
        window: hostWindow,
        workspace: {
            getConfiguration: () => ({
                get: (key: string) => (key === 'enabled' ? enabled : key === 'maxHeartbeatsPerSec' ? rate : undefined),
            }),
            getWorkspaceFolder: () => ({ name: 'project', uri: { fsPath: '/project', path: '/project' } }),
        },
        env: { appName: 'Visual Studio Code' },
        debug: { onDidStartDebugSession: noop, onDidTerminateDebugSession: noop },
        extensions: { getExtension: () => undefined },
        commands: { registerCommand: noop },
        Disposable: { from: noop },
    };
    class Client {
        heartbeat(...args: [string, number, { timestamp: Date; data: Record<string, unknown> }]) {
            sent.push(args);
            return Promise.resolve();
        }
        getEvents(bucket: string) {
            asked.push(bucket);
            return afk ? Promise.resolve(afk()) : Promise.reject(new Error('404'));
        }
        ensureBucket() {
            const request = deferred<{ alreadyExist: boolean }>();
            requests.push(request);
            return request.promise;
        }
    }
    const extensionPath = join(__dirname, '..', 'extension.js');
    const exported: { activate?: (context: { subscriptions: unknown[] }) => void } = {};
    const loadModule = createRequire(extensionPath);
    runInNewContext(readFileSync(extensionPath, 'utf8'), {
        exports: exported,
        require: (id: string) => {
            if (id === 'vscode') {
                return host;
            }
            if (id.includes('aw-client')) {
                return { AWClient: Client };
            }
            return loadModule(id);
        },
        Date: class extends Date {
            constructor() {
                super(now);
            }
            static now() {
                return now;
            }
        },
        setInterval: (callback: () => void) => {
            timer = callback;
            return 1;
        },
        clearInterval() {},
        setTimeout: (callback: () => void) => {
            retries.set(retries.size + 1, callback);
            return retries.size;
        },
        clearTimeout: (id: number) => retries.delete(id),
        Buffer,
        URL,
    });
    assert.strictEqual(typeof exported.activate, 'function');
    const context = { subscriptions: [] as unknown[] };
    exported.activate!(context);
    const controller = context.subscriptions[1] as Controller;
    return {
        controller,
        requests,
        sent,
        errors,
        retries,
        hostWindow,
        advance: (ms: number) => {
            now += ms;
        },
        setRate: (value: number) => {
            rate = value;
        },
        tick: () => timer(),
        showEditor: (fileName?: string) => {
            hostWindow.activeTextEditor = fileName
                ? { document: { uri: {}, fileName, languageId: 'python' } }
                : undefined;
            editorListener();
        },
        focus: (focused: boolean) => {
            hostWindow.state.focused = focused;
            focusListener();
        },
        asked,
        // The AFK watcher said `status`, last `age` seconds ago
        afkWatcher: (status: string, age = 5) => {
            afk = () => [{ timestamp: new Date(now - (age + 600) * 1000), duration: 600, data: { status } }];
        },
        emptyAfkBucket: () => {
            afk = () => [];
        },
        disable: () => {
            enabled = false;
        },
    };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe('controller reload and heartbeat capture', () => {
    it('ignores a stale bucket success while the new request is pending', async () => {
        const { controller, requests } = harness();
        controller.init();
        requests[0].resolve({ alreadyExist: true });
        await settle();
        assert.strictEqual(controller._bucketCreated, false);
        requests[1].resolve({ alreadyExist: false });
        await settle();
        assert.strictEqual(controller._bucketCreated, true);
        controller.dispose();
    });

    it('ignores a stale failure after the new bucket succeeds', async () => {
        const { controller, requests } = harness();
        controller.init();
        requests[1].resolve({ alreadyExist: true });
        await settle();
        requests[0].reject(new Error('old server failed'));
        await settle();
        assert.strictEqual(controller._bucketCreated, true);
        controller.dispose();
    });

    it('connects by itself when the server starts later, showing one error', async () => {
        const { controller, requests, errors, retries } = harness();
        for (const attempt of [0, 1]) {
            requests[attempt].reject(new Error('connection refused'));
            await settle();
            assert.strictEqual(controller._bucketCreated, false);
            [...retries.values()].pop()!();
        }
        requests[2].resolve({ alreadyExist: false });
        await settle();
        assert.strictEqual(controller._bucketCreated, true);
        assert.strictEqual(errors.length, 1);
        controller.dispose();
    });

    it('stops looking for the server after reload or dispose', async () => {
        const { controller, requests, retries } = harness();
        requests[0].reject(new Error('connection refused'));
        await settle();
        assert.strictEqual(retries.size, 1);
        controller.init();
        assert.strictEqual(retries.size, 0);
        controller.dispose();
        requests[1].reject(new Error('connection refused'));
        await settle();
        assert.strictEqual(retries.size, 0);
    });

    it('does not re-enable bucket readiness after disabling on reload', async () => {
        const { controller, requests, disable } = harness();
        disable();
        controller.init();
        requests[0].resolve({ alreadyExist: true });
        await settle();
        assert.strictEqual(controller._bucketCreated, false);
        controller.dispose();
    });

    for (const disableOnReload of [false, true]) {
        it(`drops in-flight metadata after reload (disabled=${disableOnReload})`, async () => {
            const { controller, requests, hostWindow, disable, sent } = harness();
            requests[0].resolve({ alreadyExist: true });
            await settle();
            const pid = deferred<number | undefined>();
            hostWindow.activeTerminal = { name: 'shell', processId: pid.promise };
            const collecting = controller._collectAndSendHeartbeat();
            if (disableOnReload) {
                disable();
            }
            controller.init();
            pid.resolve(undefined);
            await collecting;
            assert.strictEqual(sent.length, 0);
            controller.dispose();
        });
    }

    it('closes immediately at blur and discards metadata captured before focus changed', async () => {
        const { controller, requests, hostWindow, sent, advance, focus } = harness();
        requests[0].resolve({ alreadyExist: true });
        await settle();
        await controller._collectAndSendHeartbeat();
        assert.strictEqual(sent.length, 1);
        const first = sent[0][2];
        advance(2000);
        const pid = deferred<number | undefined>();
        hostWindow.activeTerminal = { name: 'shell', processId: pid.promise };
        const collecting = controller._collectAndSendHeartbeat();
        advance(250);
        focus(false);
        // Closing must not wait for terminal metadata or collect a different context.
        assert.strictEqual(sent.length, 2);
        assert.strictEqual(sent[1][2].timestamp.getTime(), first.timestamp.getTime() + 2250);
        assert.strictEqual(sent[1][2].data, first.data);
        pid.resolve(undefined);
        await collecting;
        await settle();
        await controller._collectAndSendHeartbeat();
        focus(false);
        assert.strictEqual(sent.length, 2, 'only one closing heartbeat, no stale collection');
        controller.dispose();
    });

    it('invalidates old collection even when focus returns before metadata resolves', async () => {
        const { controller, requests, hostWindow, sent, advance, focus } = harness();
        requests[0].resolve({ alreadyExist: true });
        await settle();
        const pid = deferred<number | undefined>();
        hostWindow.activeTextEditor = {
            document: { uri: {}, fileName: '/project/old.ts', languageId: 'typescript' },
        };
        hostWindow.activeTerminal = { name: 'shell', processId: pid.promise };
        const collecting = controller._collectAndSendHeartbeat();
        advance(1000);
        focus(false);
        assert.strictEqual(sent.length, 0, 'no closing heartbeat before any sent activity');
        hostWindow.activeTerminal = undefined;
        hostWindow.activeTextEditor.document.fileName = '/project/new.ts';
        focus(true);
        await settle();
        assert.strictEqual(sent.length, 1);
        pid.resolve(undefined);
        await collecting;
        assert.strictEqual(sent.length, 1, 'old focus epoch cannot send after refocus');
        controller.dispose();
    });

    it('keeps low-rate periodic heartbeats inside the pulse merge window', async () => {
        const { controller, requests, sent, advance, setRate, tick } = harness();
        setRate(0.02);
        controller.init();
        requests[1].resolve({ alreadyExist: true });
        await settle();
        await controller._collectAndSendHeartbeat();
        for (let i = 0; i < 10; i++) {
            advance(5000);
            tick();
            await settle();
        }
        assert.strictEqual(sent.length, 2);
        const gapSeconds = (sent[1][2].timestamp.getTime() - sent[0][2].timestamp.getTime()) / 1000;
        assert.strictEqual(gapSeconds, 50);
        assert.ok(sent[1][1] > gapSeconds, 'pulse must bridge low-rate heartbeat gaps');
        assert.strictEqual(JSON.stringify(sent[0][2].data), JSON.stringify(sent[1][2].data));
        controller.dispose();
    });

    // Seconds covered by the periodic heartbeats while `minutes` pass
    async function pass(h: ReturnType<typeof harness>, minutes: number) {
        const before = h.sent.length;
        for (let i = 0; i < minutes * 12; i++) {
            h.advance(5000);
            h.tick();
            await settle();
        }
        return (h.sent.length - before) * 5;
    }

    async function connected() {
        const h = harness();
        h.requests[0].resolve({ alreadyExist: true });
        await settle();
        return h;
    }

    it('pauses the periodic heartbeat while the user is away, and goes on after', async () => {
        const h = await connected();
        h.afkWatcher('not-afk');
        assert.strictEqual(await pass(h, 10), 600);
        h.afkWatcher('afk');
        const away = await pass(h, 60);
        assert.ok(away <= 30, `an hour away counted ${away} s`);
        h.afkWatcher('not-afk');
        assert.ok((await pass(h, 10)) >= 570);
        assert.ok(h.asked.length <= 161, `asked ${h.asked.length} times in 80 minutes`);
        assert.ok(h.asked.every((bucket) => bucket.startsWith('aw-watcher-afk_')));
        h.controller.dispose();
    });

    it('still sends at once when the user does something while marked as away', async () => {
        const h = await connected();
        h.afkWatcher('afk');
        await pass(h, 5);
        const before = h.sent.length;
        await h.controller._collectAndSendHeartbeat();
        assert.strictEqual(h.sent.length, before + 1);
        h.controller.dispose();
    });

    it('sends nothing for the moment without an editor between two tabs', async () => {
        const { requests, sent, retries, advance, showEditor, tick } = harness();
        requests[0].resolve({ alreadyExist: true });
        await settle();
        const files = () => sent.map(([, , event]) => event.data.file);
        for (const file of ['/project/a.py', '/project/b.py']) {
            showEditor(undefined);
            await settle();
            advance(20);
            tick(); // the timer can fall into this moment, too
            await settle();
            showEditor(file);
            await settle();
            advance(6000);
        }
        assert.deepStrictEqual(files(), ['/project/a.py', '/project/b.py']);

        // A tab without an editor that stays open is still reported
        showEditor(undefined);
        await settle();
        advance(500);
        [...retries.values()].pop()!();
        await settle();
        assert.deepStrictEqual(files(), ['/project/a.py', '/project/b.py', 'unknown']);
    });

    it('counts focused time without a working AFK watcher', async () => {
        const h = await connected();
        assert.strictEqual(await pass(h, 10), 600, 'no bucket');
        h.emptyAfkBucket();
        assert.strictEqual(await pass(h, 10), 600, 'empty bucket');
        h.afkWatcher('afk', 3600);
        assert.strictEqual(await pass(h, 10), 600, 'the watcher stopped an hour ago');
        h.controller.dispose();
    });

    it('starts and closes each focused episode even inside a low-rate throttle interval', async () => {
        const { controller, requests, sent, advance, setRate, focus } = harness();
        setRate(0.02);
        controller.init();
        requests[1].resolve({ alreadyExist: true });
        await settle();
        await controller._collectAndSendHeartbeat();
        advance(10_000);
        focus(false);
        advance(10_000);
        focus(true);
        await settle();
        assert.strictEqual(sent.length, 3, 'refocus starts a new episode without throttling');
        advance(20_000);
        focus(false);
        assert.strictEqual(sent.length, 4, 'the second focused episode also closes');
        assert.strictEqual(sent[3][2].timestamp.getTime() - sent[2][2].timestamp.getTime(), 20_000);
        controller.dispose();
    });

    it('does not attribute an unversioned active file to another repository', async () => {
        const { controller, hostWindow } = harness();
        hostWindow.activeTextEditor = {
            document: { uri: {}, fileName: '/project/example.ts', languageId: 'typescript' },
        };
        controller._git = {
            getRepository: () => null,
            repositories: [
                {
                    state: {
                        HEAD: { name: 'other-branch' },
                        remotes: [{ name: 'origin', fetchUrl: 'https://example.com/other.git' }],
                    },
                },
            ],
        };
        const { data } = await controller._createHeartbeat();
        assert.strictEqual(data.branch, 'unknown');
        assert.strictEqual(data.git_remote, undefined);
        controller.dispose();
    });

    it('timestamps activity before waiting for terminal metadata', async () => {
        const { controller, hostWindow, advance } = harness();
        const pid = deferred<number | undefined>();
        hostWindow.activeTerminal = { name: 'shell', processId: pid.promise };
        const heartbeat = controller._createHeartbeat();
        const captureCompleted = Date.now();
        advance(1000);
        pid.resolve(undefined);
        assert.ok((await heartbeat).timestamp.getTime() <= captureCompleted);
        controller.dispose();
    });

    for (const cwd of ['C:\\Users\\me\\proj', '/home/me/proj/', 'C:\\Users\\me\\proj\\']) {
        it(`uses a short terminal label for ${cwd}`, async () => {
            const { controller, hostWindow } = harness();
            const terminal = { name: 'shell', shellIntegration: { cwd } };
            hostWindow.activeTerminal = terminal;
            hostWindow.terminals = [terminal];
            const { data } = await controller._createHeartbeat();
            assert.strictEqual(data.terminal_description, 'proj');
            assert.strictEqual(data.active_terminal_label, 'shell proj');
            assert.strictEqual(data.terminal_names, 'shell proj');
            controller.dispose();
        });
    }
});
