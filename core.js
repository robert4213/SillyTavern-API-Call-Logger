// API 请求记录器 —— 核心逻辑（不依赖 SillyTavern，可以单独在测试页里加载）
// 职责：包装 fetch / XMLHttpRequest、识别大模型请求、去除密钥、拼接流式回复、写入 IndexedDB。
// 原则：包装层只读取和克隆，原样转发；自己的任何错误都吞掉，绝不影响原请求。

const SELF_DIR = new URL('.', import.meta.url).href;
const WIN_MARK = '__apiCallLoggerInstalled';
const IFRAME_MARK = Symbol.for('apiCallLogger.iframeHooked');
const XHR_STATE = Symbol.for('apiCallLogger.xhr');

// ---------------------------------------------------------------- 去除密钥
// 规则：密钥、密码类内容整项删除，不留打码占位，也不留“删过什么”的标记。

const SENSITIVE_HEADER = /^(authorization|proxy-authorization|cookie|set-cookie|x-csrf-token)$|api[-_]?key|token|secret|password|credential/i;
const SENSITIVE_PARAM = /^(key|api[-_]?key|apikey|token|access[-_]?token|secret|password|auth|sig|signature)$/i;
const NOT_SENSITIVE_FIELD = /^(max|min|bos|eos|pad|stop|ban|banned|add_bos|skip_special|max_new|num|prompt|completion|total|input|output|reasoning)_?tokens?$/i;

export function isSensitiveField(name) {
    const k = String(name);
    if (NOT_SENSITIVE_FIELD.test(k)) return false;
    return /(api[_-]?key|apikey|secret|password|passwd|access[_-]?token|refresh[_-]?token|authorization|cookie|credential)s?$/i.test(k)
        || /(^|[_-])(key|token|auth)$/i.test(k);
}

const NAMES = 'authorization|proxy[-_]authorization|x-api-key|x-goog-api-key|api[-_]?key|apikey|proxy_password|password|passwd|secret|access_token|refresh_token|cookie|x-csrf-token';
const PARAMS = 'key|api[-_]?key|apikey|token|access_token|secret|password';

// 在任何地方删除都不会破坏 JSON 结构的规则（只删字符串内部的字符）
const TOKEN_RULES = [
    /\b(?:Bearer|Basic)\s+[^\s"'\\,;]{6,}/gi,
    /\bsk-[A-Za-z0-9_\-]{8,}/g,
    /\bAIza[0-9A-Za-z_\-]{20,}/g,
];
// 只用于普通文本（YAML 头部、表单、非 JSON 请求体、报错信息等）
const PAIR_RULES = [
    // 整行是“名字: 值”的，整行删掉（例如 custom_include_headers 里的 Authorization 行）
    new RegExp(String.raw`^[ \t]*["']?(?:${NAMES})["']?[ \t]*[:=].*(?:\r?\n|$)`, 'gim'),
    // 行内的“名字: 值”/“名字=值”，连名字一起删掉
    new RegExp(String.raw`["']?\b(?:${NAMES})["']?\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;&}]+)\s*[,;]?`, 'gi'),
    // 文本里 URL 的查询参数
    new RegExp(String.raw`[?&](?:${PARAMS})=[^&#\s"'\\]*`, 'gi'),
];

function escapeRegExp(s) { return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); }

function removeKnown(str, secrets) {
    let out = str;
    if (secrets) {
        for (const s of secrets) {
            if (typeof s === 'string' && s.length >= 6) {
                out = out.replace(new RegExp(escapeRegExp(s), 'g'), '');
                const jsonEscaped = JSON.stringify(s).slice(1, -1);
                if (jsonEscaped !== s) out = out.replace(new RegExp(escapeRegExp(jsonEscaped), 'g'), '');
            }
        }
    }
    for (const re of TOKEN_RULES) out = out.replace(re, '');
    return out;
}

/** 把字符串里所有像密钥的内容直接删掉；secrets 里是本次请求已知的密钥原文。 */
export function scrubString(str, secrets) {
    if (typeof str !== 'string' || !str) return str;
    let out = removeKnown(str, secrets);
    for (const re of PAIR_RULES) out = out.replace(re, '');
    return out;
}

function collectSecretValue(v, secrets) {
    if (v == null) return;
    if (typeof v === 'object') {
        try { for (const x of Object.values(v)) collectSecretValue(x, secrets); } catch { /* ignore */ }
        return;
    }
    const s = String(v).trim();
    if (!s) return;
    secrets.add(s);
    const m = s.match(/^(?:Bearer|Basic)\s+(.+)$/i);
    if (m) secrets.add(m[1].trim());
}

/** 深拷贝并去除密钥：敏感字段整个键删掉，其余字符串再按规则过一遍。 */
export function redactDeep(value, secrets, depth = 0) {
    if (depth > 64) return '[深度过大，已省略]';
    if (typeof value === 'string') return scrubString(value, secrets);
    if (Array.isArray(value)) return value.map(v => redactDeep(v, secrets, depth + 1));
    if (value && typeof value === 'object') {
        const out = {};
        for (const [k, v] of Object.entries(value)) {
            if (isSensitiveField(k)) { collectSecretValue(v, secrets); continue; }
            out[k] = redactDeep(v, secrets, depth + 1);
        }
        return out;
    }
    return value;
}

