// API 请求记录器 —— SillyTavern 扩展入口
// 加载时立即包装页面的 fetch / XMLHttpRequest（以及之后出现的同源 iframe），
// 并在“扩展”设置里放一个面板：开关、列表、详情、筛选、导出、清空。

import { ApiCallLogger, LogStore, SOURCE_LABELS, exportJson } from './core.js';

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

const state = { source: '', keyword: '', rows: [], open: false };

function fmtTime(ts) {
    const d = new Date(ts);
    const p = n => String(n).padStart(2, '0');
    return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtTokens(s) {
    if (s.input == null && s.output == null) return '—';
    return `${s.input ?? '?'} / ${s.output ?? '?'}`;
}

async function loadRows() {
    const kw = state.keyword.trim().toLowerCase();
    let rows;
    if (kw) {
        const all = await logger.store.listRecords();
        rows = all.filter(r => JSON.stringify(r).toLowerCase().includes(kw)).map(r => ({
            id: r.id, ts: r.ts, source: r.source, sourceLabel: r.sourceLabel, model: r.model, status: r.status, ok: r.ok,
            input: r.usage?.input ?? null, output: r.usage?.output ?? null, durationMs: r.durationMs, error: r.error,
            preview: '', stream: r.stream,
        }));
    } else {
        rows = await logger.store.listSummaries();
    }
    if (state.source) rows = rows.filter(r => r.source === state.source);
    rows.sort((a, b) => b.id - a.id);
    state.rows = rows;
    return rows;
}

function renderList(container) {
    loadRows().then(rows => {
        container.replaceChildren();
        if (!rows.length) {
            container.append(el('div', { class: 'acl-empty' }, '还没有记录。发一条消息或触发一次 MVU 解析后再刷新。'));
            return;
        }
        const table = el('table', { class: 'acl-table' },
            el('thead', {}, el('tr', {}, ['时间', '发起方', '模型', '状态', 'Token 入/出', '耗时'].map(h => el('th', {}, h)))));
        const tb = el('tbody');
        for (const r of rows.slice(0, 500)) {
            const status = r.error ? (r.status ? `${r.status} ✗` : '失败') : (r.status ?? '…');
            tb.append(el('tr', { class: r.ok ? '' : 'acl-bad', title: r.error || r.preview || '', onclick: () => openDetail(r.id) },
                el('td', {}, fmtTime(r.ts)),
                el('td', {}, r.sourceLabel || SOURCE_LABELS[r.source] || r.source),
                el('td', { class: 'acl-model' }, r.model || '—'),
                el('td', {}, String(status) + (r.stream ? ' ⇶' : '')),
                el('td', {}, fmtTokens(r)),
                el('td', {}, r.durationMs != null ? `${(r.durationMs / 1000).toFixed(1)}s` : '—'),
            ));
        }
        table.append(tb);
        container.append(table);
        if (rows.length > 500) container.append(el('div', { class: 'acl-empty' }, `只显示最新 500 条（共 ${rows.length} 条）。`));
    }).catch(e => {
        container.replaceChildren(el('div', { class: 'acl-empty' }, '读取记录失败：' + (e?.message || e)));
    });
}

function pre(text) {
    return el('pre', { class: 'acl-pre' }, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
}
function section(title, content, open = false) {
    const d = el('details', { class: 'acl-sec' }, el('summary', {}, title), content);
    if (open) d.open = true;
    return d;
}

function messagesView(body) {
    const msgs = Array.isArray(body?.messages) ? body.messages
        : Array.isArray(body?.contents) ? body.contents.map(c => ({ role: c.role, content: (c.parts || []).map(p => p.text ?? JSON.stringify(p)).join('') }))
            : null;
    if (!msgs) return null;
    const wrap = el('div', { class: 'acl-msgs' });
    const sys = body?.system ?? body?.systemInstruction;
    if (sys) wrap.append(el('div', { class: 'acl-msg' }, el('div', { class: 'acl-role' }, 'system（顶层）'), pre(typeof sys === 'string' ? sys : JSON.stringify(sys, null, 2))));
    msgs.forEach((m, i) => {
        const content = typeof m.content === 'string' ? m.content : JSON.stringify(m.content, null, 2);
        wrap.append(el('div', { class: 'acl-msg' }, el('div', { class: 'acl-role' }, `#${i} ${m.role ?? ''}${m.name ? ` (${m.name})` : ''} · ${content.length} 字`), pre(content)));
    });
    return wrap;
}

async function openDetail(id) {
    const r = await logger.store.get(id);
    if (!r) return;
    const close = () => overlay.remove();
    const copyBtn = el('button', { class: 'menu_button', onclick: () => navigator.clipboard?.writeText(JSON.stringify(r, null, 2)) }, '复制整条 JSON');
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
    const body = el('div', { class: 'acl-modal-body' },
        info,
        msgs ? section(`提示词消息（${(r.requestBody.messages || r.requestBody.contents).length} 条）`, msgs, true) : null,
        section('回复正文（流式已拼接）', pre(r.responseText || '（空）'), true),
        r.reasoningText ? section('思考内容', pre(r.reasoningText)) : null,
        section('完整请求体（密钥类字段已删除）', pre(r.requestBody)),
        section('请求头（密钥类请求头已删除）', pre(r.requestHeaders)),
        r.rawChunks ? section(`原始流式片段（${r.rawChunks.length} 段${r.rawChunksTruncated ? '，已截断' : ''}）`, pre(r.rawChunks.join(''))) : null,
        r.responseBody != null ? section('原始响应', pre(r.responseBody)) : null,
        section('响应头', pre(r.responseHeaders)),
        r.fetchWrappers?.length ? section(`fetch 包装层（${r.fetchWrappers.length} 层：别的脚本给 fetch 套的壳；记录到的是穿过它们之后真正发出的请求）`, pre(r.fetchWrappers.join('\n'))) : null,
        r.stack ? section('调用栈（用于判断发起方）', pre(r.stack)) : null,
    );
    const overlay = el('div', { class: 'acl-overlay', onclick: e => { if (e.target === overlay) close(); } },
        el('div', { class: 'acl-modal' },
            el('div', { class: 'acl-modal-head' }, el('b', {}, `请求详情 #${r.id}`), el('span', { class: 'acl-spacer' }), copyBtn, el('button', { class: 'menu_button', onclick: close }, '关闭')),
            body));
    document.body.append(overlay);
}

async function doExport() {
    const ids = new Set(state.rows.map(r => r.id));
    const all = await logger.store.listRecords();
    const picked = all.filter(r => ids.has(r.id)).sort((a, b) => a.id - b.id);
    const blob = new Blob([exportJson(picked)], { type: 'application/json' });
    const a = el('a', { href: URL.createObjectURL(blob), download: `api-call-log-${new Date().toISOString().replace(/[:.]/g, '-')}.json` });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10000);
}

function buildPanel() {
    const s = getSettings();
    const list = el('div', { class: 'acl-list' });
    const refresh = () => renderList(list);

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

    const sourceSel = el('select', { class: 'text_pole', onchange: e => { state.source = e.target.value; refresh(); } },
        el('option', { value: '' }, '全部发起方'),
        Object.entries(SOURCE_LABELS).map(([k, v]) => el('option', { value: k }, v)));
    let kwTimer;
    const kw = el('input', { type: 'search', class: 'text_pole', placeholder: '关键字（搜索全文）', oninput: e => {
        clearTimeout(kwTimer); kwTimer = setTimeout(() => { state.keyword = e.target.value; refresh(); }, 300);
    } });

    const content = el('div', { class: 'inline-drawer-content acl-panel' },
        el('div', { class: 'acl-row' },
            el('label', { class: 'checkbox_label' }, enabled, '记录大模型请求'),
            el('label', { class: 'checkbox_label', title: '用调用栈判断是谁发的请求；关掉会稍微省一点性能，但发起方判断会变粗' }, stack, '记录调用栈')),
        el('div', { class: 'acl-row' }, num('maxRecords', '最多条数', 10, 10000), num('maxMB', '最大体积 MB', 1, 1024)),
        el('div', { class: 'acl-row' }, sourceSel, kw),
        el('div', { class: 'acl-row' },
            el('button', { class: 'menu_button', onclick: refresh }, '刷新'),
            el('button', { class: 'menu_button', onclick: () => doExport().catch(e => alert('导出失败：' + e.message)) }, '导出当前列表 JSON'),
            el('button', { class: 'menu_button acl-danger', onclick: async () => {
                if (!confirm('确定清空全部请求记录？此操作不能撤销。')) return;
                await logger.store.clear(); refresh();
            } }, '清空')),
        el('div', { class: 'acl-dim' }, '密钥、密码类请求头和字段在保存前整项删除，记录、详情和导出里都不会出现。'),
        list);

    const root = el('div', { class: 'acl-settings', id: 'api_call_logger_settings' },
        el('div', { class: 'inline-drawer' },
            el('div', { class: 'inline-drawer-toggle inline-drawer-header', onclick: () => { state.open = true; refresh(); } },
                el('b', {}, 'API 请求记录器'),
                el('div', { class: 'inline-drawer-icon fa-solid fa-circle-chevron-down down' })),
            content));

    let t;
    logger.addEventListener('record', () => {
        if (!state.open) return;
        clearTimeout(t); t = setTimeout(refresh, 400);
    });
    return root;
}

function mountPanel() {
    if (document.getElementById('api_call_logger_settings')) return;
    const host = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!host) return false;
    host.append(buildPanel());
    return true;
}

if (!mountPanel()) {
    const c = ctx();
    const ev = c?.eventTypes?.APP_READY;
    if (ev && c.eventSource) c.eventSource.once?.(ev, mountPanel);
    else document.addEventListener('DOMContentLoaded', mountPanel, { once: true });
}
