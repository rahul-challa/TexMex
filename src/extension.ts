/**
 * TexMex - LaTeX Live Preview Extension for VS Code
 *
 * This extension provides live preview functionality for LaTeX documents,
 * similar to Overleaf, but integrated directly into VS Code.
 *
 * Features:
 * - Live LaTeX preview with automatic updates
 * - Multi-file projects (\input, images, bibliographies)
 * - PDF download functionality
 * - No external runtime dependencies
 */

import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import * as os from 'os';
import * as crypto from 'crypto';
import { PeerCollaborationServer, PeerClient } from './peerServer';
import { getEmbeddedPdfViewerHtml, getErrorHtml, PdfViewerResources } from './pdfViewer';
import { compileLatex, outputChannel } from './latexCompiler';
import { reinstallEngine } from './engineManager';

// Global state
let previewPanel: vscode.WebviewPanel | undefined;
let updateTimeout: NodeJS.Timeout | undefined;
let peerServer: PeerCollaborationServer | undefined;
let peerClient: PeerClient | undefined;
let serverPort: number = 0;
let extensionContext: vscode.ExtensionContext;
/** The document being previewed: the one with \documentclass, not a chapter it pulls in. */
let rootUri: vscode.Uri | undefined;
/** The viewer currently in the panel, if it isn't showing an error or closed. */
let viewer: { isDark: boolean; ready: boolean; pendingPdf?: string } | undefined;
/** Compiles share scratch files, so they run one at a time. Only the newest request waits. */
let isCompiling = false;
let nextCompile: (() => Promise<void>) | undefined;

/**
 * Returns a stable per-workspace scratch directory under the OS temp folder,
 * so TexMex doesn't leave a `.texmex-temp` folder inside the user's project.
 * Windows with no folder open each get their own, keyed by extension host process.
 */