export function redactHeaders(headers, secrets) {
    const out = {};
    const entries = Object.entries(headers || {});
    for (const [k, v] of entries) if (SENSITIVE_HEADER.test(k)) collectSecretValue(v, secrets);
    for (const [k, v] of entries) if (!SENSITIVE_HEADER.test(k)) out[k] = scrubString(String(v), secrets);
    return out;
}

export function redactUrl(url, secrets) {
    try {
        const u = new URL(url, globalThis.location?.href);
        for (const [k, v] of [...u.searchParams.entries()]) {
            if (SENSITIVE_PARAM.test(k)) { collectSecretValue(v, secrets); u.searchParams.delete(k); }
        }
        if (u.username || u.password) {
            collectSecretValue(u.password, secrets); collectSecretValue(u.username, secrets);
            u.username = ''; u.password = '';
        }
        return removeKnown(u.href, secrets);
    } catch {
        return scrubString(String(url), secrets);
    }
}

/** 最后一道保险：整条记录序列化后，再删一遍已知密钥原文和 Bearer/sk-/AIza 格式的内容。 */
export function finalSweep(record, secrets) {
    const json = JSON.stringify(record);
    const scrubbed = removeKnown(json, secrets);
    if (scrubbed === json) return record;
    try { return JSON.parse(scrubbed); } catch { return record; }
}

// ---------------------------------------------------------------- 识别

export const SOURCE_LABELS = {
    'st-main': '酒馆主生成',
    'mvu': 'MVU 额外解析',
    'tavern-helper': '酒馆助手 / 卡内脚本',
    'iframe': 'iframe 脚本',
    'extension': '其他插件',
    'direct': '页面直连外部 API',
    'unknown': '未知',
};

