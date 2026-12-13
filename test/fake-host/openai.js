// 模拟酒馆自身的 scripts/openai.js：主生成走酒馆后端接口
export async function sendOpenAIRequest(body, headers) {
    return fetch('/api/backends/chat-completions/generate', { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
}
