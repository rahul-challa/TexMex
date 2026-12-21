// A minimal stand-in for the `vscode` module, so tests can drive the built
// extension from plain Node. Import this before requiring out/extension.js.
const Module = require('module');
const path = require('path');

const commands = {};
const events = {};
const settings = {};
const log = [];
const errors = [];
const panels = [];

const uri = fsPath => ({ scheme: 'file', fsPath, toString: () => fsPath });

function createWebviewPanel() {
    const panel = { shown: [], reveal() {}, onDidDispose() {} };
    panel.webview = {
        cspSource: 'stub',
        asWebviewUri: u => u,
        onDidReceiveMessage: handler => { panel.receive = handler; },
        postMessage: message => { panel.shown.push(message); },
        set html(value) {
            panel.shown.push({ html: value });
            if (value.includes('acquireVsCodeApi')) setImmediate(() => panel.receive({ command: 'ready' }));
        }
    };
    panels.push(panel);
    return panel;
}

const vscode = {
    workspace: {
        rootPath: undefined,
        // Like VS Code, a configuration object is a snapshot
        getConfiguration: () => {
            const snapshot = { ...settings };
            return { get: (key, fallback) => snapshot[key] ?? fallback };
        },
        onDidChangeTextDocument: handler => { events.change = handler; },
        onDidSaveTextDocument: handler => { events.save = handler; },
        openTextDocument: async () => undefined
    },
    window: {
        activeTextEditor: undefined,
        visibleTextEditors: [],
        activeColorTheme: { kind: 2 },
        createOutputChannel: () => ({
            append() {},
            appendLine: text => { log.push({ time: Date.now(), text }); }
        }),
        createWebviewPanel,
        showErrorMessage: message => { errors.push(message); },
        showInformationMessage: async () => undefined,
        withProgress: async (_options, task) => task({ report() {} }, { onCancellationRequested() {} })
    },
    commands: {
        registerCommand: (name, handler) => { commands[name] = handler; },
        executeCommand: async () => undefined
    },
    extensions: { getExtension: () => undefined },
    env: {},
    ViewColumn: { Two: 2 },
    ProgressLocation: { Notification: 15 },
    ColorThemeKind: { Light: 1, Dark: 2, HighContrast: 3, HighContrastLight: 4 },
    Uri: { file: uri, joinPath: (base, ...parts) => uri(path.join(base.fsPath, ...parts)) }
};

const load = Module._load;
Module._load = function (request, ...rest) {
    return request === 'vscode' ? vscode : load.call(this, request, ...rest);
};

module.exports = { vscode, commands, events, settings, log, errors, panels, uri };
