const analysisAgentBaseUrl = (process.env.ANALYSIS_AGENT_BASE_URL || 'http://127.0.0.1:4177').replace(/\/$/, '');

export async function getAnalysisAgentStatus() {
  try {
    const response = await fetch(`${analysisAgentBaseUrl}/health`, { signal: AbortSignal.timeout(1500) });
    if (!response.ok) throw new Error(`Analysis agent returned ${response.status}`);
    return await response.json();
  } catch {
    return {
      status: 'unavailable',
      service: 'local-analysis-agent',
      analysis_enabled: false,
      api_key_configured: false,
    };
  }
}

export async function runAnalysisAgentSyntheticSelfTest() {
  try {
    const response = await fetch(`${analysisAgentBaseUrl}/self-test`, {
      method: 'POST',
      signal: AbortSignal.timeout(120_000),
    });
    const payload = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, payload };
  } catch {
    return {
      ok: false,
      status: 503,
      payload: { error: '分析 Agent 当前不可用。' },
    };
  }
}

export async function analyzeTextRecord(payload) {
  const response = await fetch(`${analysisAgentBaseUrl}/analyze`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(240_000),
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw Object.assign(new Error(result.error || `分析服务返回 ${response.status}。`), { status: response.status });
  return result;
}
