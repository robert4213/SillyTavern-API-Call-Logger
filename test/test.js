// 在真实浏览器（无头 Chrome）里跑的离线测试。只用假密钥和本地假服务器。
import { ApiCallLogger, LogStore, exportJson, detectLlmRequest } from '/ext/core.js';
import { sendOpenAIRequest } from '/scripts/openai.js';
import { generate as thGenerate } from '/scripts/extensions/third-party/JS-Slash-Runner/dist/index.js';
import { call as otherExtCall } from '/scripts/extensions/third-party/OtherExt/index.js';

const KEY = 'sk-or-v1-FAKE0000111122223333444455556666';
const PROXY = 'FAKE-proxy-pass-XYZ987';
const GKEY = 'AIzaFAKEFAKEFAKEFAKEFAKE1234567';
const ANT = 'FAKE-anthropic-key-0099887766';
const ALL_SECRETS = [KEY, PROXY, GKEY, ANT, 'FAKE0000111122223333', 'XYZ987'];
// 记录里不能出现的键名 / 占位字样（大小写不敏感）
const FORBIDDEN_NAMES = ['redacted', 'authorization', 'x-api-key', 'api_key', 'apikey', 'proxy_password', 'x-csrf-token', 'password', 'secret', 'access_token', 'key='];
const hasOwn = (o, k) => !!o && Object.keys(o).some(x => x.toLowerCase() === k.toLowerCase());

const results = [];
const internalErrors = [];
const settings = { enabled: true, maxRecords: 500, maxMB: 50, maxFieldKB: 4096, captureStack: true };
const store = new LogStore('acl-test-' + Date.now());
const logger = new ApiCallLogger({ store, getSettings: () => settings, onError: e => internalErrors.push(String(e?.stack || e)) });
logger.installInWindow(window, 'top');
window.TH = { generate: thGenerate };

const sleep = ms => new Promise(r => setTimeout(r, ms));
let tagSeq = 0;
const newTag = name => `${name}-${++tagSeq}`;
const msgs = tag => [
    { role: 'system', content: `系统提示 ${tag}：现在是 1999 年 5 月 3 日。` },
    { role: 'user', content: `用户消息 ${tag}，带一个长段落。`.repeat(3) },
];

function check(name, cond, detail = '') {
    results.push({ name, pass: !!cond, detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
}
async function test(name, fn) {
    try { await fn(); } catch (e) { results.push({ name, pass: false, detail: '异常：' + (e?.stack || e) }); }
}
async function findRecord(pred, timeout = 6000) {
    const t0 = performance.now();
    while (performance.now() - t0 < timeout) {
        const all = await store.listRecords();
        const r = all.find(pred);
        if (r) return r;
        await sleep(50);
    }
    return null;
}
const byTag = tag => r => r.requestHeaders?.['x-test-tag'] === tag;
async function serverGot(tag) { return (await fetch('/__received?tag=' + encodeURIComponent(tag))).json(); }

function parseSse(text) {
    let out = '';
    for (const line of text.split('\n')) {
        if (!line.startsWith('data: ')) continue;
        const d = line.slice(6);
        if (d === '[DONE]') continue;
        try { out += JSON.parse(d).choices?.[0]?.delta?.content ?? ''; } catch { /* ignore */ }
    }
    return out;
}

async function readStreamTimed(resp) {
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    const times = []; let text = '';
    const t0 = performance.now();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        times.push(performance.now() - t0);
        text += dec.decode(value, { stream: true });
    }
    return { text, times, total: performance.now() - t0 };
}

function streamRequest(tag, gap) {
    return fetch('/v1/chat/completions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'x-test-tag': tag, 'x-test-gap': String(gap) },
        body: JSON.stringify({ model: 'fake/stream-model', stream: true, messages: msgs(tag) }),
    });
}

