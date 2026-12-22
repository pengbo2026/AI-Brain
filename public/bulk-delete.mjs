const labels = {
  'history:codex': '采集运行记录', 'history:project_materials': '项目材料导入记录',
  'history:storage': '整理运行记录', 'history:media': 'OCR 与转写运行记录',
  operations: '运行日志', files: '待上传文件', media: 'OCR 与音视频转写队列', analysis: '知识与工具分析队列',
  proposals: '分析分流记录', signals: '认知提炼队列', candidates: '认知候选',
  information: '信息库', tool: '工具库', knowledge: '知识库', cognition: '认知库', transit: '中转区',
  recap_sources: '复盘候选资料', recap_results: '复盘结果',
};

function deletionEffect(scope) {
  if (scope.startsWith('history:') || scope === 'operations') return '只清理此列表的运行记录。已采集的资料与处理结果都会保留。';
  if (scope === 'files') return '文件将从待上传列表移除，电脑中的原文件会保留。';
  if (['media','analysis','signals'].includes(scope)) return '删除本队列中的任务，停止对这些记录的后续调度。信息库原件和已有结果都会保留。';
  if (['proposals','candidates'].includes(scope)) return '删除此列表中的记录。来源资料、下游任务和已入库条目都会保留。';
  if (scope === 'information') return '资料将从信息库、搜索和相关队列中移除。依赖这些来源的认知可能暂时隐藏。原件保留，可通过 AI 智库恢复资料。';
  if (scope === 'transit') return '所选资料和候选将移出中转区，原始文件保留。';
  if (scope.startsWith('recap_')) return '只删除本次复盘中的所选记录。信息库原件和已送审的认知候选都会保留。';
  return '条目将从资料库、搜索和图谱中移除，可通过 AI 智库恢复。';
}

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(text, run, className = '') {
  const node = element('button', className, text);
  node.type = 'button';
  node.addEventListener('click', run);
  return node;
}

function confirmDeletion(scope, count, range) {
  const dialog = element('dialog', 'deletion-dialog');
  const title = element('h2', '', `确定删除 ${count} 条记录？`);
  title.id = 'deletion-title';
  dialog.setAttribute('aria-labelledby', title.id);
  const actions = element('div', 'deletion-actions');
  const cancel = button('取消', () => dialog.close('cancel'));
  cancel.autofocus = true;
  actions.append(cancel, button(`确认删除（${count}）`, () => dialog.close('delete'), 'delete-confirm'));
  dialog.append(element('strong', 'deletion-range', labels[scope] + ' · ' + range), title,
    element('p', '', deletionEffect(scope)), actions);
  document.body.append(dialog);
  return new Promise(resolve => {
    dialog.addEventListener('close', () => {
      dialog.remove();
      resolve(dialog.returnValue === 'delete');
    }, { once: true });
    dialog.showModal();
  });
}

const rowId = item => item.data_id ?? item.proposal_id ?? item.cognition_id ?? item.operation_id;

export async function deleteRecords(scope, items, recap_id) {
  const response = await fetch('/api/records/delete', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({scope, items, recap_id}),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || '删除失败，请刷新后重试。');
  return result.deleted;
}

