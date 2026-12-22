const baseUrl = (process.env.OLLAMA_BASE_URL || 'http://ollama:11434').replace(/\/$/, '');
const modelName = process.env.EMBEDDING_MODEL || 'bge-m3';

async function waitForOllama() {
  for (let attempt = 0; attempt < 90; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}/api/tags`, { signal: AbortSignal.timeout(3000) });
      if (response.ok) return response.json();
    } catch {
      // Ollama may still be starting. Retry briefly before giving up.
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new Error('Ollama 在 3 分钟内没有就绪。');
}

const tags = await waitForOllama();
const installed = tags.models?.some((model) =>
  model.name === modelName || model.name.startsWith(`${modelName}:`),
);

if (!installed) {
  console.log(`正在 Ollama 容器中准备向量模型 ${modelName}。首次下载需要等待一段时间。`);
  const response = await fetch(`${baseUrl}/api/pull`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: modelName, stream: true }),
  });
  if (!response.ok || !response.body) {
    throw new Error(`向量模型下载失败，Ollama 返回 HTTP ${response.status}。`);
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  let lastStatus = '';
  while (true) {
    const { value, done } = await reader.read();
    buffer += decoder.decode(value || new Uint8Array(), { stream: !done });
    const lines = buffer.split('\n');
    buffer = lines.pop() || '';
    for (const line of lines) {
      if (!line.trim()) continue;
      const progress = JSON.parse(line);
      const status = progress.status || '';
      if (status && status !== lastStatus) {
        console.log(status);
        lastStatus = status;
      }
      if (progress.error) throw new Error(`向量模型下载失败：${progress.error}`);
    }
    if (done) break;
  }
  console.log(`向量模型 ${modelName} 已下载。`);
} else {
  console.log(`向量模型 ${modelName} 已在本机缓存中。`);
}