function makeIframe({ code, blob = false, id }) {
    const html = `<!doctype html><meta charset="utf-8"><script>${code}<\/script>`;
    const f = document.createElement('iframe');
    f.id = id;
    if (blob) f.src = URL.createObjectURL(new Blob([html], { type: 'text/html' }));
    else f.srcdoc = html;
    const loaded = new Promise(r => f.addEventListener('load', r, { once: true }));
    document.body.append(f);
    return { f, loaded };
}
function waitMessage(tag, timeout = 6000) {
    return new Promise((resolve, reject) => {
        const t = setTimeout(() => { window.removeEventListener('message', h); reject(new Error('等待 iframe 消息超时：' + tag)); }, timeout);
        function h(e) { if (e.data?.tag === tag) { clearTimeout(t); window.removeEventListener('message', h); resolve(e.data); } }
        window.addEventListener('message', h);
    });
}
// iframe 内的请求代码：收到 go 后用 iframe 自己的 fetch 发请求
const iframeFetchCode = (tag, useParent = false) => `
  window.__ready = true;
  addEventListener('message', async e => {
    if (e.data !== 'go') return;
    const f = ${useParent ? 'parent.fetch' : 'fetch'};
    const r = await f(top.location.origin + '/v1/chat/completions', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ${KEY}', 'x-test-tag': '${tag}' },
      body: JSON.stringify({ model: 'fake/iframe', stream: true, messages: [{ role: 'user', content: 'iframe ${tag}' }] }) });
    const text = await r.text();
    top.postMessage({ tag: '${tag}', text }, '*');
  });`;

// ================================================================ 测试

await test('TauriTavern 内部 IPC 不算大模型请求', async () => {
    const body = JSON.stringify({ model: 'gpt-4o', requests: [{ messages: [{ role: 'user', content: 'hi' }] }] });
    check('ipc 数 token 不记录', detectLlmRequest('http://ipc.localhost/count_openai_tokens_batch', 'POST', body, location.href) === null);
    check('ipc 生成流水线不重复记录', detectLlmRequest('http://ipc.localhost/start_chat_completion_stream', 'POST', JSON.stringify({ dto: { model: 'x', messages: [] } }), location.href) === null);
    check('页面层生成接口照常识别', detectLlmRequest('/api/backends/chat-completions/generate', 'POST', '{}', location.href) === 'st-backend');
});