/** 判断是不是大模型请求；是就返回接口类型，不是返回 null。 */
export function detectLlmRequest(url, method, bodyText, baseHref) {
    if (String(method || 'GET').toUpperCase() !== 'POST') return null;
    let u;
    try { u = new URL(url, baseHref); } catch { return null; }
    // TauriTavern 的内部 IPC（数 token、读写聊天、生成流水线等）。页面层的 /api/backends/... 请求已经记下了真正的生成，
    // 这里再记就是重复或误报（数 token 的请求体里也有 model 和 messages）。
    if (/^ipc\.localhost$/i.test(u.hostname) || u.protocol === 'ipc:' || u.protocol === 'tauri:') return null;
    const p = u.pathname;
    if (/\/api\/backends\/[^/]+\/generate(?:[-_/][^/]*)?\/?$/i.test(p) || /\/api\/horde\/generate-text/i.test(p)) return 'st-backend';
    if (/\/chat\/completions\/?$/i.test(p)) return 'openai';
    if (/\/v1\/(?:completions|responses)\/?$/i.test(p)) return 'openai';
    if (/\/v1\/messages\/?$/i.test(p)) return 'claude';
    if (/:(?:stream)?generateContent$/i.test(p)) return 'gemini';
    if (/(^|\.)openrouter\.ai$/i.test(u.hostname)) return 'openrouter';
    const sameOrigin = baseHref && u.origin === new URL(baseHref).origin;
    if (sameOrigin && p.startsWith('/api/')) return null; // 酒馆自己的其他接口（分词、保存聊天等）不算
    if (typeof bodyText === 'string') {
        const head = bodyText.slice(0, 200000);
        if (/"messages"\s*:\s*\[/.test(head) && /"model"\s*:/.test(head)) return 'llm-like';
        if (/"contents"\s*:\s*\[/.test(head) && /"parts"\s*:/.test(head)) return 'gemini';
    }
    return null;
}

function stackFrames(stack) {
    return String(stack || '').split('\n').slice(1).map(s => s.trim()).filter(s => s && !s.includes(SELF_DIR));
}

const WRAPPER_FN = /fetch|bridge|wrap|hook|intercept|proxy|handler|xmlhttprequest|\bsend\b/i;

/** 把调用栈分成“栈顶连续的 fetch 包装层”和“真正的调用者”。 */
export function splitFetchWrappers(frames) {
    let i = 0;
    while (i < frames.length) {
        const fn = frames[i].replace(/^at\s+(?:async\s+)?/, '').split(' (')[0];
        if (frames[i].includes(' (') && WRAPPER_FN.test(fn)) i++;
        else break;
    }
    return { wrappers: frames.slice(0, i), callers: frames.slice(i) };
}

/** 根据调用栈、所在窗口、请求内容猜发起方。返回 {source, label, reason}。 */
export function classifySource({ stack, realm, kind, url, bodyText, baseHref }) {
    // 栈顶可能是别人给 fetch 套的包装层（酒馆助手、卡内脚本的 fetch 钩子等），它们不是“发起方”，先跳过。
    const { wrappers, callers: frames } = splitFetchWrappers(stackFrames(stack));
    const joined = frames.join('\n');
    const reasons = [];
    if (wrappers.length) reasons.push(`已跳过 ${wrappers.length} 层 fetch 包装`);
    const exts = [...new Set([...joined.matchAll(/scripts\/extensions\/third-party\/([^/]+)\//g)].map(m => decodeURIComponent(m[1])))];
    const fromIframe = realm && realm !== 'top';
    const iframeFrames = /about:srcdoc|blob:/.test(joined);
    const viaHelper = exts.some(n => /JS-Slash-Runner|tavern.?helper/i.test(n));
    const mvuStack = /MagVarUpdate|[/\-_.]mvu[/\-_.]/i.test(joined);
    const head = typeof bodyText === 'string' ? bodyText.slice(0, 300000) : '';
    const mvuBody = /<UpdateVariable>|JSONPatch|MagVarUpdate|_\.set\(|变量更新/i.test(head);

    let sameOrigin = true;
    try { sameOrigin = new URL(url, baseHref).origin === new URL(baseHref).origin; } catch { /* ignore */ }

    if (mvuStack) {
        reasons.push('调用栈里有 MVU 脚本地址');
        return mk('mvu', reasons);
    }
    if (viaHelper || fromIframe || iframeFrames) {
        if (viaHelper) reasons.push('调用栈经过酒馆助手（JS-Slash-Runner）');
        if (fromIframe) reasons.push(`请求发自 iframe 窗口（${realm}）`);
        if (iframeFrames) reasons.push('调用栈里有 iframe 内的脚本（srcdoc/blob）');
        if (mvuBody) {
            reasons.push('请求内容里有 MVU 变量更新特征（<UpdateVariable>/JSONPatch 等）');
            return mk('mvu', reasons);
        }
        return mk(viaHelper ? 'tavern-helper' : 'iframe', reasons);
    }
    const otherExt = exts.filter(n => !/JS-Slash-Runner/i.test(n));
    if (otherExt.length) {
        reasons.push(`调用栈经过插件：${otherExt.join(', ')}`);
        return mk('extension', reasons, otherExt[0]);
    }
    if (kind === 'st-backend' && /\/(script|scripts\/[^/]+)\.js|\/scripts\//.test(joined)) {
        reasons.push('调用栈只在酒馆自身代码里，走酒馆后端生成接口');
        return mk('st-main', reasons);
    }
    if (kind === 'st-backend') {
        reasons.push('走酒馆后端生成接口，但调用栈不完整');
        return mk('st-main', reasons);
    }
    if (!sameOrigin) {
        reasons.push('从页面直接请求外部地址，没有经过酒馆后端');
        return mk('direct', reasons);
    }
    reasons.push('没有可用的判断特征');
    return mk('unknown', reasons);

    function mk(source, rs, detail) {
        const label = SOURCE_LABELS[source] + (detail ? `：${detail}` : '');
        return { source, label, reason: rs.join('；') };
    }
}

// ---------------------------------------------------------------- 回复解析

function pickUsage(u) {
    if (!u || typeof u !== 'object') return null;
    const input = u.prompt_tokens ?? u.input_tokens ?? u.promptTokenCount ?? null;
    const output = u.completion_tokens ?? u.output_tokens ?? u.candidatesTokenCount ?? null;
    let total = u.total_tokens ?? u.totalTokenCount ?? null;
    if (total == null && (input != null || output != null)) total = (input || 0) + (output || 0);
    if (input == null && output == null && total == null) return null;
    return { input, output, total };
}

function mergeUsage(a, b) {
    if (!b) return a;
    if (!a) return { ...b };
    const r = {
        input: b.input ?? a.input,
        output: b.output ?? a.output,
    };
    r.total = (r.input != null || r.output != null) ? (r.input || 0) + (r.output || 0) : (b.total ?? a.total);
    if (b.total != null && b.total > r.total) r.total = b.total;
    return r;
}

function textOf(c) {
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(x => typeof x === 'string' ? x : (x?.text ?? '')).join('');
    return '';
}

/** 从一个 JSON 对象（流式片段或完整回复）里取出正文、思考、usage、模型、结束原因。 */
export function extractFromJson(o) {
    const r = { text: '', reasoning: '', usage: null, model: null, finish: null, error: null };
    if (!o || typeof o !== 'object') return r;
    if (o.error) r.error = typeof o.error === 'string' ? o.error : (o.error.message || JSON.stringify(o.error));
    if (typeof o.model === 'string') r.model = o.model;
    r.usage = mergeUsage(r.usage, pickUsage(o.usage));
    // OpenAI / OpenRouter / 酒馆后端
    const ch = Array.isArray(o.choices) ? o.choices[0] : null;
    if (ch) {
        const d = ch.delta || ch.message || {};
        r.text += textOf(d.content) + (typeof ch.text === 'string' ? ch.text : '');
        r.reasoning += (d.reasoning ?? '') + (d.reasoning_content ?? '');
        if (ch.finish_reason) r.finish = ch.finish_reason;
    }
    // Claude
    if (o.type === 'content_block_delta' && o.delta) {
        r.text += o.delta.text ?? '';
        r.reasoning += o.delta.thinking ?? '';
    }
    if (o.type === 'message_start' && o.message) {
        r.usage = mergeUsage(r.usage, pickUsage(o.message.usage));
        if (o.message.model) r.model = o.message.model;
    }
    if (o.type === 'message_delta' && o.delta?.stop_reason) r.finish = o.delta.stop_reason;
    if (o.type === 'message' && Array.isArray(o.content)) {
        for (const b of o.content) {
            if (b?.type === 'text') r.text += b.text ?? '';
            if (b?.type === 'thinking') r.reasoning += b.thinking ?? '';
        }
        if (o.stop_reason) r.finish = o.stop_reason;
    }
    // Gemini
    const cand = Array.isArray(o.candidates) ? o.candidates[0] : null;
    if (cand) {
        for (const part of cand.content?.parts || []) {
            if (part.thought) r.reasoning += part.text ?? '';
            else r.text += part.text ?? '';
        }
        if (cand.finishReason) r.finish = cand.finishReason;
    }
    r.usage = mergeUsage(r.usage, pickUsage(o.usageMetadata));
    if (o.modelVersion && !r.model) r.model = o.modelVersion;
    // 酒馆文本补全 / Kobold
    if (Array.isArray(o.results) && typeof o.results[0]?.text === 'string') r.text += o.results[0].text;
    if (typeof o.token === 'string') r.text += o.token;
    // 酒馆后端有时直接返回 { content: "..." }
    if (!ch && !cand && typeof o.content === 'string' && o.type !== 'content_block_delta') r.text += o.content;
    return r;
}

/** 增量解析 SSE（data: ... 行），把片段拼成完整文本。 */
export class SseAssembler {
    constructor() {
        this.buf = ''; this.data = [];
        this.text = ''; this.reasoning = ''; this.usage = null; this.model = null; this.finish = null; this.error = null;
        this.events = 0;
    }
    push(chunk) {
        this.buf += chunk;
        const lines = this.buf.split(/\r?\n/);
        this.buf = lines.pop();
        for (const line of lines) this.#line(line);
    }
    end() {
        if (this.buf) { this.#line(this.buf); this.buf = ''; }
        this.#dispatch();
    }
    #line(line) {
        if (line === '') return this.#dispatch();
        if (line.startsWith('data:')) this.data.push(line.slice(5).replace(/^ /, ''));
    }
    #dispatch() {
        if (!this.data.length) return;
        const payload = this.data.join('\n');
        this.data = [];
        this.events++;
        if (payload.trim() === '[DONE]') return;
        let o;
        try { o = JSON.parse(payload); } catch { return; }
        const r = extractFromJson(o);
        this.text += r.text; this.reasoning += r.reasoning;
        this.usage = mergeUsage(this.usage, r.usage);
        if (r.model) this.model = r.model;
        if (r.finish) this.finish = r.finish;
        if (r.error) this.error = r.error;
    }
}

// ---------------------------------------------------------------- 请求信息读取

function headersToObject(h) {
    const out = {};
    if (!h) return out;
    try {
        if (typeof h.forEach === 'function' && typeof h.get === 'function') { h.forEach((v, k) => { out[k] = v; }); return out; }
        if (Array.isArray(h)) { for (const [k, v] of h) out[k] = v; return out; }
        if (typeof h === 'object') { for (const [k, v] of Object.entries(h)) out[k] = v; }
    } catch { /* ignore */ }
    return out;
}

/** 读请求体：字符串直接返回；Blob 等异步返回 Promise。不会消耗原请求体。 */
function readBody(body) {
    if (body == null) return '';
    if (typeof body === 'string') return body;
    try {
        const tag = Object.prototype.toString.call(body);
        if (tag === '[object URLSearchParams]') return body.toString();
        if (tag === '[object Blob]' || tag === '[object File]') return body.text();
        if (tag === '[object ArrayBuffer]') return new TextDecoder().decode(body);
        if (ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
        if (tag === '[object FormData]') {
            const o = {};
            for (const [k, v] of body.entries()) o[k] = typeof v === 'string' ? v : `[文件 ${v?.name ?? ''}]`;
            return JSON.stringify(o);
        }
        if (tag === '[object ReadableStream]') return '[请求体是数据流，为了不影响原请求，没有读取]';
    } catch { /* ignore */ }
    return `[无法读取的请求体：${Object.prototype.toString.call(body)}]`;
}

// 相对地址的解析基准：srcdoc iframe 的 location 是 about:srcdoc，要用 document.baseURI（继承父页面）。
function baseOf(win) {
    try {
        const b = win.document?.baseURI;
        if (b && /^https?:/i.test(b)) return b;
    } catch { /* ignore */ }
    try { return win.location?.href || globalThis.location?.href; } catch { return globalThis.location?.href; }
}

function isRequestLike(x) {
    return x && typeof x === 'object' && typeof x.url === 'string' && typeof x.clone === 'function' && 'method' in x;
}

function modelFrom(kind, url, bodyObj) {
    if (bodyObj && typeof bodyObj === 'object') {
        if (typeof bodyObj.model === 'string' && bodyObj.model) return bodyObj.model;
        for (const k of ['custom_model_id', 'openrouter_model', 'claude_model', 'google_model']) if (bodyObj[k]) return bodyObj[k];
    }
    const m = String(url).match(/\/models\/([^/:?]+):/);
    return m ? decodeURIComponent(m[1]) : null;
}

function capString(s, max) {
    if (typeof s !== 'string' || s.length <= max) return { value: s, cut: false };
    return { value: s.slice(0, max) + `\n…[已截断，原长 ${s.length} 字]`, cut: true };
}

// ---------------------------------------------------------------- IndexedDB 存储

export class LogStore {
    constructor(dbName = 'api-call-logger') { this.dbName = dbName; this.dbp = null; }
    open() {
        if (this.dbp) return this.dbp;
        this.dbp = new Promise((resolve, reject) => {
            const req = indexedDB.open(this.dbName, 1);
            req.onupgradeneeded = () => {
                const db = req.result;
                if (!db.objectStoreNames.contains('records')) db.createObjectStore('records', { keyPath: 'id' });
                if (!db.objectStoreNames.contains('summaries')) db.createObjectStore('summaries', { keyPath: 'id' });
            };
            req.onsuccess = () => resolve(req.result);
            req.onerror = () => reject(req.error);
        });
        return this.dbp;
    }
    async #tx(mode, fn) {
        const db = await this.open();
        return new Promise((resolve, reject) => {
            const tx = db.transaction(['records', 'summaries'], mode);
            let result;
            tx.oncomplete = () => resolve(result);
            tx.onerror = () => reject(tx.error);
            tx.onabort = () => reject(tx.error);
            result = fn(tx.objectStore('records'), tx.objectStore('summaries'), v => { result = v; });
        });
    }
    async add(record, summary, limits) {
        await this.#tx('readwrite', (rs, ss) => { rs.put(record); ss.put(summary); });
        await this.prune(limits);
    }
    async prune({ maxRecords = 500, maxBytes = 50 * 1024 * 1024 } = {}) {
        const sums = await this.listSummaries();
        sums.sort((a, b) => a.id - b.id);
        let total = sums.reduce((n, s) => n + (s.size || 0), 0);
        let count = sums.length;
        const drop = [];
        for (const s of sums) {
            if (count <= maxRecords && total <= maxBytes) break;
            if (count <= 1) break; // 最新一条始终保留
            drop.push(s.id); count--; total -= s.size || 0;
        }
        if (drop.length) await this.#tx('readwrite', (rs, ss) => { for (const id of drop) { rs.delete(id); ss.delete(id); } });
        return drop.length;
    }
    listSummaries() {
        return this.#tx('readonly', (rs, ss, set) => { const r = ss.getAll(); r.onsuccess = () => set(r.result); });
    }
    listRecords() {
        return this.#tx('readonly', (rs, ss, set) => { const r = rs.getAll(); r.onsuccess = () => set(r.result); });
    }
    get(id) {
        return this.#tx('readonly', (rs, ss, set) => { const r = rs.get(id); r.onsuccess = () => set(r.result); });
    }
    clear() {
        return this.#tx('readwrite', (rs, ss) => { rs.clear(); ss.clear(); });
    }
}

// ---------------------------------------------------------------- 记录器

const DEFAULTS = { enabled: true, maxRecords: 500, maxMB: 50, maxFieldKB: 4096, captureStack: true };

export class ApiCallLogger extends EventTarget {
    /**
     * @param {{ store?: LogStore, getSettings?: () => object, onError?: (e:any)=>void }} opts
     */
    constructor({ store = new LogStore(), getSettings = () => ({}), onError = () => {} } = {}) {
        super();
        this.store = store;
        this.getSettings = getSettings;
        this.onError = onError;
        this.pending = new Map();
        this.seq = 0;
        this.idBase = Date.now() * 1000;
        this.windows = new Set();
    }
    settings() { return { ...DEFAULTS, ...(this.getSettings() || {}) }; }
    enabled() { try { return !!this.settings().enabled; } catch { return false; } }

    // -------- 安装到窗口（主页面和同源 iframe）
    installInWindow(win, realm = 'top') {
        // 标记打在 document 上而不是 window 上：iframe 从初始空白页切到 srcdoc 时，
        // Chrome 可能复用同一个 window 对象，但里面的 fetch 等全局函数会换成新的。
        try {
            const doc = win?.document;
            if (!doc || doc[WIN_MARK]) return false;
            doc[WIN_MARK] = { realm };
        } catch {
            return false; // 跨域 iframe，读不了
        }
        try { this.#wrapFetch(win, realm); } catch (e) { this.onError(e); }
        try { this.#wrapXhr(win, realm); } catch (e) { this.onError(e); }
        try { this.#watchIframes(win); } catch (e) { this.onError(e); }
        this.windows.add(win);
        return true;
    }

    #watchIframes(win) {
        const doc = win.document;
        if (!doc) return;
        const scan = root => {
            if (!root || root.nodeType !== 1) return;
            if (root.tagName === 'IFRAME') this.#hookIframe(root);
            root.querySelectorAll?.('iframe').forEach(f => this.#hookIframe(f));
        };
        const start = () => {
            scan(doc.documentElement);
            const mo = new win.MutationObserver(muts => {
                for (const m of muts) for (const n of m.addedNodes) scan(n);
            });
            mo.observe(doc.documentElement || doc, { childList: true, subtree: true });
        };
        if (doc.documentElement) start(); else doc.addEventListener('DOMContentLoaded', start, { once: true });
    }

    #hookIframe(iframe) {
        if (iframe[IFRAME_MARK]) { this.#patchIframe(iframe); return; }
        iframe[IFRAME_MARK] = true;
        this.#patchIframe(iframe);
        iframe.addEventListener('load', () => this.#patchIframe(iframe));
    }

    #patchIframe(iframe) {
        try {
            const w = iframe.contentWindow;
            if (!w) return;
            const label = 'iframe:' + (iframe.id || iframe.name || iframe.getAttribute('src')?.slice(0, 40) || '?');
            this.installInWindow(w, label);
        } catch { /* 跨域 */ }
    }

    // -------- fetch
    #wrapFetch(win, realm) {
        const orig = win.fetch;
        if (typeof orig !== 'function' || orig.__apiCallLoggerOriginal) return;
        const self = this;
        const wrapped = function fetch(input, init) {
            if (!self.enabled()) return orig.apply(this, arguments);
            let pre = null;
            try { pre = self.#preFetch(win, realm, input, init); } catch (e) { self.onError(e); }
            const p = orig.apply(this, arguments);
            if (pre) {
                try {
                    p.then(resp => self.#onFetchResponse(pre, resp), err => self.#finish(pre, { error: err }));
                } catch (e) { self.onError(e); }
            }
            return p;
        };
        wrapped.__apiCallLoggerOriginal = orig;
        try { Object.defineProperty(wrapped, 'toString', { value: () => orig.toString(), configurable: true }); } catch { /* ignore */ }
        win.fetch = wrapped;
    }

    #preFetch(win, realm, input, init) {
        let url, method, headers, body;
        if (isRequestLike(input)) {
            url = input.url;
            method = init?.method || input.method;
            headers = { ...headersToObject(input.headers), ...headersToObject(init?.headers) };
            if (init && 'body' in init) body = readBody(init.body);
            else if (!input.bodyUsed && method && !/^(GET|HEAD)$/i.test(method)) {
                try { body = input.clone().text(); } catch { body = ''; }
            } else body = '';
        } else {
            url = String(input);
            method = init?.method || 'GET';
            headers = headersToObject(init?.headers);
            body = readBody(init?.body);
        }
        const base = baseOf(win);
        const kind = detectLlmRequest(url, method, typeof body === 'string' ? body : null, base);
        if (!kind) return null;
        return this.#begin({ transport: 'fetch', realm, url, method, headers, body, kind, base });
    }

    // -------- XMLHttpRequest
    #wrapXhr(win, realm) {
        const XHR = win.XMLHttpRequest;
        if (!XHR || XHR.prototype.open.__apiCallLoggerOriginal) return;
        const proto = XHR.prototype;
        const oOpen = proto.open, oSend = proto.send, oSet = proto.setRequestHeader;
        const self = this;
        proto.open = function (method, url) {
            try { this[XHR_STATE] = { method: String(method), url: String(url), headers: {} }; } catch { /* ignore */ }
            return oOpen.apply(this, arguments);
        };
        proto.setRequestHeader = function (k, v) {
            try { if (this[XHR_STATE]) this[XHR_STATE].headers[k] = v; } catch { /* ignore */ }
            return oSet.apply(this, arguments);
        };
        proto.send = function (body) {
            try {
                const st = this[XHR_STATE];
                if (st && self.enabled()) {
                    const text = readBody(body);
                    const base = baseOf(win);
                    const kind = detectLlmRequest(st.url, st.method, typeof text === 'string' ? text : null, base);
                    if (kind) {
                        const pre = self.#begin({ transport: 'xhr', realm, url: st.url, method: st.method, headers: st.headers, body: text, kind, base });
                        const xhr = this;
                        let failure = null;
                        xhr.addEventListener('error', () => { failure = '网络错误'; });
                        xhr.addEventListener('abort', () => { failure = '请求被中止'; });
                        xhr.addEventListener('timeout', () => { failure = '请求超时'; });
                        xhr.addEventListener('readystatechange', () => { if (xhr.readyState === 2 && !pre.ttfbMs) pre.ttfbMs = performance.now() - pre.t0; });
                        xhr.addEventListener('loadend', () => {
                            try {
                                let text2 = '';
                                if (xhr.responseType === '' || xhr.responseType === 'text') text2 = xhr.responseText;
                                else if (xhr.responseType === 'json') text2 = JSON.stringify(xhr.response);
                                else text2 = `[responseType=${xhr.responseType}，未读取]`;
                                const ct = xhr.getResponseHeader('content-type') || '';
                                self.#finishWithText(pre, {
                                    status: xhr.status, statusText: xhr.statusText,
                                    responseHeaders: { 'content-type': ct },
                                    text: text2, isSse: /event-stream/i.test(ct) || /^\s*data:/.test(text2),
                                    error: failure ? new Error(failure) : null,
                                });
                            } catch (e) { self.onError(e); }
                        });
                    }
                }
            } catch (e) { self.onError(e); }
            return oSend.apply(this, arguments);
        };
        proto.open.__apiCallLoggerOriginal = oOpen;
        proto.send.__apiCallLoggerOriginal = oSend;
    }

    // -------- 记录生命周期
    #begin({ transport, realm, url, method, headers, body, kind, base }) {
        const s = this.settings();
        let stack = '';
        if (s.captureStack) {
            const old = Error.stackTraceLimit;
            try { Error.stackTraceLimit = 80; stack = new Error().stack || ''; } catch { /* ignore */ } finally { Error.stackTraceLimit = old; }
        }
        const pre = {
            id: this.idBase + (++this.seq),
            t0: performance.now(),
            ts: Date.now(),
            transport, realm, url, method: String(method).toUpperCase(), headers, kind, base, stack,
            body: null, bodyPromise: null, ttfbMs: null,
        };
        if (typeof body === 'string') pre.body = body;
        else if (body && typeof body.then === 'function') pre.bodyPromise = body.then(t => { pre.body = t; }, () => { pre.body = '[读取请求体失败]'; });
        else pre.body = '';
        this.pending.set(pre.id, pre);
        this.#emit('pending', { id: pre.id, url: pre.url });
        return pre;
    }

    async #onFetchResponse(pre, resp) {
        pre.ttfbMs = performance.now() - pre.t0;
        const responseHeaders = headersToObject(resp.headers);
        const ct = responseHeaders['content-type'] || '';
        let clone;
        try { clone = resp.clone(); } catch (e) {
            return this.#finish(pre, { status: resp.status, statusText: resp.statusText, responseHeaders, text: '', error: new Error('无法克隆响应（可能已被读取）：' + e?.message) });
        }
        const isSse = /event-stream/i.test(ct);
        const maxChars = this.settings().maxFieldKB * 1024;
        const chunks = [];
        let chunkChars = 0, chunksCut = false, text = '';
        const asm = isSse ? new SseAssembler() : null;
        let error = null;
        try {
            if (!clone.body) {
                text = await clone.text();
            } else {
                const reader = clone.body.getReader();
                const dec = new TextDecoder();
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const piece = dec.decode(value, { stream: true });
                    if (!piece) continue;
                    if (asm) {
                        asm.push(piece);
                        if (chunkChars < maxChars) { chunks.push(piece); chunkChars += piece.length; } else chunksCut = true;
                    } else if (text.length < maxChars * 2) {
                        text += piece;
                    }
                }
                const tail = dec.decode();
                if (tail) { if (asm) { asm.push(tail); chunks.push(tail); } else text += tail; }
            }
        } catch (e) {
            error = e;
        }
        if (!asm && !isSse && /^\s*data:/.test(text)) {
            // 有的接口流式输出却不标 content-type，按 SSE 再解析一遍
            return this.#finishWithText(pre, { status: resp.status, statusText: resp.statusText, responseHeaders, text, isSse: true, error });
        }
        if (asm) {
            asm.end();
            return this.#finish(pre, {
                status: resp.status, statusText: resp.statusText, responseHeaders, error,
                stream: true, assembled: asm, rawChunks: chunks, chunksCut,
            });
        }
        return this.#finishWithText(pre, { status: resp.status, statusText: resp.statusText, responseHeaders, text, isSse: false, error });
    }

    #finishWithText(pre, { status, statusText, responseHeaders, text, isSse, error }) {
        if (isSse) {
            const asm = new SseAssembler();
            asm.push(text || ''); asm.end();
            const pieces = String(text || '').split(/(?<=\n\n)/);
            return this.#finish(pre, { status, statusText, responseHeaders, error, stream: true, assembled: asm, rawChunks: pieces });
        }
        return this.#finish(pre, { status, statusText, responseHeaders, error, text });
    }

    async #finish(pre, r) {
        try {
            if (pre.bodyPromise) await pre.bodyPromise;
            this.pending.delete(pre.id);
            const s = this.settings();
            const maxChars = s.maxFieldKB * 1024;
            const secrets = new Set();

            const reqHeaders = redactHeaders(pre.headers, secrets);
            const url = redactUrl(pre.url, secrets);
            let bodyObj = null, bodyText = pre.body || '';
            try { bodyObj = JSON.parse(bodyText); } catch { /* 不是 JSON */ }
            const reqBody = bodyObj && typeof bodyObj === 'object' ? redactDeep(bodyObj, secrets) : scrubString(capString(bodyText, maxChars).value, secrets);
            // 用去除密钥后的内容做识别，避免把原文传来传去
            const reqBodyText = typeof reqBody === 'string' ? reqBody : JSON.stringify(reqBody);
            const who = classifySource({ stack: pre.stack, realm: pre.realm, kind: pre.kind, url: pre.url, bodyText: reqBodyText, baseHref: pre.base });

            let responseText = '', reasoningText = '', usage = null, respModel = null, finish = null, responseBody = null, rawChunks = null;
            let errMsg = null;
            if (r.assembled) {
                const a = r.assembled;
                responseText = a.text; reasoningText = a.reasoning; usage = a.usage; respModel = a.model; finish = a.finish;
                rawChunks = r.rawChunks || [];
                if (a.error) errMsg = a.error;
            } else {
                const t = r.text ?? '';
                let parsed = null;
                try { parsed = JSON.parse(t); } catch { /* 纯文本 */ }
                if (parsed && typeof parsed === 'object') {
                    const x = extractFromJson(parsed);
                    responseText = x.text; reasoningText = x.reasoning; usage = x.usage; respModel = x.model; finish = x.finish;
                    if (x.error) errMsg = x.error;
                    responseBody = parsed;
                } else {
                    responseBody = t;
                    if (r.status && r.status >= 400) errMsg = t.slice(0, 2000);
                }
            }
            if (r.error) {
                const e = r.error;
                const name = e?.name === 'AbortError' ? '请求被中止（AbortError）' : (e?.name || '错误');
                errMsg = `${name}: ${e?.message ?? String(e)}` + (errMsg ? `\n${errMsg}` : '');
            }
            if (!errMsg && r.status && r.status >= 400) errMsg = `HTTP ${r.status} ${r.statusText || ''}`.trim();

            const cut = v => capString(v, maxChars);
            const rt = cut(responseText), rs = cut(reasoningText);
            let rb = responseBody;
            if (typeof rb === 'string') rb = cut(rb).value;
            else if (rb && JSON.stringify(rb).length > maxChars) rb = cut(JSON.stringify(rb)).value;

            let record = {
                id: pre.id,
                ts: pre.ts,
                time: new Date(pre.ts).toISOString(),
                source: who.source,
                sourceLabel: who.label,
                sourceReason: who.reason,
                realm: pre.realm,
                transport: pre.transport,
                api: pre.kind,
                method: pre.method,
                url,
                model: modelFrom(pre.kind, pre.url, bodyObj) || respModel || null,
                responseModel: respModel,
                stream: !!r.stream || !!(bodyObj && bodyObj.stream),
                requestHeaders: reqHeaders,
                requestBody: reqBody,
                status: r.status ?? null,
                statusText: r.statusText ?? '',
                ok: !errMsg && r.status >= 200 && r.status < 300,
                responseHeaders: redactHeaders(r.responseHeaders || {}, secrets),
                responseText: rt.value,
                reasoningText: rs.value,
                responseBody: redactDeep(rb, secrets),
                rawChunks: rawChunks ? rawChunks.map(c => c) : null,
                rawChunksTruncated: !!r.chunksCut,
                finishReason: finish,
                usage,
                ttfbMs: pre.ttfbMs != null ? Math.round(pre.ttfbMs) : null,
                durationMs: Math.round(performance.now() - pre.t0),
                error: errMsg,
                stack: stackFrames(pre.stack).slice(0, 40).join('\n'),
                fetchWrappers: splitFetchWrappers(stackFrames(pre.stack)).wrappers,
                truncated: rt.cut || rs.cut || !!r.chunksCut,
            };
            record = redactDeep(record, secrets);      // 所有字符串过规则
            record = finalSweep(record, secrets);      // 再按已知密钥原文整体扫一遍
            const json = JSON.stringify(record);
            const size = new TextEncoder().encode(json).length;
            record.size = size;
            const summary = summarize(record);
            await this.store.add(record, summary, { maxRecords: s.maxRecords, maxBytes: s.maxMB * 1024 * 1024 });
            this.#emit('record', summary);
            return record;
        } catch (e) {
            this.pending.delete(pre.id);
            this.onError(e);
            return null;
        }
    }

    #emit(type, detail) {
        try { this.dispatchEvent(new CustomEvent(type, { detail })); } catch { /* ignore */ }
    }
}

