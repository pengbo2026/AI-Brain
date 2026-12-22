import test from 'node:test';
import assert from 'node:assert/strict';
import { createOperationLog, updateOperationLog, finishOperationLog, filterAndPageOperationLogs } from '../operation-log.mjs';

function completedLog(id, type, status = 'completed') {
  const started = createOperationLog({ operationId: id, type, title: id, startedAt: '2026-12-16T00:00:00.000Z' });
  const updated = updateOperationLog(started, { message: '处理中', completed: 1, total: 2, current: '文件.txt' });
  return finishOperationLog(updated, { status, summary: '结束', at: '2026-12-16T00:01:00.000Z' });
}

test('operation logs preserve progress events and final status', () => {
  const log = completedLog('op_a', 'analysis');
  assert.equal(log.status, 'completed');
  assert.deepEqual(log.progress, { completed: 2, total: 2, current: '' });
  assert.equal(log.events.length, 3);
});

test('operation logs filter by category and state then paginate', () => {
  const logs = [
    completedLog('op_a', 'analysis'),
    completedLog('op_b', 'analysis', 'failed'),
    completedLog('op_c', 'media'),
  ];
  const result = filterAndPageOperationLogs(logs, { type: 'analysis', status: 'all', page: 2, pageSize: 1 });
  assert.equal(result.total, 2);
  assert.equal(result.total_pages, 2);
  assert.equal(result.items[0].operation_id, 'op_b');
  assert.equal(result.page, 2);
});