await test('非流式请求：完整记录、密钥脱敏、请求原样到达', async () => {
    const tag = newTag('plain');
    const body = JSON.stringify({ model: 'fake/plain-model', stream: false, messages: msgs(tag), api_key: KEY });
    const r = await fetch('/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'x-test-tag': tag }, body });
    const j = await r.json();
    check('页面拿到的回复正常', j.choices[0].message.content === '这是非流式回复。');
    const got = await serverGot(tag);
    check('服务器收到的请求体和发出的完全一样', got.body === body);
    check('服务器收到的 Authorization 是原值（没被改）', got.headers.authorization === `Bearer ${KEY}`);
    const rec = await findRecord(byTag(tag));
    check('有记录', !!rec);
    check('记录：回复正文', rec?.responseText === '这是非流式回复。', rec?.responseText);
    check('记录：usage 111/7', rec?.usage?.input === 111 && rec?.usage?.output === 7, rec?.usage);
    check('记录：模型', rec?.model === 'fake/plain-model', rec?.model);
    check('记录：messages 全文', JSON.stringify(rec?.requestBody?.messages) === JSON.stringify(msgs(tag)));
    check('记录：Authorization 请求头整项不存在', rec && !hasOwn(rec.requestHeaders, 'Authorization'), rec?.requestHeaders);
    check('记录：请求体 api_key 键整个删除', rec && !hasOwn(rec.requestBody, 'api_key'), Object.keys(rec?.requestBody || {}));
    check('记录：状态 200、耗时有值', rec?.status === 200 && rec?.durationMs >= 0);
});

await test('流式请求：不被阻塞、不被拖慢、拼接完整', async () => {
    const gap = 80;
    settings.enabled = false;
    const base = await readStreamTimed(await streamRequest(newTag('baseline'), gap));
    settings.enabled = true;
    const tag = newTag('stream');
    const t0 = performance.now();
    const resp = await streamRequest(tag, gap);
    const ttfb = performance.now() - t0;
    const run = await readStreamTimed(resp);
    const expected = '你好，这是流式回复的第七段。';
    check('页面拿到的流式内容完整', parseSse(run.text) === expected, parseSse(run.text));
    check('开启记录后，页面收到的原始字节与关闭时一致', run.text === base.text);
    check('首个数据块很快到达（逐块到达，没有等全部结束）', run.times[0] < gap * 3, `首块 ${run.times[0].toFixed(0)}ms，总 ${run.total.toFixed(0)}ms`);
    check('数据块分多次到达', run.times.length >= 5, `块数 ${run.times.length}`);
    check('总耗时与关闭记录时相差不到 300ms', Math.abs(run.total - base.total) < 300, `开启 ${run.total.toFixed(0)}ms / 关闭 ${base.total.toFixed(0)}ms / ttfb ${ttfb.toFixed(0)}ms`);
    const rec = await findRecord(byTag(tag));
    check('记录：流式正文已拼接', rec?.responseText === expected, rec?.responseText);
    check('记录：思考内容', rec?.reasoningText === '先想一下。', rec?.reasoningText);
    check('记录：usage 321/10', rec?.usage?.input === 321 && rec?.usage?.output === 10, rec?.usage);
    check('记录：保留原始片段', Array.isArray(rec?.rawChunks) && rec.rawChunks.join('').includes('data: [DONE]'), rec?.rawChunks?.length);
    check('记录：结束原因 stop', rec?.finishReason === 'stop');
    check('记录：stream=true', rec?.stream === true);
    check('关闭记录时那次请求没有被记下', !(await store.listRecords()).some(r => String(r.requestHeaders?.['x-test-tag']).startsWith('baseline')));
});

await test('报错响应：错误被记录，回显的密钥也被脱敏，页面拿到原样报错', async () => {
    const tag = newTag('fail');
    const r = await fetch('/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'x-test-tag': tag, 'x-test-fail': '1' }, body: JSON.stringify({ model: 'fake/x', messages: msgs(tag) }) });
    const t = await r.text();
    check('页面拿到 401 和原始报错（包含服务器回显的内容，未被改写）', r.status === 401 && t.includes(KEY));
    const rec = await findRecord(byTag(tag));
    check('记录：状态 401、ok=false', rec?.status === 401 && rec?.ok === false);
    check('记录：错误信息', /Invalid key/.test(rec?.error || ''), rec?.error);
    check('记录：错误信息里没有真实密钥', !JSON.stringify(rec).includes('FAKE0000111122223333'), rec?.error);
});

await test('网络失败：记录错误，页面照常收到异常', async () => {
    const tag = newTag('neterr');
    let pageErr = null;
    try { await fetch('http://127.0.0.1:1/v1/chat/completions', { method: 'POST', headers: { 'x-test-tag': tag }, body: JSON.stringify({ model: 'm', messages: [] }) }); } catch (e) { pageErr = e; }
    check('页面收到 TypeError', pageErr instanceof TypeError, String(pageErr));
    const rec = await findRecord(byTag(tag));
    check('记录：有错误、无状态码', !!rec?.error && rec?.status == null, rec?.error);
});

await test('中途取消的流式请求：记录部分内容和中止原因', async () => {
    const tag = newTag('abort');
    const ac = new AbortController();
    const resp = await fetch('/v1/chat/completions', { method: 'POST', signal: ac.signal, headers: { 'Content-Type': 'application/json', 'x-test-tag': tag, 'x-test-gap': '100' }, body: JSON.stringify({ model: 'fake/abort', stream: true, messages: msgs(tag) }) });
    const reader = resp.body.getReader();
    await reader.read(); await reader.read();
    ac.abort();
    let pageErr = null;
    try { for (;;) { const { done } = await reader.read(); if (done) break; } } catch (e) { pageErr = e; }
    check('页面收到 AbortError', pageErr?.name === 'AbortError', String(pageErr));
    const rec = await findRecord(byTag(tag));
    check('记录：中止错误', /Abort/.test(rec?.error || ''), rec?.error);
    check('记录：保留了中止前的部分内容', (rec?.responseText || '').startsWith('你好'), rec?.responseText);
});

await test('酒馆主生成（模拟 scripts/openai.js，后端接口带代理密码和自定义头）', async () => {
    const tag = newTag('stmain');
    const body = { model: 'fake/st-main', stream: true, messages: msgs(tag), chat_completion_source: 'custom', custom_url: 'https://openrouter.ai/api/v1', proxy_password: PROXY, custom_include_headers: `Authorization: Bearer ${KEY}\nX-Title: test` };
    const r = await sendOpenAIRequest(body, { 'x-test-tag': tag, 'X-CSRF-Token': 'csrf-FAKE-123456' });
    await r.text();
    const rec = await findRecord(byTag(tag));
    check('发起方 = 酒馆主生成', rec?.source === 'st-main', `${rec?.source} / ${rec?.sourceReason}`);
    check('proxy_password 键整个删除', rec && !hasOwn(rec.requestBody, 'proxy_password'), Object.keys(rec?.requestBody || {}));
    const cih = String(rec?.requestBody?.custom_include_headers);
    check('custom_include_headers 里的 Authorization 行整行删除，其他头保留', !cih.includes(KEY) && !/authorization|bearer/i.test(cih) && cih.includes('X-Title: test'), cih);
    check('X-CSRF-Token 请求头整项不存在', rec && !hasOwn(rec.requestHeaders, 'X-CSRF-Token'), rec?.requestHeaders);
});

await test('酒馆助手 generate（父页面调用）→ 酒馆助手', async () => {
    const tag = newTag('th');
    await thGenerate({ model: 'fake/th', messages: msgs(tag), proxy_password: PROXY }, { 'x-test-tag': tag });
    const rec = await findRecord(byTag(tag));
    check('发起方 = 酒馆助手 / 卡内脚本', rec?.source === 'tavern-helper', `${rec?.source} / ${rec?.sourceReason}`);
});

await test('其他插件直连 → 其他插件：OtherExt', async () => {
    const tag = newTag('ext');
    await otherExtCall({ model: 'fake/ext', messages: msgs(tag) }, { 'x-test-tag': tag });
    const rec = await findRecord(byTag(tag));
    check('发起方 = 其他插件 OtherExt', rec?.source === 'extension' && rec?.sourceLabel.includes('OtherExt'), `${rec?.sourceLabel}`);
});

await test('Claude 流式（x-api-key）', async () => {
    const tag = newTag('claude');
    const r = await fetch('/v1/messages', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-api-key': ANT, 'anthropic-version': '2023-06-01', 'x-test-tag': tag }, body: JSON.stringify({ model: 'claude-fake', stream: true, system: '系统', messages: msgs(tag) }) });
    await r.text();
    const rec = await findRecord(byTag(tag));
    check('Claude：正文拼接', rec?.responseText === 'Claude 回复', rec?.responseText);
    check('Claude：usage 55/4', rec?.usage?.input === 55 && rec?.usage?.output === 4, rec?.usage);
    check('Claude：x-api-key 请求头整项不存在，其他头保留', rec && !hasOwn(rec.requestHeaders, 'x-api-key') && rec.requestHeaders['anthropic-version'] === '2023-06-01', rec?.requestHeaders);
    check('Claude：结束原因', rec?.finishReason === 'end_turn');
});

await test('Gemini 流式（URL 里带 key 参数）', async () => {
    const tag = newTag('gemini');
    const r = await fetch(`/v1beta/models/gemini-fake:streamGenerateContent?alt=sse&key=${GKEY}`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-tag': tag }, body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hi ' + tag }] }] }) });
    await r.text();
    const rec = await findRecord(byTag(tag));
    check('Gemini：正文拼接', rec?.responseText === 'Gemini 回复', rec?.responseText);
    check('Gemini：usage 77/3', rec?.usage?.input === 77 && rec?.usage?.output === 3, rec?.usage);
    check('Gemini：URL 的 key 参数整个删除，其他参数保留', !!rec && !/[?&]key=/.test(rec.url) && !rec.url.includes(GKEY) && rec.url.includes('alt=sse'), rec?.url);
    check('Gemini：模型名从 URL 取出', rec?.model === 'gemini-fake', rec?.model);
});

