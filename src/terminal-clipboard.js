// kitty's clipboard protocol (OSC 5522) on an xterm.js terminal, with the paste
// events mode (?5522): https://sw.kovidgoyal.net/kitty/clipboard/ and
// https://rockorager.dev/misc/bracketed-paste-mime/
//
// - Paste (Ctrl+Shift+V) while a program has ?5522 set: the program is sent the
//   MIME types pasted (an image as image/png, say) and a one-time password, and
//   reads the ones it wants with it.
// - A read without such a password is refused (EPERM), as OSC 52 reads are: a
//   program cannot look at the clipboard unasked. Listing the types is allowed.
// - Writes go to the browser clipboard, for the types a browser can hold.
const { createLogger } = require('./debug');
const log = createLogger('Terminal');

const MODE = 5522;
const CHUNK = 4096;                 // bytes per DATA packet, before base64
const MAX_WRITE = 64 * 1024 * 1024; // the least the spec lets a terminal accept
const B64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const enc = new TextEncoder(), dec = new TextDecoder();
function toBase64(bytes) {
    let s = '';
    for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(s);
}
// null when not valid, padded base64 (the spec has invalid data rejected)
function fromBase64(text) {
    if (!B64.test(text)) return null;
    const s = atob(text), out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
}
const textB64 = s => toBase64(enc.encode(s));
const b64Text = s => { const b = s == null ? null : fromBase64(s); return b && dec.decode(b); };

// "type=read:mime=…" → { type: 'read', mime: '…' }
function parseMeta(meta) {
    const out = {};
    for (const kv of meta.split(':')) {
        const at = kv.indexOf('=');
        if (at > 0) out[kv.slice(0, at)] = kv.slice(at + 1);
    }
    return out;
}

