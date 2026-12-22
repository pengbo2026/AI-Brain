const ollamaUrl = (process.env.OLLAMA_BASE_URL || 'http://127.0.0.1:11434').replace(/\/$/, '');
export const embeddingModel = process.env.EMBEDDING_MODEL || 'bge-m3';
export const embeddingDimensions = 1024;

async function ollamaRequest(path, body, timeoutMs = 120_000) {
  const response = await fetch(`${ollamaUrl}${path}`, {
    method: body ? 'POST' : 'GET',
    headers: body ? { 'content-type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = await response.text();
    throw new Error(`本机向量模型请求失败（${response.status}）：${detail.slice(0, 240)}`);
  }
  return response.json();
}

export async function getEmbeddingStatus() {
  try {
    const result = await ollamaRequest('/api/tags', undefined, 1500);
    const modelReady = result.models?.some((model) =>
      model.name === embeddingModel || model.name.startsWith(`${embeddingModel}:`));
    return {
      status: modelReady ? 'ready' : 'model_missing',
      model: embeddingModel,
      dimensions: embeddingDimensions,
      runtime: 'ollama_local',
    };
  } catch {
    return {
      status: 'runtime_unavailable',
      model: embeddingModel,
      dimensions: embeddingDimensions,
      runtime: 'ollama_local',
    };
  }
}

export async function embedTexts(texts) {
  if (texts.length === 0) return [];
  const result = await ollamaRequest('/api/embed', {
    model: embeddingModel,
    input: texts,
  });
  if (!Array.isArray(result.embeddings) || result.embeddings.length !== texts.length) {
    throw new Error('本机向量模型返回的向量数量不符合预期。');
  }
  if (result.embeddings.some((embedding) => embedding.length !== embeddingDimensions)) {
    throw new Error(`本机向量模型应返回 ${embeddingDimensions} 维向量。`);
  }
  return result.embeddings;
}

export function vectorParameter(embedding) {
  return `[${embedding.join(',')}]`;
}