await test('XMLHttpRequest 请求', async () => {
    const tag = newTag('xhr');
    const body = JSON.stringify({ model: 'fake/xhr', messages: msgs(tag) });
    const text = await new Promise((resolve, reject) => {
        const x = new XMLHttpRequest();
        x.open('POST', '/v1/chat/completions');
        x.setRequestHeader('Content-Type', 'application/json');
        x.setRequestHeader('Authorization', `Bearer ${KEY}`);
        x.setRequestHeader('x-test-tag', tag);
        x.onload = () => resolve(x.responseText); x.onerror = reject;
        x.send(body);
    });
    check('XHR：页面拿到回复', JSON.parse(text).choices[0].message.content === '这是非流式回复。');
    const got = await serverGot(tag);
    check('XHR：服务器收到原样请求体和密钥', got.body === body && got.headers.authorization === `Bearer ${KEY}`);
    const rec = await findRecord(byTag(tag));
    check('XHR：记录 transport=xhr、正文，Authorization 不存在', rec?.transport === 'xhr' && rec?.responseText === '这是非流式回复。' && !hasOwn(rec?.requestHeaders, 'Authorization'), rec && { t: rec.transport, h: rec.requestHeaders });
});

await test('Request 对象作为参数', async () => {
    const tag = newTag('reqobj');
    const body = JSON.stringify({ model: 'fake/req', messages: msgs(tag) });
    const r = await fetch(new Request('/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'x-test-tag': tag }, body }));
    await r.json();
    const got = await serverGot(tag);
    check('Request：服务器收到原样请求体', got.body === body);
    const rec = await findRecord(byTag(tag));
    check('Request：记录到请求体', JSON.stringify(rec?.requestBody?.messages) === JSON.stringify(msgs(tag)));
});

await test('非大模型请求不记录', async () => {
    await (await fetch('/static/app.css')).text();
    await (await fetch('/api/tokenizers/openai/count', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ model: 'x', messages: [{ role: 'user', content: 'x' }] }) })).text();
    await sleep(500);
    const all = await store.listRecords();
    check('静态资源和分词接口没有被记录', !all.some(r => /app\.css|tokenizers/.test(r.url)), all.map(r => r.url).filter(u => /css|token/.test(u)));
});

