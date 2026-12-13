// 模拟另一个第三方插件直连 OpenAI 兼容接口
export async function call(body, headers) {
    const r = await fetch('/v1/chat/completions', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return r.json();
}