function attachKittyClipboard(terminal, el) {
    let pasteEvents = false;
    const tokens = new Map(); // one-time password → { types, data: Map(type → () => Promise<Uint8Array>) }
    let write = null;         // the write being received: { loc, id, parts: Map(type → [Uint8Array]), aliases, size, failed }

    const send = (meta, payload) => terminal.input(`\x1b]5522;${meta}${payload != null ? ';' + payload : ''}\x1b\\`, false);
    const reply = (meta, id) => meta + (id ? ':id=' + id : '');

    async function sendRead(id, entries, extra = '') {
        send(reply('type=read:status=OK' + extra, id));
        for (const [type, bytes] of entries) {
            const mime = 'mime=' + textB64(type);
            if (!bytes.length) send(reply(`type=read:status=DATA:${mime}` + extra, id), '');
            for (let i = 0; i < bytes.length; i += CHUNK) {
                send(reply(`type=read:status=DATA:${mime}` + extra, id), toBase64(bytes.subarray(i, i + CHUNK)));
            }
        }
        send(reply('type=read:status=DONE' + extra, id));
    }

    async function onRead(m, payload, id) {
        if (m.loc === 'primary') { send(reply('type=read:status=ENOSYS', id)); return; }
        const asked = b64Text(payload);
        if (asked == null) return; // invalid base64: ignored, as the spec says
        const wanted = asked.split(/\s+/).filter(Boolean);
        const pw = b64Text(m.pw), name = b64Text(m.name);
        const pasted = pw && name ? tokens.get(pw) : null;
        if (wanted.length === 1 && wanted[0] === '.') {
            // Which types there are: allowed without asking
            let types = pasted?.types;
            if (!types) {
                try { types = [...new Set((await navigator.clipboard.read()).flatMap(item => item.types))]; }
                catch { send(reply('type=read:status=EPERM', id)); return; }
            }
            await sendRead(id, [['.', enc.encode(types.join(' '))]]);
            return;
        }
        if (!pasted) { send(reply('type=read:status=EPERM', id)); return; }
        tokens.delete(pw);
        const entries = [];
        for (const type of wanted) {
            const get = pasted.data.get(type);
            if (get) entries.push([type, await get()]);
        }
        await sendRead(id, entries);
    }

    async function finishWrite(w) {
        const blobs = {};
        const put = (type, parts) => {
            if (ClipboardItem.supports ? ClipboardItem.supports(type) : /^(text\/plain|text\/html|image\/png)$/.test(type)) {
                blobs[type] = new Blob(parts, { type });
            }
        };
        for (const [type, chunks] of w.parts) {
            const text = fromBase64(chunks.join(''));
            if (!text) { send(reply('type=write:status=EINVAL', w.id)); return; }
            put(type, [text]);
            for (const alias of w.aliases.get(type) || []) put(alias, [text]);
        }
        if (!Object.keys(blobs).length) { send(reply('type=write:status=EIO', w.id)); return; }
        try {
            await navigator.clipboard.write([new ClipboardItem(blobs)]);
            send(reply('type=write:status=DONE', w.id));
        } catch (err) {
            log.warn('OSC 5522 copy failed:', err);
            send(reply('type=write:status=EPERM', w.id));
        }
    }

    function onWrite(m, payload, id) {
        if (m.type === 'write') {
            write = { id, parts: new Map(), aliases: new Map(), size: 0, failed: m.loc === 'primary' };
            if (write.failed) send(reply('type=write:status=ENOSYS', id));
            return;
        }
        if (!write || write.failed) return;
        const fail = status => { write.failed = true; send(reply('type=write:status=' + status, write.id)); };
        const type = m.mime != null ? b64Text(m.mime) : null;
        if (m.mime != null && !type) { fail('EINVAL'); return; }
        if (m.type === 'walias') {
            const names = b64Text(payload || '');
            if (!type || names == null) { fail('EINVAL'); return; }
            write.aliases.set(type, names.split(/\s+/).filter(Boolean));
        } else if (m.type === 'wdata' && type) {
            // Base64 of a type's chunks is checked once they are all in
            if (!/^[A-Za-z0-9+/=]*$/.test(payload || '')) { fail('EINVAL'); return; }
            write.size += (payload || '').length * 3 / 4;
            if (write.size > MAX_WRITE) { fail('EFBIG'); return; }
            if (!write.parts.has(type)) write.parts.set(type, []);
            write.parts.get(type).push(payload || '');
        } else if (m.type === 'wdata') {
            const w = write; write = null;
            finishWrite(w);
        }
    }

    const osc = terminal.parser.registerOscHandler(MODE, data => {
        const at = data.indexOf(';');
        const m = parseMeta(at < 0 ? data : data.slice(0, at));
        const payload = at < 0 ? null : data.slice(at + 1);
        const id = (m.id || '').replace(/[^a-zA-Z0-9\-_+.]/g, '');
        if (m.type === 'read') onRead(m, payload || '', id).catch(err => log.warn('OSC 5522 read failed:', err));
        else if (m.type === 'write' || m.type === 'wdata' || m.type === 'walias') onWrite(m, payload, id);
        return true;
    });

    // DECSET/DECRST ?5522; xterm.js goes on to handle the other modes of the sequence
    const setMode = on => params => {
        if (!params.includes(MODE)) return false;
        pasteEvents = on;
        return params.length === 1;
    };
    const decset = terminal.parser.registerCsiHandler({ prefix: '?', final: 'h' }, setMode(true));
    const decrst = terminal.parser.registerCsiHandler({ prefix: '?', final: 'l' }, setMode(false));
    // DECRQM: 1 set, 2 reset
    const decrqm = terminal.parser.registerCsiHandler({ prefix: '?', intermediates: '$', final: 'p' }, params => {
        if (params[0] !== MODE) return false;
        terminal.input(`\x1b[?${MODE};${pasteEvents ? 1 : 2}$y`, false);
        return true;
    });
    // A paste while the mode is set: the types, and a password to read them with,
    // instead of the text. What was pasted is kept for that read.
    const onPaste = e => {
        if (!pasteEvents || !e.clipboardData) return;
        e.preventDefault();
        e.stopImmediatePropagation();
        const data = new Map();
        for (const item of e.clipboardData.items) {
            if (item.kind === 'file') {
                const file = item.getAsFile();
                if (file && !data.has(file.type || item.type)) data.set(file.type || item.type, async () => new Uint8Array(await file.arrayBuffer()));
            } else if (!data.has(item.type)) {
                const text = e.clipboardData.getData(item.type);
                data.set(item.type, async () => enc.encode(text));
            }
        }
        // Ctrl+Shift+V is the browser's paste as plain text, whose event leaves
        // images out: the clipboard itself has them
        const more = navigator.clipboard?.read ? navigator.clipboard.read().catch(() => []) : Promise.resolve([]);
        more.then(items => {
            for (const item of items) {
                for (const type of item.types) {
                    if (!data.has(type)) data.set(type, async () => new Uint8Array(await (await item.getType(type)).arrayBuffer()));
                }
            }
            const pw = crypto.randomUUID();
            const types = [...data.keys()];
            tokens.set(pw, { types, data });
            // Unused passwords do not pile up
            if (tokens.size > 8) tokens.delete(tokens.keys().next().value);
            sendRead('', [['.', enc.encode(types.join(' '))]], ':pw=' + textB64(pw));
        });
    };
    el.addEventListener('paste', onPaste, true);

    return () => {
        osc.dispose(); decset.dispose(); decrst.dispose(); decrqm.dispose();
        el.removeEventListener('paste', onPaste, true);
    };
}

module.exports = { attachKittyClipboard };