await test('同源 srcdoc iframe：用 iframe 自己的 fetch', async () => {
    const tag = newTag('ifr');
    const { f, loaded } = makeIframe({ code: iframeFetchCode(tag), id: 'TH-script-test' });
    await loaded; await sleep(0);
    const wait = waitMessage(tag);
    f.contentWindow.postMessage('go', '*');
    const m = await wait;
    check('iframe：页面拿到完整流', parseSse(m.text) === '你好，这是流式回复的第七段。');
    const rec = await findRecord(byTag(tag));
    check('iframe：被记录，窗口标为 iframe', rec?.realm?.startsWith('iframe:'), rec?.realm);
    check('iframe：发起方 = iframe 脚本', rec?.source === 'iframe', `${rec?.source} / ${rec?.sourceReason}`);
    check('iframe：Authorization 请求头整项不存在', rec && !hasOwn(rec.requestHeaders, 'Authorization'));
});

await test('同源 iframe 调用父页面的 fetch', async () => {
    const tag = newTag('ifrparent');
    const { f, loaded } = makeIframe({ code: iframeFetchCode(tag, true), id: 'ifr-parent' });
    await loaded;
    const wait = waitMessage(tag);
    f.contentWindow.postMessage('go', '*');
    await wait;
    const rec = await findRecord(byTag(tag));
    check('父 fetch：被记录', !!rec);
    check('父 fetch：从调用栈认出 iframe 脚本', rec?.source === 'iframe', `${rec?.realm} / ${rec?.source} / ${rec?.sourceReason}`);
});

await test('blob: URL 的 iframe', async () => {
    const tag = newTag('blob');
    const { f, loaded } = makeIframe({ code: iframeFetchCode(tag), blob: true, id: 'ifr-blob' });
    await loaded;
    const wait = waitMessage(tag);
    f.contentWindow.postMessage('go', '*');
    await wait;
    const rec = await findRecord(byTag(tag));
    check('blob iframe：被记录', rec?.realm?.startsWith('iframe:'), rec?.realm);
});

