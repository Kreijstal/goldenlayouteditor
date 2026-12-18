// --- Terminal Plugin ---
const { registerPlugin } = require('./plugins');
const { createLogger } = require('./debug');
const { attachKittyClipboard } = require('./terminal-clipboard');
const log = createLogger('Terminal');

const XTERM_VERSION = '5.5.0';
const FIT_VERSION = '0.10.0';
const IMAGE_VERSION = '0.8.0';
const CLIPBOARD_VERSION = '0.1.0';

let Terminal = null;
let FitAddon = null;
let ImageAddon = null;
let ClipboardAddon = null;
let _initPromise = null;

async function ensureXtermLoaded() {
    if (Terminal) return;
    if (_initPromise) return _initPromise;

    _initPromise = (async () => {
        log.log('Loading xterm.js from esm.sh...');

        const link = document.createElement('link');
        link.rel = 'stylesheet';
        link.href = `https://esm.sh/@xterm/xterm@${XTERM_VERSION}/css/xterm.css`;
        document.head.appendChild(link);

        const [xtermMod, fitMod, imageMod, clipboardMod] = await Promise.all([
            import(`https://esm.sh/@xterm/xterm@${XTERM_VERSION}`),
            import(`https://esm.sh/@xterm/addon-fit@${FIT_VERSION}`),
            import(`https://esm.sh/@xterm/addon-image@${IMAGE_VERSION}`).catch(() => null),
            import(`https://esm.sh/@xterm/addon-clipboard@${CLIPBOARD_VERSION}`).catch(() => null),
        ]);

        Terminal = xtermMod.Terminal;
        FitAddon = fitMod.FitAddon;
        if (imageMod) ImageAddon = imageMod.ImageAddon;
        if (clipboardMod) ClipboardAddon = clipboardMod.ClipboardAddon;

        log.log('xterm.js loaded:', XTERM_VERSION);
    })();

    return _initPromise;
}

