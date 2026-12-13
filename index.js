// API 请求记录器 —— SillyTavern 扩展入口
// 加载时立即包装页面的 fetch / XMLHttpRequest（以及之后出现的同源 iframe），
// 并在“扩展”设置里放一个面板：开关、筛选、折叠列表、导出、清空；另有全屏浏览页（面板按钮或 /apilog 打开）。

import { ApiCallLogger, LogStore, SOURCE_LABELS, exportJson, summarize } from './core.js';

const MODULE = 'api_call_logger';
const DEFAULTS = { enabled: true, maxRecords: 500, maxMB: 50, maxFieldKB: 4096, captureStack: true };

function ctx() {
    try { return globalThis.SillyTavern?.getContext?.() ?? null; } catch { return null; }
}

// 设置在 ST 准备好之前也要能读（包装层要先装上），先用默认值顶着。
let settingsRef = null;
function getSettings() {
    if (settingsRef) return settingsRef;
    const c = ctx();
    const all = c?.extensionSettings;
    if (all) {
        all[MODULE] = Object.assign({}, DEFAULTS, all[MODULE] || {});
        settingsRef = all[MODULE];
        return settingsRef;
    }
    return DEFAULTS;
}
function saveSettings() {
    try { ctx()?.saveSettingsDebounced?.(); } catch { /* ignore */ }
}

const logger = new ApiCallLogger({
    store: new LogStore('api-call-logger'),
    getSettings,
    onError: e => console.debug('[api-call-logger] 内部错误（不影响原请求）', e),
});
logger.installInWindow(window, 'top');
globalThis.__apiCallLogger = logger;

// ---------------------------------------------------------------- 面板

const el = (tag, attrs = {}, ...kids) => {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'class') n.className = v;
        else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
        else if (v !== undefined && v !== null) n.setAttribute(k, v);
    }
    for (const k of kids.flat()) if (k != null) n.append(k instanceof Node ? k : String(k));
    return n;
};

// 面板和全屏浏览页共用同一套列表：每条记录默认折叠成一行，点开才读取并显示详情。
const PAGE_SIZE = 100;