await test('嵌套 iframe（iframe 里的 iframe）', async () => {
    const tag = newTag('nested');
    const innerHtml = `<!doctype html><script>${iframeFetchCode(tag)}<\/script>`;
    const outerCode = `
      const i = document.createElement('iframe'); i.id = 'inner';
      i.srcdoc = ${JSON.stringify(innerHtml).replace(/<\//g, '<\\/')};
      document.documentElement.append(i);`;
    const { f, loaded } = makeIframe({ code: outerCode, id: 'ifr-outer' });
    await loaded;
    let innerWin = null;
    for (let i = 0; i < 100 && !(innerWin = f.contentWindow.frames[0])?.__ready; i++) await sleep(30);
    await sleep(30);
    const wait = waitMessage(tag);
    innerWin.postMessage('go', '*');
    await wait;
    const rec = await findRecord(byTag(tag));
    check('嵌套 iframe：被记录', rec?.realm?.startsWith('iframe:'), rec?.realm);
});

await test('iframe 里的 XMLHttpRequest', async () => {
    const tag = newTag('ifrxhr');
    const code = `
      addEventListener('message', e => {
        if (e.data !== 'go') return;
        const x = new XMLHttpRequest(); x.open('POST', '/v1/chat/completions');
        x.setRequestHeader('x-api-key', '${ANT}'); x.setRequestHeader('x-test-tag', '${tag}');
        x.onload = () => parent.postMessage({ tag: '${tag}', text: x.responseText }, '*');
        x.send(JSON.stringify({ model: 'fake/ifr-xhr', messages: [{ role: 'user', content: 'x' }] }));
      });`;
    const { f, loaded } = makeIframe({ code, id: 'ifr-xhr' });
    await loaded;
    const wait = waitMessage(tag);
    f.contentWindow.postMessage('go', '*');
    await wait;
    const rec = await findRecord(byTag(tag));
    check('iframe XHR：被记录，x-api-key 不存在', rec?.transport === 'xhr' && !hasOwn(rec?.requestHeaders, 'x-api-key'), rec && rec.realm);
});

await test('iframe 脚本在页面解析时立刻发请求（已知限制，仅记录结果）', async () => {
    const tag = newTag('ifrimmediate');
    const code = `fetch('/v1/chat/completions', { method: 'POST', headers: { 'x-test-tag': '${tag}' }, body: JSON.stringify({ model: 'fake/immediate', messages: [{ role: 'user', content: 'x' }] }) });`;
    const { loaded } = makeIframe({ code, id: 'ifr-immediate' });
    await loaded;
    const rec = await findRecord(byTag(tag), 1500);
    results.push({ name: '【信息】iframe 解析阶段立即发出的请求是否被记录', pass: true, info: true, detail: rec ? '被记录了' : '没被记录（符合 README 写明的限制）' });
});

await test('MVU 风格：iframe 脚本经酒馆助手 generate 发出变量更新请求', async () => {
    const tag = newTag('mvu');
    const code = `
      addEventListener('message', async e => {
        if (e.data !== 'go') return;
        const r = await parent.TH.generate({ model: 'fake/mvu', messages: [
          { role: 'system', content: '请根据剧情输出 <UpdateVariable> 块，使用 JSONPatch 格式。当前日期：1999-05-03' },
          { role: 'user', content: '剧情正文……' } ], proxy_password: '${PROXY}' }, { 'x-test-tag': '${tag}' });
        parent.postMessage({ tag: '${tag}', text: JSON.stringify(r) }, '*');
      });`;
    const { f, loaded } = makeIframe({ code, id: 'TH-script-mvu' });
    await loaded;
    const wait = waitMessage(tag);
    f.contentWindow.postMessage('go', '*');
    await wait;
    const rec = await findRecord(byTag(tag));
    check('MVU：发起方 = MVU 额外解析', rec?.source === 'mvu', `${rec?.source} / ${rec?.sourceReason}`);
    check('MVU：提示词全文可见（含日期）', JSON.stringify(rec?.requestBody?.messages).includes('1999-05-03'));
});

