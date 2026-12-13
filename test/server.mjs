// 离线测试用的本地假服务器：只监听 127.0.0.1，不连接任何真实模型。
// - /ext/*            扩展源码
// - /test/*           测试页面
// - /scripts/...      模拟酒馆自身脚本和酒馆助手脚本（用于测试“发起方”判断）
// - /v1/chat/completions、/v1/messages、/v1beta/models/...、/api/backends/.../generate  假大模型接口
// - /__received       测试页查询“服务器实际收到了什么”，用来证明请求没被改动
// - /__result         测试页回传结果
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const EXT = path.resolve(HERE, '..');
const received = new Map();
const TYPES = { '.js': 'text/javascript', '.mjs': 'text/javascript', '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.json': 'application/json' };

const sleep = ms => new Promise(r => setTimeout(r, ms));

function serveFile(res, file) {
    if (!file.startsWith(EXT) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404); return res.end('not found'); }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(file).pipe(res);
}

async function readBody(req) { let s = ''; for await (const c of req) s += c; return s; }

function remember(req, body) {
    const tag = req.headers['x-test-tag'];
    if (tag) received.set(tag, { url: req.url, headers: req.headers, body });
}

async function sse(res, events, gap) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
    for (const e of events) {
        if (res.destroyed) return;
        res.write(`data: ${typeof e === 'string' ? e : JSON.stringify(e)}\n\n`);
        await sleep(gap);
    }
    res.end();
}

const STREAM_PARTS = ['你好', '，', '这是', '流式', '回复', '的', '第', '七', '段', '。'];

export function startServer(port = 0, onResult = () => {}) {
    const server = http.createServer(async (req, res) => {
        const url = new URL(req.url, 'http://x');
        const p = decodeURIComponent(url.pathname);
        try {
            if (req.method === 'GET' && p.startsWith('/ext/')) return serveFile(res, path.join(EXT, p.slice(5)));
            if (req.method === 'GET' && p.startsWith('/test/')) return serveFile(res, path.join(HERE, p.slice(6)));
            if (req.method === 'GET' && p.startsWith('/scripts/')) return serveFile(res, path.join(HERE, 'fake-host', p.slice(9)));
            if (req.method === 'GET' && p === '/static/app.css') { res.writeHead(200, { 'Content-Type': 'text/css' }); return res.end('body{}'); }
            if (req.method === 'GET' && p === '/__received') {
                const r = received.get(url.searchParams.get('tag'));
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify(r || null));
            }
            if (req.method === 'POST' && p === '/__result') {
                const body = await readBody(req);
                res.writeHead(200); res.end('ok');
                return onResult(JSON.parse(body));
            }
            if (req.method !== 'POST') { res.writeHead(404); return res.end(); }

            const body = await readBody(req);
            remember(req, body);
            let json = {};
            try { json = JSON.parse(body); } catch { /* ignore */ }
            const gap = Number(req.headers['x-test-gap'] || 60);

            if (req.headers['x-test-fail']) {
                // 故意把收到的密钥“回显”到错误信息里，检验记录器是否会把它也脱敏
                res.writeHead(401, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ error: { message: `Invalid key: ${req.headers.authorization} / raw=${String(req.headers.authorization).replace(/^Bearer /, '')}`, code: 401 } }));
            }
            if (p === '/api/tokenizers/openai/count') {
                res.writeHead(200, { 'Content-Type': 'application/json' }); return res.end('{"token_count":12}');
            }
            if (p.endsWith('/chat/completions') || p === '/api/backends/chat-completions/generate') {
                if (json.stream) {
                    const events = STREAM_PARTS.map((t, i) => ({ id: 'c1', model: json.model, choices: [{ index: 0, delta: i === 0 ? { role: 'assistant', content: t, reasoning: '先想一下。' } : { content: t }, finish_reason: null }] }));
                    events.push({ id: 'c1', model: json.model, choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
                    events.push({ id: 'c1', model: json.model, choices: [], usage: { prompt_tokens: 321, completion_tokens: 10, total_tokens: 331 } });
                    events.push('[DONE]');
                    return sse(res, events, gap);
                }
                res.writeHead(200, { 'Content-Type': 'application/json' });
                return res.end(JSON.stringify({ id: 'c2', model: json.model, choices: [{ index: 0, message: { role: 'assistant', content: '这是非流式回复。' }, finish_reason: 'stop' }], usage: { prompt_tokens: 111, completion_tokens: 7, total_tokens: 118 } }));
            }
            if (p === '/v1/messages') {
                const events = [
                    { type: 'message_start', message: { model: json.model, usage: { input_tokens: 55, output_tokens: 1 } } },
                    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Claude ' } },
                    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: '回复' } },
                    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 4 } },
                    { type: 'message_stop' },
                ];
                return sse(res, events, 20);
            }
            if (/:streamGenerateContent$/.test(p)) {
                const events = [
                    { candidates: [{ content: { parts: [{ text: 'Gemini ' }] } }] },
                    { candidates: [{ content: { parts: [{ text: '回复' }] }, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 77, candidatesTokenCount: 3, totalTokenCount: 80 } },
                ];
                return sse(res, events, 20);
            }
            res.writeHead(404); res.end();
        } catch (e) {
            if (!res.headersSent) res.writeHead(500);
            res.end(String(e));
        }
    });
    return new Promise(resolve => server.listen(port, '127.0.0.1', () => resolve(server)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
    const port = Number(process.argv[2] || 5099);
    startServer(port, r => console.log(JSON.stringify(r, null, 2))).then(() => console.log(`测试服务器：http://127.0.0.1:${port}/test/test.html`));
}
