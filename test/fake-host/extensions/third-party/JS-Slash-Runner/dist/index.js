// 模拟酒馆助手的 generate()：和真实版本一样，在父页面里调用 fetch 走酒馆后端
export async function generate(body, headers) {
    const r = await fetch('/api/backends/chat-completions/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    return r.json();
}