function getTempDir(): string {
    const root = vscode.workspace.rootPath || `no-workspace-${process.pid}`;
    const hash = crypto.createHash('md5').update(root).digest('hex').slice(0, 10);
    const dir = path.join(os.tmpdir(), 'texmex', hash);
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

/**
 * Finds the editor to preview: the active editor if it's a .tex file,
 * otherwise the first visible .tex editor. Falling back like this means
 * the command still works if focus is elsewhere (e.g. the terminal) when
 * a .tex file is already open.
 */
function findTexEditor(): vscode.TextEditor | undefined {
    const isTexDocument = (document: vscode.TextDocument) =>
        document.languageId === 'latex' || document.fileName.toLowerCase().endsWith('.tex');

    const active = vscode.window.activeTextEditor;
    if (active && isTexDocument(active.document)) {
        return active;
    }

    return vscode.window.visibleTextEditors.find(editor => isTexDocument(editor.document));
}

function isDarkTheme(): boolean {
    const { kind } = vscode.window.activeColorTheme;
    return kind === vscode.ColorThemeKind.Dark || kind === vscode.ColorThemeKind.HighContrast;
}

/**
 * True for a file that can't compile by itself (a chapter, say) while the
 * document it belongs to is already being previewed.
 */
function isPartOfPreviewedRoot(document: vscode.TextDocument): boolean {
    return !!rootUri
        && document.uri.toString() !== rootUri.toString()
        && !document.getText().includes('\\documentclass');
}

/** Recompiles the previewed document, picking up files it includes. */
async function refreshRoot() {
    if (!rootUri) return;
    try {
        await updatePreview(await vscode.workspace.openTextDocument(rootUri));
    } catch (error) {
        outputChannel.appendLine(`Couldn't reopen ${rootUri.fsPath}: ${(error as Error).message}`);
    }
}

/**
 * Activates the extension and registers all commands and event handlers.
 * @param context The extension context
 */
export function activate(context: vscode.ExtensionContext) {
    extensionContext = context;

    // Initialize peer server if collaboration is enabled
    const config = vscode.workspace.getConfiguration('texmex');
    const enablePeerWork = config.get<boolean>('enablePeerWork', false);

    if (enablePeerWork) {
        initializePeerServer();
    }

    // Show welcome page on install or update
    const currentVersion = vscode.extensions.getExtension('RahulChalla.texmex')?.packageJSON.version;
    const previousVersion = context.globalState.get<string>('texmexVersion');
    if (currentVersion !== previousVersion) {
        const welcomePath = vscode.Uri.file(path.join(context.extensionPath, 'WELCOME.md'));
        vscode.commands.executeCommand('markdown.showPreview', welcomePath);
        context.globalState.update('texmexVersion', currentVersion);
    }

    // Register commands
    const openPreviewCmd = vscode.commands.registerCommand('texmex.openPreview', () => {
        const editor = findTexEditor();
        if (!editor) {
            vscode.window.showErrorMessage('Open a .tex file first, then run TexMex: Open Live Preview.');
            return;
        }

        if (previewPanel) {
            previewPanel.reveal(vscode.ViewColumn.Two);
        } else {
            createPreviewPanel(context);
        }

        if (isPartOfPreviewedRoot(editor.document)) {
            refreshRoot();
        } else {
            rootUri = editor.document.uri;
            updatePreview(editor.document);
        }
    });

    const joinPeerCmd = vscode.commands.registerCommand('texmex.joinPeerSession', async () => {
        if (!enablePeerWork) {
            vscode.window.showErrorMessage('Peer sessions are experimental and off by default. Turn on texmex.enablePeerWork and reload the window to try them.');
            return;
        }

        const sessionId = await vscode.window.showInputBox({
            prompt: 'Enter peer session ID',
            placeHolder: 'Session ID from your peer'
        });

        if (sessionId) {
            connectToPeerSession(sessionId);
        }
    });

    const createPeerSessionCmd = vscode.commands.registerCommand('texmex.createPeerSession', () => {
        if (!peerServer) {
            vscode.window.showErrorMessage('Peer sessions are experimental and off by default. Turn on texmex.enablePeerWork and reload the window to try them.');
            return;
        }

        const sessionId = generateSessionId();
        vscode.window.showInformationMessage(
            `Peer Session Created: ${sessionId}`,
            'Copy'
        ).then(action => {
            if (action === 'Copy') {
                vscode.env.clipboard.writeText(sessionId);
                vscode.window.showInformationMessage('Session ID copied to clipboard!');
            }
        });
    });

    const redownloadEngineCmd = vscode.commands.registerCommand('texmex.redownloadEngine', async () => {
        try {
            await vscode.window.withProgress(
                { location: vscode.ProgressLocation.Notification, title: 'TexMex: Reinstalling LaTeX engine…' },
                () => reinstallEngine(context)
            );
            vscode.window.showInformationMessage('TexMex: LaTeX engine reinstalled successfully.');
        } catch (error) {
            vscode.window.showErrorMessage(`TexMex: Failed to reinstall LaTeX engine: ${(error as Error).message}`);
        }
    });

    const showOutputLogCmd = vscode.commands.registerCommand('texmex.showOutputLog', () => {
        outputChannel.show();
    });

    // Watch for document changes
    const changeDisposable = vscode.workspace.onDidChangeTextDocument(event => {
        if (previewPanel && event.document === vscode.window.activeTextEditor?.document
            && !isPartOfPreviewedRoot(event.document)) {
            if (updateTimeout) {
                clearTimeout(updateTimeout);
            }
            updateTimeout = setTimeout(() => {
                if (event.document.fileName.toLowerCase().endsWith('.tex')) {
                    rootUri = event.document.uri;
                }
                updatePreview(event.document);
            }, vscode.workspace.getConfiguration('texmex').get('updateDelay', 1000));
        }

        // Broadcast changes to peers
        if (peerClient && event.document === vscode.window.activeTextEditor?.document) {
            peerClient.send({
                type: 'change',
                content: event.document.getText()
            });
        }
    });

    // The engine reads included files from disk, so they show up once saved
    const saveDisposable = vscode.workspace.onDidSaveTextDocument(document => {
        if (previewPanel && /\.(tex|bib|sty|cls)$/i.test(document.fileName) && isPartOfPreviewedRoot(document)) {
            refreshRoot();
        }
    });

    context.subscriptions.push(
        openPreviewCmd,
        joinPeerCmd,
        createPeerSessionCmd,
        redownloadEngineCmd,
        showOutputLogCmd,
        changeDisposable,
        saveDisposable,
        outputChannel
    );
}

async function initializePeerServer() {
    try {
        peerServer = new PeerCollaborationServer();
        serverPort = await peerServer.start(vscode.workspace.getConfiguration('texmex').get<number>('peerServerPort', 3000));
        console.log(`TexMex peer server started on port ${serverPort}`);
    } catch (error) {
        console.error('Failed to start peer server:', error);
    }
}

async function connectToPeerSession(sessionId: string) {
    try {
        if (!peerClient) {
            peerClient = new PeerClient();
        }

        const wsUrl = `ws://127.0.0.1:${serverPort}`;
        await peerClient.connect(wsUrl, sessionId, () => {
            vscode.window.showInformationMessage('Connected to peer session!');
        });

        // Handle peer messages
        peerClient.on('change', (message) => {
            if (message.content && previewPanel) {
                // Update preview with peer's changes
                const tempDir = getTempDir();
                const tempFile = path.join(tempDir, 'peer-sync.tex');
                fs.writeFileSync(tempFile, message.content);
                updatePreviewWithFile(tempFile);
            }
        });
    } catch (error) {
        vscode.window.showErrorMessage(`Failed to connect to peer session: ${error}`);
    }
}

function generateSessionId(): string {
    return `session-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
}

/**
 * Creates a new preview panel with message handling.
 * @param context The extension context
 */
function createPreviewPanel(context: vscode.ExtensionContext) {
    previewPanel = vscode.window.createWebviewPanel(
        'texmexPreview',
        'LaTeX Preview',
        vscode.ViewColumn.Two,
        {
            enableScripts: true,
            retainContextWhenHidden: true,
            enableCommandUris: true,
            localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'out')]
        }
    );

    previewPanel.iconPath = vscode.Uri.file(
        path.join(context.extensionPath, 'assets', 'logo.png')
    );

    previewPanel.onDidDispose(() => {
        previewPanel = undefined;
        viewer = undefined;
    });

    // Handle messages from the webview
    previewPanel.webview.onDidReceiveMessage(
        async message => {
            if (message.command === 'ready') {
                if (!viewer || !previewPanel) return;
                viewer.ready = true;
                if (viewer.pendingPdf) {
                    previewPanel.webview.postMessage({ command: 'showPdf', pdf: viewer.pendingPdf });
                    viewer.pendingPdf = undefined;
                }
            } else if (message.command === 'downloadPDF') {
                await handlePdfDownload();
            } else if (message.command === 'openSettings') {
                await vscode.commands.executeCommand('workbench.action.openSettings', '@ext:RahulChalla.texmex');
            }
        },
        undefined,
        context.subscriptions
    );
}

/**
 * Builds the webview-safe resource URIs pdf.js needs, and its CSP source.
 */
function getPdfViewerResources(context: vscode.ExtensionContext, webview: vscode.Webview): PdfViewerResources {
    const vendorDir = vscode.Uri.joinPath(context.extensionUri, 'out', 'vendor', 'pdfjs');
    return {
        pdfJsUri: webview.asWebviewUri(vscode.Uri.joinPath(vendorDir, 'pdf.min.mjs')).toString(),
        pdfWorkerUri: webview.asWebviewUri(vscode.Uri.joinPath(vendorDir, 'pdf.worker.min.mjs')).toString(),
        cspSource: webview.cspSource
    };
}

/**
 * Handles the PDF download process.
 * Shows a save dialog and copies the PDF to the selected location.
 */
async function handlePdfDownload() {
    try {
        const pdfPath = path.join(getTempDir(), 'temp.pdf');
        if (!fs.existsSync(pdfPath)) {
            vscode.window.showErrorMessage('PDF file not found');
            return;
        }

        const savePath = await vscode.window.showSaveDialog({
            defaultUri: vscode.Uri.file(path.join(vscode.workspace.rootPath || '', 'document.pdf')),
            filters: {
                'PDF files': ['pdf']
            }
        });
        
        if (savePath) {
            fs.copyFileSync(pdfPath, savePath.fsPath);
            vscode.window.showInformationMessage(`PDF saved to ${savePath.fsPath}`);
        }
    } catch (error) {
        vscode.window.showErrorMessage(`Failed to save PDF: ${error}`);
    }
}

/**
 * Shows a compiled PDF. Reuses the viewer when there is one, so the reader
 * keeps their page, zoom and scroll position.
 */
async function showPdf(panel: vscode.WebviewPanel, pdfPath: string) {
    const pdf = await convertPdfToBase64(pdfPath);
    const isDark = isDarkTheme();

    if (viewer && viewer.isDark === isDark) {
        if (viewer.ready) {
            panel.webview.postMessage({ command: 'showPdf', pdf });
        } else {
            viewer.pendingPdf = pdf;
        }
        return;
    }

    viewer = { isDark, ready: false };
    panel.webview.html = getEmbeddedPdfViewerHtml(pdf, isDark, getPdfViewerResources(extensionContext, panel.webview));
}

/** Replaces the viewer with an error message. */
function showError(panel: vscode.WebviewPanel, error: Error) {
    viewer = undefined;
    panel.webview.html = getErrorHtml(error, isDarkTheme());
}

/**
 * Runs a compile once the current one finishes. A newer request replaces one
 * that's still waiting, so fast typing never builds up a queue.
 */
async function queueCompile(compile: () => Promise<void>) {
    nextCompile = compile;
    if (isCompiling) return;

    isCompiling = true;
    try {
        while (nextCompile) {
            const current: () => Promise<void> = nextCompile;
            nextCompile = undefined;
            await current();
        }
    } finally {
        isCompiling = false;
    }
}

/**
 * Updates the preview panel with the latest compiled PDF.
 * @param document The current LaTeX document
 */
function updatePreview(document: vscode.TextDocument): Promise<void> {
    return queueCompile(() => compileDocument(document));
}

async function compileDocument(document: vscode.TextDocument) {
    if (!previewPanel) return;

    const content = document.getText();
    const tempDir = getTempDir();
    const tempFile = path.join(tempDir, 'temp.tex');

    try {
        // Write content to temp file
        fs.writeFileSync(tempFile, content);

        const sourceDir = document.uri.scheme === 'file' ? path.dirname(document.uri.fsPath) : undefined;
        const result = await compileLatex(extensionContext, tempFile, tempDir, sourceDir);

        if (!previewPanel) return; // closed while compiling

        if (result.success && result.pdfPath) {
            await showPdf(previewPanel, result.pdfPath);
        } else {
            showError(previewPanel, new Error(result.message));
        }
    } catch (error) {
        if (previewPanel) showError(previewPanel, error as Error);
    }
}

/**
 * Updates preview from a specific file (used for peer sync).
 * @param filePath Path to the LaTeX file to compile
 */
function updatePreviewWithFile(filePath: string): Promise<void> {
    return queueCompile(() => compileFile(filePath));
}

async function compileFile(filePath: string) {
    if (!previewPanel) return;

    const tempDir = path.dirname(filePath);

    try {
        const result = await compileLatex(extensionContext, filePath, tempDir);

        if (!previewPanel) return; // closed while compiling

        if (result.success && result.pdfPath) {
            await showPdf(previewPanel, result.pdfPath);
        } else {
            showError(previewPanel, new Error(result.message));
        }
    } catch (error) {
        if (previewPanel) showError(previewPanel, error as Error);
    }
}


/**
 * Converts a PDF file to base64 string.
 * @param pdfPath Path to the PDF file
 * @returns Base64 encoded string of the PDF
 */
async function convertPdfToBase64(pdfPath: string): Promise<string> {
    const pdfBuffer = fs.readFileSync(pdfPath);
    return pdfBuffer.toString('base64');
}


/**
 * Deactivates the extension and cleans up resources.
 */
export async function deactivate() {
    if (updateTimeout) {
        clearTimeout(updateTimeout);
    }

    if (peerClient) {
        peerClient.disconnect();
    }

    if (peerServer) {
        await peerServer.stop();
    }

    // Nothing will reuse the scratch folder of a window that had no folder open
    if (!vscode.workspace.rootPath) {
        try {
            fs.rmSync(getTempDir(), { recursive: true, force: true });
        } catch {
            // A compile may still have files open; the OS clears its temp folder
        }
    }
} 