function lastUserText(body) {
    try {
        const msgs = body?.messages;
        if (Array.isArray(msgs)) {
            for (let i = msgs.length - 1; i >= 0; i--) if (msgs[i]?.role === 'user') return textOf(msgs[i].content);
        }
        if (Array.isArray(body?.contents)) {
            const c = body.contents[body.contents.length - 1];
            return (c?.parts || []).map(p => p.text || '').join('');
        }
        if (typeof body?.prompt === 'string') return body.prompt.slice(-300);
    } catch { /* ignore */ }
    return '';
}

export function summarize(r) {
    return {
        id: r.id, ts: r.ts, time: r.time,
        source: r.source, sourceLabel: r.sourceLabel,
        realm: r.realm, api: r.api, url: r.url, model: r.model,
        status: r.status, ok: r.ok, stream: r.stream,
        input: r.usage?.input ?? null, output: r.usage?.output ?? null, total: r.usage?.total ?? null,
        durationMs: r.durationMs, error: r.error ? String(r.error).slice(0, 200) : null,
        preview: String(lastUserText(r.requestBody)).slice(0, 160),
        responsePreview: String(r.responseText || '').slice(0, 160),
        size: r.size,
    };
}

/** 导出前再去除一遍密钥（防御性，存储时已经去除过）。 */
export function exportJson(records) {
    const secrets = new Set();
    const clean = records.map(r => finalSweep(redactDeep(r, secrets), secrets));
    return JSON.stringify({ exportedAt: new Date().toISOString(), tool: 'api-call-logger', count: clean.length, records: clean }, null, 2);
}