await test('卡内脚本从 iframe 给父页面 fetch 套钩子后，主生成仍判为酒馆主生成', async () => {
    const code = `
      const bridge = { nextFetch: parent.fetch };
      window.bridge = bridge;
      function cardHandleFetch(next, args) { return next.apply(null, args); }
      bridge.wrapper = async function () { return cardHandleFetch(bridge.nextFetch, Array.prototype.slice.call(arguments)); };
      parent.fetch = bridge.wrapper; window.__ready = true;`;
    const { f, loaded } = makeIframe({ code, id: 'card-fetch-hook' });
    await loaded;
    try {
        const tag = newTag('hooked');
        const r = await sendOpenAIRequest({ model: 'fake/hooked', stream: false, messages: msgs(tag) }, { 'x-test-tag': tag });
        await r.json();
        const rec = await findRecord(byTag(tag));
        check('套钩子后：请求仍被记录', !!rec);
        check('套钩子后：发起方 = 酒馆主生成', rec?.source === 'st-main', `${rec?.source} / ${rec?.sourceReason}`);
        check('套钩子后：记录里列出了包装层', (rec?.fetchWrappers || []).some(w => /about:srcdoc/.test(w)), rec?.fetchWrappers);
    } finally {
        window.fetch = f.contentWindow.bridge?.nextFetch || window.fetch;
        f.remove();
    }
});

await test('滚动删除：超过条数 / 体积上限时删最旧的', async () => {
    const s2 = new LogStore('acl-test-prune-' + Date.now());
    for (let i = 1; i <= 5; i++) await s2.add({ id: i, x: 'a' }, { id: i, size: 1000 }, { maxRecords: 3, maxBytes: 1e9 });
    let ids = (await s2.listSummaries()).map(s => s.id).sort();
    check('条数上限 3：只剩最新 3 条', JSON.stringify(ids) === '[3,4,5]', ids);
    await s2.prune({ maxRecords: 100, maxBytes: 2500 });
    ids = (await s2.listSummaries()).map(s => s.id).sort();
    check('体积上限 2500 字节（每条 1000）：只剩最新 2 条', JSON.stringify(ids) === '[4,5]', ids);
    check('完整记录与摘要同步删除', (await s2.listRecords()).length === 2);
    indexedDB.deleteDatabase(s2.dbName);
});

await test('全库与导出：任何假密钥都不出现', async () => {
    const all = await store.listRecords();
    const raw = JSON.stringify(all);
    const exported = exportJson(all);
    const leaks = ALL_SECRETS.filter(s => raw.includes(s) || exported.includes(s));
    check(`IndexedDB 原始数据和导出 JSON 中都没有假密钥原文（共 ${all.length} 条记录）`, leaks.length === 0 && all.length >= 15, leaks);
    const lowRaw = raw.toLowerCase(), lowExp = exported.toLowerCase();
    const names = FORBIDDEN_NAMES.filter(n => lowRaw.includes(n) || lowExp.includes(n));
    check('IndexedDB 原始数据和导出 JSON 中都没有 REDACTED 字样和密钥类键名', names.length === 0, names.map(n => {
        const i = lowExp.indexOf(n) >= 0 ? lowExp.indexOf(n) : lowRaw.indexOf(n);
        return n + ' @ ' + (lowExp.indexOf(n) >= 0 ? exported : raw).slice(Math.max(0, i - 60), i + 40);
    }));
    // 详情面板显示的就是存储里的同一份记录；这里再模拟面板渲染用的 JSON.stringify(…, null, 2)
    const panelText = all.map(r => JSON.stringify(r.requestBody, null, 2) + JSON.stringify(r.requestHeaders, null, 2) + r.url).join('\n').toLowerCase();
    check('详情面板要显示的请求体 / 请求头 / 地址里也没有这些内容', !FORBIDDEN_NAMES.some(n => panelText.includes(n)) && !ALL_SECRETS.some(x => panelText.includes(x.toLowerCase())));
    check('导出是合法 JSON', JSON.parse(exported).count === all.length);
    window.__exported = exported;
});

check('记录器内部没有报错', internalErrors.length === 0, internalErrors.slice(0, 3));

const summary = { total: results.filter(r => !r.info).length, failed: results.filter(r => !r.pass).length, results, ua: navigator.userAgent };
document.getElementById('out').textContent = JSON.stringify(summary, null, 2);
await fetch('/__result', { method: 'POST', body: JSON.stringify(summary) });