// An xterm in `el` that fits it, refitting when the panel resizes
function makeTerminal(el, container, onResize) {
    const terminal = new Terminal({
        cursorBlink: true,
        fontSize: 13,
        fontFamily: "'Cascadia Code', 'Fira Code', 'Consolas', 'Courier New', monospace",
        theme: {
            background: '#1e1e1e',
            foreground: '#d4d4d4',
            cursor: '#aeafad',
        },
        allowProposedApi: true,
        // CSI 14 t / 16 t: what runs in the terminal (screen, image tools)
        // can ask the size in pixels, to lay out sixel images
        windowOptions: { getWinSizePixels: true, getCellSizePixels: true },
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);

    if (ImageAddon) {
        try {
            terminal.loadAddon(new ImageAddon());
        } catch (e) {
            log.warn('Image addon failed:', e);
        }
    }

    // OSC 52: what runs in the terminal (vim, tmux, ssh sessions) can copy to the
    // clipboard, but not read it: a query is answered with nothing
    if (ClipboardAddon) {
        try {
            terminal.loadAddon(new ClipboardAddon(undefined, {
                readText: () => '',
                writeText: (selection, text) => navigator.clipboard.writeText(text).catch(e => log.warn('OSC 52 copy failed:', e)),
            }));
        } catch (e) {
            log.warn('Clipboard addon failed:', e);
        }
    }

    terminal.open(el);
    const detachClipboard = attachKittyClipboard(terminal, el);
    container.on('destroy', detachClipboard);

    // Let the terminal handle Ctrl+key combos instead of the browser
    terminal.attachCustomKeyEventHandler((e) => {
        if (e.ctrlKey && e.type === 'keydown') {
            // Allow browser Ctrl+Shift+I (dev tools) and Ctrl+Shift+J (console)
            if (e.shiftKey && (e.key === 'I' || e.key === 'J')) return false;
            // Copy: Ctrl+Shift+C, or Ctrl+C while text is selected (without a
            // selection Ctrl+C interrupts, as always)
            if (e.key.toLowerCase() === 'c' && !e.altKey && (e.shiftKey || terminal.hasSelection())) {
                const text = terminal.getSelection();
                if (text) navigator.clipboard.writeText(text).catch(err => log.warn('Copy failed:', err));
                if (!e.shiftKey) terminal.clearSelection();
                e.preventDefault();
                return false;
            }
            // Paste: Ctrl+Shift+V, left to the browser's paste event
            if (e.shiftKey && e.key.toLowerCase() === 'v') return false;
            // Everything else (Ctrl+R, Ctrl+C, Ctrl+D, etc.) goes to terminal
            return true;
        }
        return true;
    });

    const fit = () => { try { fitAddon.fit(); } catch (e) { /* not laid out */ } };
    // Every size change (the first fit, panel or window resizes, the web font
    // arriving and changing the cell size) reaches the shell
    if (onResize) terminal.onResize(onResize);
    fit();
    setTimeout(fit, 50);
    if (document.fonts) document.fonts.ready.then(fit);
    container.on('resize', fit);
    if (typeof ResizeObserver !== 'undefined') {
        const sizes = new ResizeObserver(fit);
        sizes.observe(el);
        container.on('destroy', () => sizes.disconnect());
    }
    return { terminal, fit };
}

class TerminalComponent {
    constructor(container, state) {
        this.rootElement = container.element;
        this.rootElement.style.cssText = 'background:#1e1e1e;padding:0;overflow:hidden;';
        this.wsClient = this.constructor._wsClient;
        this.cwd = state.cwd;
        this.sessionId = state.sessionId || ('pty-' + Date.now() + '-' + Math.random().toString(36).substr(2, 5));
        this.terminal = null;
        this.fitAddon = null;
        this._msgHandler = null;

        this._init(container);
    }

    async _init(container) {
        try {
            await ensureXtermLoaded();
        } catch (err) {
            this.rootElement.innerHTML = `<div style="padding:20px;color:#f88;">Failed to load xterm.js: ${err.message}</div>`;
            return;
        }

        const { terminal, fit } = makeTerminal(this.rootElement, container, () => this._sendResize());
        this.terminal = terminal;
        this.fitAddon = { fit };

        if (this.wsClient && this.wsClient.isConnected()) {
            await this._connectPTY();
        } else {
            this._startLocalMode();
        }

        container.on('destroy', () => this._destroy());
    }

    async _connectPTY() {
        const dims = this.fitAddon ? { cols: this.terminal.cols, rows: this.terminal.rows } : {};

        try {
            const result = await this.wsClient.wsRequest({
                type: 'termSpawn',
                sessionId: this.sessionId,
                ...(this.cwd ? { cwd: this.cwd } : {}),
                ...dims,
            });

            if (result.error) {
                log.warn('PTY spawn failed:', result.error);
                this._startLocalMode();
                return;
            }

            log.log('PTY connected:', this.sessionId);
            // The panel may have been resized while the shell was starting
            this._sendResize();

            this.terminal.onData((data) => {
                if (this.wsClient.isConnected()) {
                    this.wsClient.wsRawSend({ type: 'termInput', sessionId: this.sessionId, data });
                }
            });

            this._msgHandler = (msg) => {
                if (msg.type === 'termData' && msg.sessionId === this.sessionId) {
                    this.terminal.write(msg.data);
                }
                if (msg.type === 'termExit' && msg.sessionId === this.sessionId) {
                    this.terminal.writeln('\r\n\x1b[33m[Process exited]\x1b[0m');
                }
            };
            this.wsClient.addMessageListener(this._msgHandler);

        } catch (err) {
            log.warn('PTY connection failed:', err);
            this._startLocalMode();
        }
    }

    // No server PTY: a shell running in the browser instead (Wanix)
    async _startLocalMode() {
        this.terminal.writeln('No server connection: starting a shell in the browser (Wanix).');
        try {
            const { attachShell } = await require('./lazy-viewers').loadModule('wanix-plugin');
            const detach = await attachShell(this.terminal);
            if (this._destroyed) detach();
            else this._detachShell = detach;
        } catch (err) {
            log.warn('Wanix failed:', err);
            this.terminal.writeln(`\x1b[31mThe in-browser shell did not start: ${err.message || err}\x1b[0m`);
        }
    }

    _sendResize() {
        if (this.wsClient && this.wsClient.isConnected() && this.terminal) {
            this.wsClient.wsRawSend({
                type: 'termResize',
                sessionId: this.sessionId,
                cols: this.terminal.cols,
                rows: this.terminal.rows,
            });
        }
    }

    _destroy() {
        this._destroyed = true;
        if (this._detachShell) this._detachShell();
        if (this._msgHandler) {
            this.wsClient.removeMessageListener(this._msgHandler);
        }
        if (this.wsClient && this.wsClient.isConnected()) {
            this.wsClient.wsRawSend({ type: 'termKill', sessionId: this.sessionId });
        }
        if (this.terminal) {
            this.terminal.dispose();
        }
        log.log('Terminal destroyed:', this.sessionId);
    }
}

// Register as plugin
registerPlugin({
    id: 'terminal',
    name: 'Terminal',
    components: {
        terminal: TerminalComponent,
    },
    toolbarButtons: [
        { label: '>_', title: 'Open Terminal', style: 'font-family:monospace;font-weight:bold;' },
    ],
    init(ctx) {
        // Inject wsClient into the component class so constructor can access it
        TerminalComponent._wsClient = ctx.wsClient;
    },
});

module.exports = { ensureXtermLoaded, makeTerminal };