function fmtTime(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtTokens(s) {
    if (s.input == null && s.output == null) return '';
    return `${s.input ?? '?'}→${s.output ?? '?'} tok`;
}
function oneLine(s, n) {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
}

/** 按筛选条件读出摘要行，最新的在前。 */
async function loadRows(f) {
    const kw = (f.keyword || '').trim().toLowerCase();
    let rows;
    if (kw) {
        const all = await logger.store.listRecords();
        rows = all.filter(r => JSON.stringify(r).toLowerCase().includes(kw)).map(summarize);
    } else {
        rows = await logger.store.listSummaries();
    }
    if (f.source) rows = rows.filter(r => r.source === f.source);
    if (f.failedOnly) rows = rows.filter(r => !r.ok);
    rows.sort((a, b) => b.id - a.id);
    return rows;
}

function pre(text) {
    return el('pre', { class: 'acl-pre' }, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
}
function section(title, content, open = false) {
    const d = el('details', { class: 'acl-sec' }, el('summary', {}, title), content);
    if (open) d.open = true;
    return d;
}

/** 提示词消息：每条消息也折叠，标题行带角色、字数和开头一段。 */
function messagesView(body) {
    const msgs = Array.isArray(body?.messages) ? body.messages
        : Array.isArray(body?.contents) ? body.contents.map(c => ({ role: c.role, content: (c.parts || []).map(p => p.text ?? JSON.stringify(p)).join('') }))
            : null;
    if (!msgs) return null;
    const wrap = el('div', { class: 'acl-msgs' });
    const one = (label, content) => {
        const d = el('details', { class: 'acl-msg' },
            el('summary', {}, el('span', { class: 'acl-role' }, label), el('span', { class: 'acl-dim' }, ` · ${content.length} 字 · ${oneLine(content, 80)}`)));
        // 正文等展开时再放进去，几百条长消息也不卡
        d.addEventListener('toggle', () => { if (d.open && d.childElementCount === 1) d.append(pre(content)); });
        return d;
    };
    const sys = body?.system ?? body?.systemInstruction;
    if (sys) wrap.append(one('system（顶层）', typeof sys === 'string' ? sys : JSON.stringify(sys, null, 2)));
    msgs.forEach((m, i) => {
        const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2);
        wrap.append(one(`#${i} ${m.role ?? ''}${m.name ? ` (${m.name})` : ''}`, content));
    });
    const all = open => wrap.querySelectorAll('details.acl-msg').forEach(d => { if (d.open !== open) { d.open = open; d.dispatchEvent(new Event('toggle')); } });
    return el('div', {},
        el('div', { class: 'acl-row' },
            el('button', { class: 'menu_button acl-small', onclick: () => all(true) }, '全部展开'),
            el('button', { class: 'menu_button acl-small', onclick: () => all(false) }, '全部折叠')),
        wrap);
}

function detailView(r) {
    const usage = r.usage ? `输入 ${r.usage.input ?? '?'} / 输出 ${r.usage.output ?? '?'} / 合计 ${r.usage.total ?? '?'}` : '响应里没有 usage';
    const info = el('div', { class: 'acl-info' },
        el('div', {}, el('b', {}, '时间：'), new Date(r.ts).toLocaleString()),
        el('div', {}, el('b', {}, '发起方：'), r.sourceLabel, el('span', { class: 'acl-dim' }, `（依据：${r.sourceReason}）`)),
        el('div', {}, el('b', {}, '窗口 / 方式：'), `${r.realm} / ${r.transport}`),
        el('div', {}, el('b', {}, '地址：'), `${r.method} ${r.url}`),
        el('div', {}, el('b', {}, '模型：'), r.model || '—', r.responseModel && r.responseModel !== r.model ? `（回复里写的是 ${r.responseModel}）` : ''),
        el('div', {}, el('b', {}, '状态：'), `${r.status ?? '无响应'} ${r.statusText || ''}`, r.stream ? ' · 流式' : '', r.finishReason ? ` · 结束原因 ${r.finishReason}` : ''),
        el('div', {}, el('b', {}, '耗时：'), `首字节 ${r.ttfbMs ?? '?'} ms，总计 ${r.durationMs} ms`),
        el('div', {}, el('b', {}, 'Token：'), usage),
        r.error ? el('div', { class: 'acl-err' }, el('b', {}, '错误：'), r.error) : null,
        r.truncated ? el('div', { class: 'acl-dim' }, '注意：部分内容超过单字段上限，已截断。') : null,
    );
    const msgs = messagesView(r.requestBody);
    const nMsgs = (r.requestBody?.messages || r.requestBody?.contents || []).length;
    return el('div', { class: 'acl-detail' },
        el('div', { class: 'acl-row' },
            el('button', { class: 'menu_button acl-small', onclick: () => navigator.clipboard?.writeText(JSON.stringify(r, null, 2)) }, '复制整条 JSON')),
        info,
        r.error && r.responseBody != null ? section('原始响应（报错内容）', pre(r.responseBody), true) : null,
        section('回复正文（流式已拼接）', pre(r.responseText || '（空）'), !r.error),
        r.reasoningText ? section('思考内容', pre(r.reasoningText)) : null,
        msgs ? section(`提示词消息（${nMsgs} 条）`, msgs) : null,
        section('完整请求体（密钥类字段已删除）', pre(r.requestBody)),
        section('请求头（密钥类请求头已删除）', pre(r.requestHeaders)),
        r.rawChunks ? section(`原始流式片段（${r.rawChunks.length} 段${r.rawChunksTruncated ? '，已截断' : ''}）`, pre(r.rawChunks.join(''))) : null,
        r.responseBody != null && !r.error ? section('原始响应', pre(r.responseBody)) : null,
        section('响应头', pre(r.responseHeaders)),
        r.fetchWrappers?.length ? section(`fetch 包装层（${r.fetchWrappers.length} 层：别的脚本给 fetch 套的壳；记录到的是穿过它们之后真正发出的请求）`, pre(r.fetchWrappers.join('\n'))) : null,
        r.stack ? section('调用栈（用于判断发起方）', pre(r.stack)) : null,
    );
}

/** 一条记录：折叠时一行摘要，展开时读取完整记录。 */
function itemView(s, expanded) {
    const status = s.error ? (s.status ? `${s.status} ✗` : '失败') : (s.status ?? '…');
    const d = el('details', { class: 'acl-item' + (s.ok ? '' : ' acl-bad'), 'data-id': s.id },
        el('summary', {},
            el('span', { class: 'acl-line' },
                el('span', { class: 'acl-time' }, fmtTime(s.ts)),
                el('span', { class: 'acl-status' }, String(status) + (s.stream ? ' ⇶' : '')),
                el('span', { class: 'acl-src' }, s.sourceLabel || SOURCE_LABELS[s.source] || s.source),
                el('span', { class: 'acl-model' }, s.model || '—'),
                el('span', { class: 'acl-dim' }, fmtTokens(s)),
                el('span', { class: 'acl-dim' }, s.durationMs != null ? `${(s.durationMs / 1000).toFixed(1)}s` : '')),
            s.error ? el('span', { class: 'acl-sub acl-err' }, oneLine(s.error, 160))
                : (s.preview || s.responsePreview) ? el('span', { class: 'acl-sub acl-dim' }, oneLine(s.preview ? '问：' + s.preview : '答：' + s.responsePreview, 160)) : null));
    const body = el('div', { class: 'acl-item-body' });
    d.append(body);
    d.addEventListener('toggle', () => {
        if (!d.open) return;
        expanded.add(s.id);
        if (body.childElementCount) return;
        body.append(el('div', { class: 'acl-dim' }, '读取中…'));
        logger.store.get(s.id).then(r => body.replaceChildren(r ? detailView(r) : el('div', { class: 'acl-dim' }, '这条记录已被清理。')))
            .catch(e => body.replaceChildren(el('div', { class: 'acl-err' }, '读取失败：' + (e?.message || e))));
    });
    d.addEventListener('toggle', () => { if (!d.open) expanded.delete(s.id); });
    if (expanded.has(s.id)) d.open = true;
    return d;
}

/** 可复用的记录列表：带筛选状态、分页、刷新时保留已展开的条目。 */
function createList() {
    const f = { source: '', keyword: '', failedOnly: false };
    const expanded = new Set();
    const container = el('div', { class: 'acl-list' });
    let rows = [], shown = 0, seq = 0;

    const more = () => {
        const next = rows.slice(shown, shown + PAGE_SIZE);
        container.querySelector('.acl-more')?.remove();
        for (const s of next) container.append(itemView(s, expanded));
        shown += next.length;
        if (shown < rows.length) container.append(el('button', { class: 'menu_button acl-more', onclick: more }, `再显示 ${Math.min(PAGE_SIZE, rows.length - shown)} 条（共 ${rows.length} 条）`));
    };
    const refresh = () => {
        const my = ++seq;
        return loadRows(f).then(r => {
            if (my !== seq) return;
            rows = r; shown = 0;
            container.replaceChildren();
            if (!rows.length) {
                container.append(el('div', { class: 'acl-empty' }, f.keyword || f.source || f.failedOnly ? '没有符合条件的记录。' : '还没有记录。发一条消息或触发一次 MVU 解析后再刷新。'));
                return;
            }
            container.append(el('div', { class: 'acl-dim acl-count' }, `共 ${rows.length} 条，失败 ${rows.filter(x => !x.ok).length} 条。点一行展开详情。`));
            more();
        }).catch(e => {
            container.replaceChildren(el('div', { class: 'acl-empty' }, '读取记录失败：' + (e?.message || e)));
        });
    };

    const sourceSel = el('select', { class: 'text_pole', onchange: e => { f.source = e.target.value; refresh(); } },
        el('option', { value: '' }, '全部发起方'),
        Object.entries(SOURCE_LABELS).map(([k, v]) => el('option', { value: k }, v)));
    let kwTimer;
    const kw = el('input', { type: 'search', class: 'text_pole', placeholder: '关键字（搜索全文）', oninput: e => {
        clearTimeout(kwTimer); kwTimer = setTimeout(() => { f.keyword = e.target.value; refresh(); }, 300);
    } });
    const failed = el('input', { type: 'checkbox', onchange: e => { f.failedOnly = e.target.checked; refresh(); } });
    const collapseAll = () => { expanded.clear(); container.querySelectorAll('details.acl-item[open]').forEach(d => { d.open = false; }); };

    const exportRows = async () => {
        const ids = new Set(rows.map(r => r.id));
        const all = await logger.store.listRecords();
        const picked = all.filter(r => ids.has(r.id)).sort((a, b) => a.id - b.id);
        const blob = new Blob([exportJson(picked)], { type: 'application/json' });
        const a = el('a', { href: URL.createObjectURL(blob), download: `api-call-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json` });
        document.body.append(a); a.click(); a.remove();
        setTimeout(() => URL.revokeObjectURL(a.href), 10000);
    };

    const toolbar = el('div', { class: 'acl-toolbar' },
        el('div', { class: 'acl-row' }, sourceSel, kw,
            el('label', { class: 'checkbox_label' }, failed, '只看失败')),
        el('div', { class: 'acl-row' },
            el('button', { class: 'menu_button', onclick: refresh }, '刷新'),
            el('button', { class: 'menu_button', onclick: collapseAll }, '全部折叠'),
            el('button', { class: 'menu_button', onclick: () => exportRows().catch(e => alert('导出失败：' + e.message)) }, '导出当前列表 JSON'),
            el('button', { class: 'menu_button acl-danger', onclick: async () => {
                if (!confirm('确定清空全部请求记录？此操作不能撤销。')) return;
                await logger.store.clear(); expanded.clear(); refresh();
            } }, '清空')));

    return { toolbar, container, refresh };
}

// ---------------------------------------------------------------- 全屏浏览页

let page = null;
function openPage() {
    if (page) { page.list.refresh(); return; }
    const list = createList();
    const close = () => { page?.root.remove(); document.removeEventListener('keydown', onKey, true); page = null; };
    const onKey = e => {
        if (e.key !== 'Escape' || !page) return;
        e.stopPropagation(); close();
    };
    const root = el('div', { class: 'acl-page', id: 'api_call_logger_page' },
        el('div', { class: 'acl-page-head' },
            el('b', {}, 'API 请求记录'), el('span', { class: 'acl-spacer' }),
            el('button', { class: 'menu_button', onclick: close, title: 'Esc' }, '关闭')),
        list.toolbar,
        list.container);
    document.body.append(root);
    document.addEventListener('keydown', onKey, true);
    page = { root, list };
    list.refresh();
}

// ---------------------------------------------------------------- 扩展设置里的面板

const state = { open: false };

function buildPanel() {
    const s = getSettings();
    const list = createList();
    const refresh = list.refresh;

    const num = (key, label, min, max) => el('label', { class: 'acl-num' }, label,
        el('input', { type: 'number', class: 'text_pole', min, max, value: s[key], onchange: e => {
            const v = Math.max(min, Math.min(max, Number(e.target.value) || DEFAULTS[key]));
            e.target.value = v; s[key] = v; saveSettings();
            logger.store.prune({ maxRecords: s.maxRecords, maxBytes: s.maxMB * 1024 * 1024 }).then(refresh);
        } }));

    const enabled = el('input', { type: 'checkbox', onchange: e => { s.enabled = e.target.checked; saveSettings(); } });
    enabled.checked = !!s.enabled;
    const stack = el('input', { type: 'checkbox', onchange: e => { s.captureStack = e.target.checked; saveSettings(); } });
    stack.checked = !!s.captureStack;

    const content = el('div', { class: 'inline-drawer-content acl-panel' },
        el('div', { class: 'acl-row' },
            el('label', { class: 'checkbox_label' }, enabled, '记录大模型请求'),
            el('label', { class: 'checkbox_label', title: '用调用栈判断是谁发的请求；关掉会稍微省一点性能，但发起方判断会变粗' }, stack, '记录调用栈')),
        el('div', { class: 'acl-row' }, num('maxRecords', '最多条数', 10, 10000), num('maxMB', '最大体积 MB', 1, 1024)),
        el('div', { class: 'acl-row' },
            el('button', { class: 'menu_button acl-open-page', onclick: openPage }, '打开全屏浏览页')),
        el('div', { class: 'acl-dim' }, '密钥、密码类请求头和字段在保存前整项删除，记录、详情和导出里都不会出现。'),
        list.toolbar,
        list.container);

    const root = el('div', { class: 'acl-settings', id: 'api_call_logger_settings' },
        el('div', { class: 'inline-drawer' },
            el('div', { class: 'inline-drawer-toggle inline-drawer-header', onclick: () => { state.open = true; refresh(); } },
                el('b', {}, 'API 请求记录器'),
                el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
            content));

    let t;
    logger.addEventListener('record', () => {
        clearTimeout(t);
        t = setTimeout(() => { if (state.open) refresh(); page?.list.refresh(); }, 400);
    });
    return root;
}

/** 斜杠命令 /apilog：直接打开浏览页。 */
function registerCommand() {
    const c = ctx();
    try {
        if (c?.SlashCommandParser?.addCommandObject && c.SlashCommand?.fromProps) {
            c.SlashCommandParser.addCommandObject(c.SlashCommand.fromProps({
                name: 'apilog', callback: () => { openPage(); return ''; }, helpString: '打开 API 请求记录浏览页',
            }));
        } else if (typeof c?.registerSlashCommand === 'function') {
            c.registerSlashCommand('apilog', () => { openPage(); return ''; }, [], '打开 API 请求记录浏览页', true, true);
        }
    } catch (e) { console.debug('[api-call-logger] 注册 /apilog 失败', e); }
}
globalThis.__apiCallLoggerOpenPage = openPage;

function mountPanel() {
    if (document.getElementById('api_call_logger_settings')) return;
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return false;
    host.append(buildPanel());
    registerCommand();
    return true;
}

if (!mountPanel()) {
    const c = ctx();
    const ev = c?.eventTypes?.APP_READY;
    if (ev && c.eventSource) c.eventSource.once?.(ev, mountPanel);
    else document.addEventListener('DOMContentLoaded', mountPanel, { once: true });
}
