// 一键离线测试：启动本地假服务器 → 用无头 Chrome/Edge 打开测试页 → 等测试页回传结果 → 打印并以退出码表示成败。
// 用法：node test/run.mjs   （可用环境变量 CHROME 指定浏览器路径）
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer } from './server.mjs';

const candidates = [
    process.env.CHROME,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
].filter(Boolean);
const browser = candidates.find(p => fs.existsSync(p));
if (!browser) { console.error('找不到 Chrome/Edge，请用环境变量 CHROME 指定路径'); process.exit(2); }

let resolveResult;
const resultP = new Promise(r => { resolveResult = r; });
const server = await startServer(0, r => resolveResult(r));
const port = server.address().port;
const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'acl-chrome-'));
const url = `http://127.0.0.1:${port}/test/test.html`;
const proc = spawn(browser, [
    '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
    `--user-data-dir=${profile}`, '--remote-debugging-port=0', url,
], { stdio: 'ignore' });

const timer = setTimeout(() => resolveResult({ timeout: true }), 90000);
const summary = await resultP;
clearTimeout(timer);
proc.kill();
server.close();
setTimeout(() => { try { fs.rmSync(profile, { recursive: true, force: true }); } catch { /* 浏览器可能还占着文件 */ } }, 1500);

if (summary.timeout) { console.error('测试超时：测试页没有回传结果'); process.exit(1); }
for (const r of summary.results) {
    const mark = r.info ? 'ℹ' : (r.pass ? '✔' : '✘');
    console.log(`${mark} ${r.name}${(!r.pass || r.info) && r.detail ? `  —— ${r.detail}` : ''}`);
}
console.log(`\n浏览器：${summary.ua}`);
console.log(`共 ${summary.total} 项检查，失败 ${summary.failed} 项`);
setTimeout(() => process.exit(summary.failed ? 1 : 0), 1600);
