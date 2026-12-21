// Runs the built extension against a stubbed VS Code API. No network and no
// LaTeX needed: downloads and compiler processes are faked.
const { test, before, beforeEach, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter, once } = require('node:events');
const { PassThrough } = require('node:stream');
const cp = require('node:child_process');
const fs = require('node:fs');
const https = require('node:https');
const os = require('node:os');
const path = require('node:path');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'texmex-test-'));
// os.tmpdir() reads these, which keeps the extension's files inside scratch
process.env.TMPDIR = process.env.TEMP = process.env.TMP = scratch;

const stub = require('./vscodeStub');
const { WebSocket } = require('ws');

const compiles = [];
let compileMs = 20;
let running = 0;
let maxRunning = 0;

/** Stands in for the compiler: "typesets" by copying the source it was given. */
cp.spawn = (_command, args) => {
    const proc = new EventEmitter();
    const source = args.find(arg => arg.endsWith('.tex'));
    const text = fs.readFileSync(source, 'utf8');
    compiles.push({ time: Date.now(), text, source });
    maxRunning = Math.max(maxRunning, ++running);
    setTimeout(() => {
        running--;
        fs.writeFileSync(source.replace(/\.tex$/, '.pdf'), text);
        proc.emit('close', 0);
    }, compileMs);
    return proc;
};

let downloads = 0;
https.get = (_url, _options, respond) => {
    downloads++;
    const response = new PassThrough();
    response.statusCode = 200;
    response.headers = {};
    setTimeout(() => { respond(response); response.end('not the real engine'); }, 50);
    return new EventEmitter();
};

const extension = require('../out/extension.js');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function until(condition, what) {
    const deadline = Date.now() + 5000;
    while (!condition()) {
        if (Date.now() > deadline) assert.fail(`Timed out waiting for ${what}`);
        await sleep(10);
    }
}

let text = '';
const document = {
    languageId: 'latex',
    fileName: path.join(scratch, 'main.tex'),
    uri: stub.uri(path.join(scratch, 'main.tex')),
    getText: () => text
};
const source = body => `\\documentclass{article}\\begin{document}${body}\\end{document}`;
const type = body => { text = source(body); stub.events.change({ document }); };
const lastShown = () => stub.panels[0].shown.at(-1);
const peerPort = 20000 + (process.pid % 20000);

before(async () => {
    Object.assign(stub.settings, {
        useSystemLatex: true, updateDelay: 20, enablePeerWork: true, peerServerPort: peerPort
    });
    stub.vscode.window.activeTextEditor = { document };
    extension.activate({
        subscriptions: [],
        extensionPath: scratch,
        extensionUri: stub.uri(scratch),
        globalStorageUri: stub.uri(path.join(scratch, 'storage')),
        globalState: { get() {}, update() {} }
    });
    text = source('first');
    stub.commands['texmex.openPreview']();
    await until(() => stub.panels[0]?.shown.length, 'the first preview');
});

beforeEach(async () => {
    await until(() => running === 0, 'compiles to finish');
    await sleep(30);
    compiles.length = 0;
    maxRunning = 0;
    compileMs = 20;
    Object.assign(stub.settings, { useSystemLatex: true, updateDelay: 20 });
});

after(async () => {
    await extension.deactivate();
    fs.rmSync(scratch, { recursive: true, force: true });
});

test('compiles run one at a time and the newest text wins', async () => {
    compileMs = 200;
    for (const body of ['one', 'two', 'three', 'four']) {
        type(body);
        await sleep(45);
    }
    const expected = Buffer.from(source('four')).toString('base64');
    await until(() => lastShown().pdf === expected, 'the newest text');
    assert.equal(maxRunning, 1);
    assert.deepEqual(compiles.map(c => c.text), [source('one'), source('four')]);
});

test('a changed updateDelay applies without a reload', async () => {
    stub.settings.updateDelay = 400;
    const start = Date.now();
    type('delayed');
    await until(() => compiles.length, 'a compile');
    assert.ok(compiles[0].time - start >= 380, `started after ${compiles[0].time - start}ms`);
});

test('high contrast themes get a matching preview', async () => {
    const shownFor = async kind => {
        stub.vscode.window.activeColorTheme = { kind };
        const count = stub.panels[0].shown.length;
        type(`theme ${kind}`);
        await until(() => stub.panels[0].shown.length > count, 'the preview');
        return lastShown().html;
    };
    assert.match(await shownFor(4), /background-color: #ffffff/);
    assert.match(await shownFor(3), /background-color: #1e1e1e/);
    stub.vscode.window.activeColorTheme = { kind: 2 };
});

test('a window with no folder open has its own scratch folder', async () => {
    const { createHash } = require('node:crypto');
    const id = createHash('md5').update(`no-workspace-${process.pid}`).digest('hex').slice(0, 10);
    type('scratch');
    await until(() => compiles.length, 'a compile');
    assert.equal(path.basename(path.dirname(compiles[0].source)), id);
});

test('previewing and reinstalling at once share one engine download', async t => {
    if (!['win32-x64', 'darwin-x64', 'darwin-arm64', 'linux-x64', 'linux-arm64']
        .includes(`${process.platform}-${process.arch}`)) return t.skip('no engine build for this platform');

    stub.settings.useSystemLatex = false;
    const shown = stub.panels[0].shown.length;
    type('needs the engine');
    await until(() => downloads === 1, 'the download');
    stub.commands['texmex.openPreview']();
    type('typed while downloading');
    await until(() => stub.panels[0].shown.length >= shown + 2, 'both results');
    // One per attempt, never overlapping: the fake archive fails its checksum
    assert.equal(downloads, 2);
    for (const { html } of stub.panels[0].shown.slice(shown)) assert.match(html, /checksum mismatch/);

    // Two reinstalls started together
    downloads = 0;
    await Promise.all([
        stub.commands['texmex.redownloadEngine'](),
        stub.commands['texmex.redownloadEngine']()
    ]);
    assert.equal(downloads, 1);
});

test("peer sessions don't echo your own edits", async () => {
    const connect = async () => {
        const socket = new WebSocket(`ws://127.0.0.1:${peerPort}`);
        socket.received = [];
        socket.on('message', data => {
            const message = JSON.parse(data);
            if (message.type === 'change') socket.received.push(message.content);
        });
        await once(socket, 'open');
        socket.send(JSON.stringify({ type: 'join', sessionId: 's' }));
        return socket;
    };
    const [a, b] = [await connect(), await connect()];
    await sleep(50);
    a.send(JSON.stringify({ type: 'change', sessionId: 's', content: 'hello' }));
    await until(() => b.received.length, 'the other peer to hear');
    await sleep(50);
    assert.deepEqual(b.received, ['hello']);
    assert.deepEqual(a.received, []);
    a.close();
    b.close();
});
