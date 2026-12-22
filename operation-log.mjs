export const OPERATION_TYPE_LABELS = {
  codex: 'Codex 会话采集',
  project_materials: '项目材料导入',
  media: 'OCR 与音视频转写',
  storage: '大型原件与依赖整理',
  analysis: '知识与工具分析',
  cognition: '认知提炼',
  recap: '关联复盘',
  manual_import: '手动上传与登记',
};

const OPERATION_STATUSES = new Set(['running', 'completed', 'failed', 'interrupted']);

export function compactOperationResult(result) {
  if (!result || typeof result !== 'object') return result;
  const compact = { ...result };
  delete compact.item_results;
  if (Array.isArray(compact.errors)) compact.errors = compact.errors.slice(0, 50);
  return compact;
}

export function createOperationLog({ operationId, type, title, mode = null, total = null, startedAt = new Date().toISOString() }) {
  if (!operationId || !OPERATION_TYPE_LABELS[type]) throw new Error('操作日志需要有效的编号和类别。');
  const label = OPERATION_TYPE_LABELS[type];
  return {
    operation_id: operationId,
    type,
    label,
    title: title || label,
    mode,
    status: 'running',
    started_at: startedAt,
    updated_at: startedAt,
    progress: { completed: 0, total: Number.isFinite(total) ? total : null, current: '' },
    summary: '任务已启动',
    events: [{ time: startedAt, message: '任务已启动', tone: 'info' }],
    item_results: [],
  };
}

export function updateOperationLog(operation, { message, current, completed, total, item, items, tone = 'info', at = new Date().toISOString() }) {
  const itemUpdates = [...(items || []), ...(item ? [item] : [])];
  const mergedItems = new Map(operation.item_results.map((entry, index) => [entry.data_id || entry.title || 'item-' + index, entry]));
  for (const [index, entry] of itemUpdates.entries()) mergedItems.set(entry.data_id || entry.title || 'new-' + index, entry);
  const next = {
    ...operation,
    updated_at: at,
    progress: {
      completed: Number.isFinite(completed) ? completed : operation.progress.completed,
      total: Number.isFinite(total) ? total : operation.progress.total,
      current: current === undefined ? operation.progress.current : current,
    },
    events: [...operation.events, ...(message ? [{ time: at, message, tone }] : [])].slice(-200),
    item_results: [...mergedItems.values()].slice(-200),
  };
  if (message) next.summary = message;
  return next;
}

export function finishOperationLog(operation, { status = 'completed', summary, at = new Date().toISOString(), result = null } = {}) {
  if (!OPERATION_STATUSES.has(status) || status === 'running') throw new Error('操作日志结束状态无效。');
  const finalSummary = summary || (status === 'completed' ? '任务已完成' : status === 'failed' ? '任务失败' : '服务重启时任务仍未结束');
  const next = updateOperationLog(operation, {
    message: finalSummary,
    current: '',
    tone: status === 'completed' ? 'success' : 'error',
    at,
  });
  next.status = status;
  if (status === 'completed' && Number.isFinite(next.progress.total)) next.progress.completed = next.progress.total;
  next.completed_at = at;
  if (result) next.result = compactOperationResult(result);
  return next;
}

export function filterAndPageOperationLogs(items, { type = 'all', status = 'all', page = 1, pageSize = 10 } = {}) {
  const filtered = items.filter((item) => (type === 'all' || item.type === type) && (status === 'all' || item.status === status));
  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const safePage = Math.min(Math.max(1, Number(page) || 1), totalPages);
  const start = (safePage - 1) * pageSize;
  return { items: filtered.slice(start, start + pageSize), total, page: safePage, page_size: pageSize, total_pages: totalPages };
}