// The same selection drives the existing run buttons and the deletion toolbar. Processing may accept a subset.
export function createSelection(host, scope, { selected = new Set(), onChange, reload, remove = deleteRecords } = {}) {
  const bar = element('div', 'selection-bar');
  bar.dataset.selection = scope;
  bar.setAttribute('role', 'group');
  bar.setAttribute('aria-label', labels[scope] + '批量操作');
  const summary = element('span', 'selection-summary');
  const feedback = element('div', 'selection-feedback');
  feedback.setAttribute('role', 'status');
  const pageLabel = element('label', 'select-page');
  const pageBox = element('input', 'media-task-select');
  pageBox.type = 'checkbox';
  pageLabel.append(pageBox, '全选本页');
  const all = button('全选所有记录', () => toggle([...available.keys()], true), 'select-all');
  const clear = button('清空选择', () => toggle([...selected], false), 'select-clear');
  const deleteButton = button('删除所选', () => submit([...selected], '已勾选记录'), 'delete-selected');
  const quick = element('details', 'delete-quick');
  const trigger = element('summary', '', '▾');
  trigger.setAttribute('aria-label', '更多删除方式');
  trigger.title = '删除本页或全部记录';
  const menu = element('div', 'delete-menu');
  const deletePage = button('删除本页', () => submit(pageIds, '本页记录'));
  const deleteAll = button('删除全部', () => submit([...available.keys()], allLabel()));
  menu.append(deletePage, deleteAll);
  quick.append(trigger, menu);
  quick.addEventListener('focusout', event => {
    if (event.relatedTarget && !quick.contains(event.relatedTarget)) quick.open = false;
  });
  quick.addEventListener('keydown', event => {
    if (event.key === 'Escape') { quick.open = false; trigger.focus(); }
  });
  document.addEventListener('pointerdown', event => {
    if (quick.open && !quick.contains(event.target)) quick.open = false;
  });
  const actions = element('div', 'delete-split');
  actions.append(deleteButton, quick);
  bar.append(pageLabel, all, summary, clear, actions);
  host.before(bar, feedback);
  bar.hidden = true;
  let filterKey;
  let isFiltered = false;
  let busy = false;
  let locked = false;
  let pageIds = [];
  let available = new Map();
  const bindings = new Map();
  const allLabel = () => isFiltered ? '全部筛选结果' : '全部记录';
  pageBox.onchange = () => toggle(pageIds, pageBox.checked);

  function toggle(ids, value) {
    for (const id of ids) {
      if (value && available.has(id)) selected.add(id);
      else selected.delete(id);
    }
    feedback.textContent = '';
    sync();
    onChange?.();
  }

  function syncBox(box, ids) {
    const count = ids.filter(id => selected.has(id)).length;
    box.checked = ids.length > 0 && count === ids.length;
    box.indeterminate = count > 0 && count < ids.length;
    box.disabled = !ids.length || busy || locked;
  }

  function sync() {
    syncBox(pageBox, pageIds);
    for (const [box, ids] of bindings) {
      if (!host.contains(box)) bindings.delete(box);
      else syncBox(box, ids);
    }
    summary.textContent = `已选 ${selected.size} / ${available.size} 条`;
    all.textContent = (isFiltered ? '全选筛选结果' : '全选所有记录') + `（${available.size}）`;
    all.disabled = busy || locked || selected.size === available.size;
    clear.hidden = !selected.size;
    clear.disabled = busy;
    deleteButton.textContent = busy ? '删除中…' : '删除所选';
    deleteButton.disabled = busy || locked || !selected.size;
    quick.hidden = !available.size || busy || locked;
    deletePage.textContent = `删除本页（${pageIds.length}）`;
    deletePage.disabled = !pageIds.length;
    deleteAll.textContent = `删除${allLabel()}（${available.size}）`;
    deleteAll.disabled = !available.size;
    bar.classList.toggle('has-selection', selected.size > 0);
  }

  function update(items, page, {key = '', filtered = false, disabled = false, eligible = () => true} = {}) {
    if (key !== filterKey) {
      quick.open = false;
      selected.clear();
      feedback.textContent = '';
    }
    filterKey = key;
    isFiltered = filtered;
    locked = disabled;
    const previous = available;
    available = new Map();
    for (const item of items) {
      if (!eligible(item)) continue;
      const id = rowId(item);
      available.set(id, {id, revision: item.row_revision, candidate: item.transit_kind === 'cognition_candidate'});
    }
    for (const id of selected) {
      if (!available.has(id) || previous.get(id)?.revision !== available.get(id).revision) selected.delete(id);
    }
    const nextPage = [...new Set(page.map(rowId).filter(id => available.has(id)))];
    if (locked || nextPage.length !== pageIds.length || nextPage.some((id, index) => id !== pageIds[index])) {
      quick.open = false;
    }
    pageIds = nextPage;
    bindings.clear();
    bar.hidden = !items.length;
    sync();
    onChange?.();
  }

  function checkbox(items, label) {
    const ids = [...new Set(items.map(rowId).filter(id => available.has(id)))];
    const box = element('input', 'media-task-select bulk-check');
    box.type = 'checkbox';
    box.setAttribute('aria-label', '选择' + label);
    box.addEventListener('change', () => toggle(ids, box.checked));
    bindings.set(box, ids);
    syncBox(box, ids);
    return box;
  }

  async function submit(ids, range) {
    if (busy || locked || !ids.length) return;
    quick.open = false;
    const snapshot = ids.map(id => available.get(id));
    const key = filterKey;
    if (!await confirmDeletion(scope, snapshot.length, range)) return;
    if (key !== filterKey || bar.hidden || locked || snapshot.some(row => !row || !available.has(row.id) || row.revision !== available.get(row.id).revision)) {
      feedback.classList.add('error');
      feedback.textContent = '列表已变更，请重新选择。';
      return;
    }
    busy = true;
    sync();
    feedback.classList.remove('error');
    feedback.textContent = '';
    try {
      const count = await remove(scope, snapshot);
      for (const row of snapshot) selected.delete(row.id);
      await reload();
      feedback.textContent = `已从${labels[scope]}删除 ${count} 条记录。`;
    } catch (error) {
      feedback.classList.add('error');
      feedback.textContent = error.message;
    } finally {
      busy = false;
      sync();
      onChange?.();
    }
  }

  return { update, checkbox, selected, toggle, hide() { bar.hidden = true; quick.open = false; feedback.textContent = ''; } };
}
