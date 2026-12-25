import { icon } from './workspace.mjs';
import { markdown } from './message-markdown.mjs';

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(label, glyph, action, className = '') {
  const control = el('button', 'session-action ' + className);
  control.type = 'button';
  control.title = label;
  control.setAttribute('aria-label', label);
  if (glyph) control.append(icon(glyph));
  else control.textContent = label;
  if (action) control.addEventListener('click', action);
  return control;
}

function switcher(label, options, select) {
  const group = el('div', 'session-switch');
  group.setAttribute('role', 'group');
  group.setAttribute('aria-label', label);
  for (const name of options) {
    const item = button(name, null, () => {
      for (const option of group.children) option.setAttribute('aria-pressed', String(option === item));
      select(name);
    });
    item.setAttribute('aria-pressed', String(name === options[0]));
    group.append(item);
  }
  return group;
}

function stamp(value, short = false) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime())) return '';
  const options = { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' };
  if (!short || date.getFullYear() !== new Date().getFullYear()) options.year = 'numeric';
  return date.toLocaleString('zh-CN', options);
}

function relativeTime(value) {
  if (!value) return '时间未记录';
  const minutes = Math.floor((Date.now() - value) / 60000);
  if (minutes < 0 || minutes >= 7 * 1440) return stamp(value, true);
  if (minutes < 1) return '刚刚';
  if (minutes < 60) return `${minutes} 分钟前`;
  if (minutes < 1440) return `${Math.floor(minutes / 60)} 小时前`;
  return `${Math.floor(minutes / 1440)} 天前`;
}

function period(value) {
  if (!value) return '时间未记录';
  const day = new Date();
  day.setHours(0, 0, 0, 0);
  const sinceMonday = (day.getDay() + 6) % 7;
  const from = days => new Date(day.getFullYear(), day.getMonth(), day.getDate() - days).getTime();
  if (value >= from(0) && value < from(-1)) return '今天';
  if (value >= from(1) && value < from(0)) return '昨天';
  if (value >= from(sinceMonday) && value < from(0)) return '本周';
  if (value >= from(sinceMonday + 7) && value < from(0)) return '上周';
  return new Date(value).toLocaleDateString('zh-CN', { year: 'numeric', month: 'long' });
}

export function orderSessions(groups, mode) {
  if (mode !== 'project') return;
  // Order projects by their latest session, then keep each project's newest sessions first.
  const rank = new Map();
  for (const group of groups) if (!rank.has(group.workspace)) rank.set(group.workspace, rank.size);
  groups.sort((a, b) => rank.get(a.workspace) - rank.get(b.workspace));
}

function shortText(text) {
  return text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/(?:^|\s)#{1,6}\s+|\*\*|`/g, ' ')
    .replace(/\|(?:\s*:?-{2,}:?\s*\|)+/g, ' ')
    .replace(/\s*\|\s*/g, ' ')
    .replace(/\s+/g, ' ').trim();
}

function previewText(group) {
  const last = group.items.at(-1);
  return shortText(last.session_summary?.last || last.preview || '');
}

function resumeCommand(group) {
  if (/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(group.sourceObjectId)) return 'codex resume ' + group.sourceObjectId;
  return '';
}

function projectLabel(group) {
  return group.workspace.split(/[\\/]/).filter(Boolean).at(-1) || group.workspace;
}

function turnCount(group) {
  return group.items.reduce((total, item) => total + (item.session_summary?.count ?? item.source?.conversation_turn_count ?? 0), 0);
}

function formatDuration(ms) {
  const minutes = Math.floor(ms / 60000);
  if (minutes < 1) return Math.max(1, Math.round(ms / 1000)) + ' 秒';
  return (minutes >= 60 ? Math.floor(minutes / 60) + ' 小时 ' : '') + (minutes % 60) + ' 分钟';
}

function metadata(group, records, turns) {
  const start = records[0].source?.source_created_at || turns[0]?.userTime;
  const end = records.at(-1).session?.end || turns.at(-1)?.answerTime;
  const duration = Date.parse(end) - Date.parse(start);
  const tools = turns.flatMap(turn => turn.tools || []);
  const models = [...new Set(turns.map(turn => turn.model).filter(Boolean))];
  const tokens = records.reduce((sum, item) => sum + (item.session?.tokens || 0), 0);
  const info = el('div', 'session-stats');
  const folder = el('span', 'session-folder', group.workspace);
  folder.title = group.workspace;
  folder.prepend(icon('folder'));
  info.append(folder);
  const time = stamp(start, true) || stamp(group.latest, true);
  if (time) info.append(el('span', '', duration > 0 ? `${time} → ${stamp(end, true)}（${formatDuration(duration)}）` : time));
  if (turns.length) info.append(el('span', '', turns.length + ' 次提问'));
  if (turns.some(turn => turn.tools)) info.append(el('span', '', tools.length + ' 次工具调用'));
  if (models.length) info.append(el('span', '', models.join(' / ')));
  if (tokens) info.append(el('span', '', tokens.toLocaleString('en-US') + ' Tokens'));
  if (group.items.some(item => item.source?.archived)) info.append(el('span', 'session-tag', '已归档'));
  if (records.some(item => item.source?.conversation_truncated)) info.append(el('span', 'session-warning', '仅展示入库轮次，完整内容可下载原件'));
  return info;
}

function plainText(records) {
  return records.map(record => record.session?.turns.length
    ? record.session.turns.map(turn => `用户\n${turn.user}\n\nCodex\n${turn.answer}`).join('\n\n')
    : record.extracted_text || '').join('\n\n');
}

function exportSession(group, records) {
  const file = new Blob([`# ${group.title}\n\n`, plainText(records)], { type: 'text/markdown;charset=utf-8' });
  const link = el('a');
  link.download = group.title.slice(0, 80).replace(/[\\/:*?"<>|\x00-\x1f]/g, '_') + '.md';
  link.href = URL.createObjectURL(file);
  link.click();
  setTimeout(() => URL.revokeObjectURL(link.href), 1000);
}

function messageChoice(record, turn, role, onChange) {
  const label = el('label', 'session-message-pick');
  const input = el('input', 'session-message-check');
  input.type = 'checkbox';
  input.setAttribute('aria-label', '选择第 ' + turn.number + ' 轮' + (role === 'user' ? '提问' : '回答') + '送入分析');
  input.addEventListener('change', () => onChange({ data_id: record.data_id, turn_number: turn.number, role }, input.checked));
  label.append(input, role === 'user' ? '提问' : '回答');
  return { label, input };
}

function buildTurn(record, turn, index, copy, onMessageChange) {
  const section = el('article', 'session-turn');
  section.setAttribute('aria-label', '第 ' + turn.number + ' 轮');
  const user = el('div', 'session-user');
  const userInfo = el('div', 'session-speaker');
  const userPick = messageChoice(record, turn, 'user', onMessageChange);
  userInfo.append(userPick.label, button('复制提问', 'copy', () => copy(turn.user)), el('time', '', stamp(turn.userTime, true) || '第 ' + turn.number + ' 轮'));
  user.append(userInfo, el('div', 'session-question', turn.question || turn.user));
  if (turn.files?.length) {
    const files = el('div', 'session-attachments');
    for (const file of turn.files) {
      const name = el('span', '', file);
      name.prepend(icon('paperclip'));
      files.append(name);
    }
    user.append(files);
  }
  if (turn.question && turn.question !== turn.user) {
    const original = el('details', 'session-raw');
    original.append(el('summary', '', '查看原始提问'), el('pre', '', turn.user));
    user.append(original);
  }
  section.append(user);
  const assistant = el('div', 'session-assistant');
  const heading = el('div', 'session-speaker');
  const emblem = el('span', 'session-emblem');
  emblem.append(icon('spark'));
  heading.append(emblem, el('strong', '', 'Codex'));
  if (stamp(turn.answerTime)) heading.append(el('time', '', stamp(turn.answerTime, true)));
  if (turn.model) heading.append(el('span', '', turn.model));
  if (turn.answer) {
    const answerPick = messageChoice(record, turn, 'assistant', onMessageChange);
    heading.append(answerPick.label, button('复制回答', 'copy', () => copy(turn.answer)));
  }
  assistant.append(heading);
  if (turn.tools?.length) {
    const activity = el('details', 'session-activity');
    const duration = Date.parse(turn.answerTime) - Date.parse(turn.userTime);
    const summary = '执行过程 · ' + turn.tools.length + ' 次工具调用' + (duration > 0 ? ' · ' + formatDuration(duration) : '');
    activity.append(el('summary', '', summary));
    const counts = new Map();
    for (const name of turn.tools) counts.set(name, (counts.get(name) || 0) + 1);
    for (const [name, count] of counts) activity.append(el('span', '', name + ' × ' + count));
    assistant.append(activity);
  }
  if (turn.changes?.length) {
    const changes = el('div', 'session-changes');
    changes.append(el('strong', '', '第 ' + turn.number + ' 轮 · 文件改动'));
    for (const change of turn.changes) {
      const line = el('div');
      line.append(el('span', '', change.type), el('code', '', change.path));
      changes.append(line);
    }
    assistant.append(changes);
  }
  const answer = el('div', 'session-answer');
  answer.append(markdown(turn.answer || '这条记录没有保存回答。', true));
  assistant.append(answer);
  section.append(assistant);
  return section;
}

function buildIndex(turn, index, jump) {
  const item = el('button', 'session-outline-item');
  item.type = 'button';
  item.setAttribute('aria-label', `第 ${index + 1} 轮，${(turn.question || turn.user).slice(0, 70)}`);
  item.append(el('small', '', `你 · ${stamp(turn.userTime, true) || '第 ' + (index + 1) + ' 轮'}`));
  item.append(el('span', 'session-outline-question', (turn.question || turn.user).slice(0, 160)));
  const caption = el('small', 'session-outline-meta', turn.tools?.length ? `${turn.tools.length} 次调用` : 'Codex');
  caption.prepend(icon('spark'));
  item.append(caption, el('span', 'session-outline-answer', shortText(turn.answer.slice(0, 240))));
  item.addEventListener('click', jump);
  return item;
}

function createFindBar(pane, returnFocus) {
  const bar = el('div', 'session-find');
  bar.hidden = true;
  const input = el('input');
  input.type = 'search';
  input.placeholder = '在本会话中查找';
  input.setAttribute('aria-label', input.placeholder);
  const status = el('span');
  status.setAttribute('aria-live', 'polite');
  let matches = [];
  let current = -1;
  function step(direction) {
    if (!matches.length) return;
    matches[current]?.classList.remove('current');
    current = (current + direction + matches.length) % matches.length;
    const mark = matches[current];
    mark.classList.add('current');
    status.textContent = `${current + 1} / ${matches.length}`;
    pane.scrollTop += mark.getBoundingClientRect().top - pane.getBoundingClientRect().top - pane.clientHeight / 3;
  }
  function clear() {
    const parents = new Set(matches.map(mark => mark.parentNode));
    for (const mark of matches) mark.replaceWith(mark.textContent);
    for (const parent of parents) parent.normalize();
    matches = [];
    current = -1;
    status.textContent = '';
  }
  function search() {
    clear();
    const query = input.value.trim();
    if (!query || bar.hidden) return;
    const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi');
    const blocks = pane.querySelectorAll('.session-question, .session-answer, .session-attachments, .session-changes, .session-plain');
    for (const block of blocks) {
      if (!block.getClientRects().length) continue;
      const walker = document.createTreeWalker(block, NodeFilter.SHOW_TEXT);
      const nodes = [];
      while (walker.nextNode()) nodes.push(walker.currentNode);
      for (const node of nodes) {
        const text = node.data;
        const parts = document.createDocumentFragment();
        let offset = 0;
        for (const found of text.matchAll(pattern)) {
          const mark = el('mark', '', found[0]);
          parts.append(text.slice(offset, found.index), mark);
          matches.push(mark);
          offset = found.index + found[0].length;
        }
        if (offset) { parts.append(text.slice(offset)); node.replaceWith(parts); }
      }
    }
    if (matches.length) step(1);
    else status.textContent = '无匹配';
  }
  function close() {
    bar.hidden = true;
    clear();
    returnFocus.focus({ preventScroll: true });
  }
  function show() { bar.hidden = false; input.focus(); input.select(); search(); }
  input.addEventListener('input', event => { if (!event.isComposing) search(); });
  input.addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.isComposing) step(event.shiftKey ? -1 : 1);
  });
  bar.append(icon('search'), input, status,
    button('上一处', 'arrow', () => step(-1), 'session-up'),
    button('下一处', 'arrow', () => step(1), 'session-down'),
    button('关闭查找', null, close));
  return { bar, search, show, close };
}

export function createSessionBrowser({ panel, list, selection, park }) {
  const reader = panel.querySelector('#sessionReader');
  const notice = el('div', 'session-notice');
  notice.setAttribute('role', 'status');
  panel.append(notice);
  const menu = el('div', 'session-menu');
  menu.popover = 'auto';
  panel.append(menu);
  let noticeTimer, request, returnTo, returnScroll, find;
  let directoryChoice;

  async function copy(text, label = '已复制') {
    try {
      await navigator.clipboard.writeText(text);
      notice.textContent = label;
    } catch {
      notice.textContent = '复制失败，请检查浏览器的剪贴板权限。';
    }
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, 2000);
  }

  function actions(group, records, anchor) {
    const id = group.sourceObjectId;
    menu.replaceChildren();
    const add = (label, glyph, run) => {
      const item = button(label, glyph, () => {
        menu.hidePopover();
        run(item);
      });
      item.append(label);
      menu.append(item);
    };
    if (id) add('复制会话 ID', 'copy', () => copy(id, '已复制会话 ID'));
    if (records) add('复制完整对话', 'messages', () => copy(plainText(records), '已复制完整对话'));
    else add('复制会话标题', 'messages', () => copy(group.title));
    if (group.items[0].source?.workspace_id) add('复制项目目录', 'folder', () => copy(group.workspace));
    for (const [index, item] of group.items.entries()) {
      const suffix = group.items.length > 1 ? ` · 记录 ${index + 1}` : '';
      if (item.file_ref) {
        const link = el('a', 'session-action', '下载原件' + suffix);
        link.href = '/api/items/' + encodeURIComponent(item.data_id) + '/original';
        link.prepend(icon('paperclip'));
        link.addEventListener('click', () => menu.hidePopover());
        menu.append(link);
      }
      if (item.source?.source_uri) add('复制来源路径' + suffix, 'copy', () => copy(item.source.source_uri));
      add('取消入库' + suffix, 'transit', control => park(item, control));
    }
    menu.showPopover();
    const box = anchor.getBoundingClientRect();
    menu.style.left = Math.max(8, box.right - menu.offsetWidth) + 'px';
    menu.style.top = (box.bottom + menu.offsetHeight + 8 > innerHeight
      ? Math.max(8, box.top - menu.offsetHeight - 4) : box.bottom + 4) + 'px';
    menu.querySelector('button')?.focus({ preventScroll: true });
  }

  let visibleSessionDataIds = new Set();
  let listActionButton;
  let listActionSummary;

  function syncListAnalysisAction() {
    if (!listActionButton || !listActionSummary) return;
    const selectedCount = [...selection.selected].filter((dataId) => visibleSessionDataIds.has(dataId)).length;
    listActionSummary.textContent = selectedCount ? '已选 ' + selectedCount + ' 个会话记录' : '可选择单个会话或项目内全部会话';
    listActionButton.disabled = selectedCount === 0;
    listActionButton.textContent = selectedCount ? '送入分析队列 · ' + selectedCount : '送入分析队列';
  }

  list.addEventListener('change', (event) => {
    if (event.target.matches('.bulk-check')) syncListAnalysisAction();
  });

  async function queueWholeSession(records, title) {
    const dataIds = [...new Set(records.map((record) => record.data_id).filter(Boolean))];
    if (!dataIds.length) return false;
    let submitted = false;
    try {
      const response = await fetch('/api/analysis-agent/run', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ data_ids: dataIds, manual_selection: true }),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '会话未能送入分析队列。');
      selection.toggle(dataIds, false);
      notice.textContent = '已将“' + title + '”送入知识、工具与认知线索分析队列';
      document.dispatchEvent(new Event('workflow-changed'));
      submitted = true;
    } catch (error) {
      notice.textContent = error.message;
    }
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { notice.textContent = ''; }, 4500);
    return submitted;
  }

  function showList(groups, all, order) {
    list.replaceChildren();
    visibleSessionDataIds = new Set(all.flatMap((group) => group.items.map((item) => item.data_id)));
    const actionBar = el('div', 'session-analysis-toolbar');
    const actionIntro = el('div', 'session-analysis-copy');
    actionIntro.append(el('strong', '', '自主送入分析'), el('span', '', '明确认可或提炼 Skill / 工作流的会话自动分析；其他会话与产物留库，可手动勾选'));
    listActionSummary = el('span', 'session-analysis-count');
    listActionButton = button('送入分析队列', 'spark', async () => {
      const ids = [...selection.selected].filter((dataId) => visibleSessionDataIds.has(dataId));
      if (!ids.length) return;
      listActionButton.disabled = true;
      try {
        const response = await fetch('/api/analysis-agent/run', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ data_ids: ids, manual_selection: true }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '会话未能送入分析队列。');
        selection.toggle(ids, false);
        notice.textContent = '已送入 ' + ids.length + ' 个会话记录，分析会在后台继续';
        document.dispatchEvent(new Event('workflow-changed'));
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { notice.textContent = ''; }, 4500);
        syncListAnalysisAction();
      }
    }, 'session-analysis-submit');
    actionBar.append(actionIntro, listActionSummary, listActionButton);
    list.append(actionBar);
    syncListAnalysisAction();

    let previous = '';
    for (const group of groups) {
      const key = order === 'project' ? group.workspace : period(group.latest);
      if (previous !== key) {
        const header = el('h3', 'session-group', key);
        if (order === 'project') {
          const projectItems = all.filter((candidate) => candidate.workspace === group.workspace).flatMap((candidate) => candidate.items);
          header.append(selection.checkbox(projectItems, projectLabel(group) + ' 项目下全部会话'));
          header.prepend(icon('folder'));
        }
        list.append(header);
        previous = key;
      }
      const row = el('div', 'session-row');
      const pick = selection.checkbox(group.items, group.title);
      const entry = el('div', 'session-entry');
      const openEntry = el('button', 'session-entry-open');
      openEntry.type = 'button';
      openEntry.title = group.title;
      openEntry.setAttribute('aria-label', '打开会话 ' + group.title);
      const title = el('span', 'session-entry-title');
      title.append(el('strong', '', group.title));
      if (group.items.length > 1) title.append(el('span', '', '（' + group.items.length + ' 段）'));
      if (group.items.some(item => item.source?.archived)) title.append(el('span', 'session-tag', '已归档'));
      if (group.items.some(item => item.source?.analysis_eligibility === 'manual_only')) title.append(el('span', 'session-analysis-tag', '手动选择分析'));
      const second = el('span', 'session-entry-preview');
      const folder = el('span', 'session-folder', projectLabel(group));
      folder.title = group.workspace;
      folder.prepend(icon('folder'));
      second.append(folder);
      const latest = previewText(group);
      const label = group.items.at(-1).session_summary?.count ? '最后' : '摘要';
      if (latest) second.append(el('span', 'session-excerpt', '· ' + label + '：' + latest));
      openEntry.append(title, second);
      openEntry.addEventListener('click', () => open(group, all));
      const locator = el('a', 'session-locator', '定位信息库');
      locator.href = '/?tab=library&data_id=' + encodeURIComponent(group.items[0]?.data_id || '');
      locator.title = '打开信息库并定位到这条会话原始记录';
      locator.setAttribute('aria-label', '打开信息库并定位到这条会话原始记录');
      entry.append(openEntry, locator);
      const side = el('div', 'session-row-end');
      const date = el('time', '', relativeTime(group.latest));
      date.title = stamp(group.latest);
      const count = turnCount(group);
      const stats = el('div', 'session-row-stats');
      stats.append(date);
      if (count) stats.append(el('small', '', count + ' 轮'));
      const controls = el('div', 'session-row-actions');
      const command = resumeCommand(group);
      controls.append(command
        ? button('复制恢复命令', 'copy', () => copy(command, '已复制恢复命令'))
        : button('复制标题', 'copy', () => copy(group.title)));
      const more = button('更多操作', 'dots', () => actions(group, null, more));
      more.setAttribute('aria-haspopup', 'true');
      controls.append(more);
      side.append(stats, controls);
      row.append(pick, entry, side);
      list.append(row);
    }
    list.scrollTop = 0;
  }

  function preview(group, all) {
    const box = el('section', 'information-detail session-preview');
    const header = el('header', 'information-detail-head');
    const label = `Codex 会话${turnCount(group) ? ' · ' + turnCount(group) + ' 轮' : ''}`;
    const meta = el('p', 'information-detail-meta', [group.workspace, stamp(group.latest)].filter(Boolean).join(' · '));
    header.append(el('span', 'information-detail-eyebrow', label), el('h3', '', group.title), meta);
    const openButton = button('查看完整会话', null, () => open(group, all), 'session-primary');
    openButton.append(icon('arrow'));
    const more = button('更多操作', 'dots', () => actions(group, null, more));
    const actionsRow = el('div', 'session-actions');
    actionsRow.append(openButton, more);
    box.append(header, actionsRow);
    if (previewText(group)) box.append(el('h4', '', '会话摘要'), el('p', '', previewText(group)));
    return box;
  }

  function reset() {
    request?.abort();
    request = null;
    find = null;
    if (menu.matches(':popover-open')) menu.hidePopover();
    reader.hidden = true;
    reader.replaceChildren();
    panel.removeAttribute('data-session-open');
  }

  function back() {
    reset();
    window.scrollTo({ top: returnScroll, behavior: 'instant' });
    returnTo?.focus({ preventScroll: true });
  }

  document.addEventListener('keydown', event => {
    if (panel.hidden || reader.hidden || document.querySelector('dialog[open]') || menu.matches(':popover-open')) return;
    if (event.key === 'Escape') {
      if (find && !find.bar.hidden) find.close();
      else back();
    }
    if (find && (event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'f') {
      event.preventDefault();
      find.show();
    }
  });

  async function open(group, all) {
    if (reader.hidden) {
      returnTo = document.activeElement;
      returnScroll = window.scrollY;
    }
    request?.abort();
    const controller = new AbortController();
    request = controller;
    find = null;
    panel.setAttribute('data-session-open', '');
    reader.hidden = false;
    const heading = el('header', 'session-heading');
    const title = el('h2', '', group.title);
    title.title = group.title;
    const nav = el('div', 'session-actions');
    const index = all.indexOf(group);
    const previous = button('上一个会话', 'arrow', () => open(all[index - 1], all), 'session-back');
    const next = button('下一个会话', 'arrow', () => open(all[index + 1], all));
    previous.disabled = index <= 0;
    next.disabled = index < 0 || index + 1 >= all.length;
    nav.append(previous, next);
    nav.append(button('整场送入分析', 'spark', () => queueWholeSession(group.items, group.title), 'session-primary'));
    const command = resumeCommand(group);
    if (command) {
      const resume = button('复制恢复命令', 'copy', () => copy(command, '已复制恢复命令'), 'session-primary');
      resume.append(el('span', '', '复制恢复命令'));
      nav.append(resume);
    }
    let records;
    const more = button('更多操作', 'dots', () => actions(group, records, more));
    nav.append(more);
    const close = button('返回会话列表', 'arrow', back, 'session-back');
    heading.append(close, title, nav);
    const loading = el('div', 'session-loading', '正在读取会话…');
    loading.setAttribute('role', 'status');
    reader.replaceChildren(heading, loading);
    close.focus({ preventScroll: true });
    window.scrollTo({ top: 0, behavior: 'instant' });
    const params = new URLSearchParams({ session_view: '1' });
    if (group.sourceObjectId && group.sourceObjectId.length <= 256) params.set('source_object_id', group.sourceObjectId);
    else params.set('data_id', group.items[0].data_id);
    try {
      const response = await fetch('/api/items/detail?' + params, { signal: controller.signal });
      const result = await response.json();
      if (controller.signal.aborted) return;
      if (!response.ok || !result.items?.length) throw new Error(result.error || '会话读取失败。');
      records = result.items;
      renderReader(group, records, loading);
    } catch (error) {
      if (controller.signal.aborted) return;
      loading.replaceChildren(el('span', '', error.message), button('重试', null, () => open(group, all)));
    }
  }

  function renderReader(group, records, loading) {
    const turns = records.flatMap(record => record.session?.turns || []);
    const tools = el('div', 'session-actions');
    const subhead = el('div', 'session-subhead');
    subhead.append(metadata(group, records, turns), tools);
    const selectionBar = el('div', 'session-message-toolbar');
    const selectionInfo = el('div', 'session-message-summary', '勾选一轮中的提问或回答，再单独送入分析');
    const messageInputs = [];
    const selectedMessages = new Map();
    const selectAllMessages = button('选择整场', null, () => {
      for (const choice of messageInputs) {
        choice.input.checked = true;
        selectedMessages.set(choice.key, choice.message);
      }
      syncMessageSelection();
    }, 'session-message-select-all');
    const clearMessages = button('清空', null, () => {
      for (const choice of messageInputs) choice.input.checked = false;
      selectedMessages.clear();
      syncMessageSelection();
    });
    const sendMessages = button('送入分析队列', 'spark', submitSelectedMessages, 'session-primary');
    selectionBar.append(selectionInfo, selectAllMessages, clearMessages, sendMessages);
    const layout = el('div', 'session-layout');
    const main = el('div', 'session-main');
    const pane = el('div', 'session-stream');
    pane.tabIndex = 0;
    pane.setAttribute('aria-label', '会话正文');
    const article = el('div', 'session-transcript');
    const outline = el('aside', 'session-outline');
    outline.setAttribute('aria-label', '对话目录');
    const directory = el('div', 'session-outline-scroll');
    const toggle = button('切换对话目录', 'split', () => setIndex(outline.hidden));
    const outlineHead = el('div', 'session-outline-head');
    outlineHead.append(el('strong', '', '对话目录'), el('span', '', String(turns.length)), button('收起目录', 'arrow', () => setIndex(false)));
    outline.append(outlineHead, directory);
    function setIndex(show, remember = true) {
      if (remember) directoryChoice = show;
      outline.hidden = !show || !turns.length;
      toggle.setAttribute('aria-pressed', String(!outline.hidden));
      toggle.setAttribute('aria-expanded', String(!outline.hidden));
    }
    setIndex(directoryChoice ?? reader.clientWidth > 760, false);
    const latest = button('最新', 'arrow', () => { pane.scrollTop = pane.scrollHeight; }, 'session-latest session-down');
    latest.append('最新');
    const empty = el('div', 'session-no-changes', '这段会话没有记录到已完成的文件改动。');
    empty.hidden = true;
    pane.append(article, empty);
    main.append(pane, latest);
    layout.append(main, outline);
    const entries = [];
    function messageKey(message) {
      return message.data_id + ':' + message.turn_number + ':' + message.role;
    }
    function syncMessageSelection() {
      const selectedCount = selectedMessages.size;
      const availableCount = messageInputs.length;
      selectionInfo.textContent = selectedCount
        ? '已选 ' + selectedCount + ' 条消息 · 共 ' + availableCount + ' 条可选消息'
        : '勾选一轮中的提问或回答，再单独送入分析';
      sendMessages.disabled = selectedCount === 0;
      clearMessages.disabled = selectedCount === 0;
      selectAllMessages.disabled = selectedCount === availableCount;
      sendMessages.textContent = selectedCount ? '送入分析队列 · ' + selectedCount : '送入分析队列';
    }
    function setMessageSelected(message, checked) {
      const key = messageKey(message);
      if (checked) selectedMessages.set(key, message);
      else selectedMessages.delete(key);
      syncMessageSelection();
    }
    async function submitSelectedMessages() {
      if (!selectedMessages.size) return;
      const picked = [...selectedMessages.values()];
      if (picked.length === messageInputs.length) {
        const submitted = await queueWholeSession(records, group.title);
        if (submitted) {
          for (const choice of messageInputs) choice.input.checked = false;
          selectedMessages.clear();
          syncMessageSelection();
        }
        return;
      }
      const byRecord = new Map();
      for (const message of picked) {
        const currentSelection = byRecord.get(message.data_id) || { data_id: message.data_id, messages: [] };
        let turn = currentSelection.messages.find((entry) => entry.turn_number === message.turn_number);
        if (!turn) {
          turn = { turn_number: message.turn_number, roles: [] };
          currentSelection.messages.push(turn);
        }
        turn.roles.push(message.role);
        byRecord.set(message.data_id, currentSelection);
      }
      sendMessages.disabled = true;
      try {
        const response = await fetch('/api/analysis-agent/conversation-selection', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ selections: [...byRecord.values()] }),
        });
        const result = await response.json();
        if (!response.ok) throw new Error(result.error || '所选问答未能送入分析。');
        notice.textContent = '已送入 ' + picked.length + ' 条所选消息，分析会在后台继续';
        document.dispatchEvent(new Event('workflow-changed'));
        for (const choice of messageInputs) choice.input.checked = false;
        selectedMessages.clear();
      } catch (error) {
        notice.textContent = error.message;
      } finally {
        clearTimeout(noticeTimer);
        noticeTimer = setTimeout(() => { notice.textContent = ''; }, 4500);
        syncMessageSelection();
      }
    }
    let current = -1;
    function highlight(index) {
      if (current === index) return;
      entries[current]?.item.removeAttribute('aria-current');
      current = index;
      if (index < 0) return;
      const item = entries[index].item;
      item.setAttribute('aria-current', 'true');
      if (outline.hidden) return;
      const bounds = directory.getBoundingClientRect();
      const rect = item.getBoundingClientRect();
      if (rect.top < bounds.top || rect.bottom > bounds.bottom) directory.scrollTop += rect.top - bounds.top - 8;
    }
    function syncScroll() {
      const distance = pane.scrollHeight - pane.clientHeight;
      const atEnd = distance > 3 && distance - pane.scrollTop <= 3;
      latest.hidden = distance <= 3 || atEnd;
      const start = pane.getBoundingClientRect().top + 26;
      const index = entries.findLastIndex(entry => !entry.block.hidden && (atEnd || entry.block.getBoundingClientRect().top <= start));
      highlight(index < 0 ? entries.findIndex(entry => !entry.block.hidden) : index);
    }
    function jump(index) {
      const block = entries[index].block;
      pane.scrollTop += block.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
      highlight(index);
      if (reader.clientWidth <= 760) setIndex(false);
    }
    for (const record of records) {
      if (!record.session?.turns.length) {
        article.append(el('pre', 'session-plain', record.extracted_text || '尚未提取到可显示的文字，可从更多操作下载原件。'));
        continue;
      }
      for (const turn of record.session.turns) {
        const index = entries.length;
        const block = buildTurn(record, turn, index, copy, setMessageSelected);
        const item = buildIndex(turn, index, () => jump(index));
        entries.push({ block, item, turn, record });
        for (const role of turn.answer ? ['user', 'assistant'] : ['user']) {
          const message = { data_id: record.data_id, turn_number: turn.number, role };
          const input = block.querySelector('.session-message-check[aria-label="选择第 ' + turn.number + ' 轮' + (role === 'user' ? '提问' : '回答') + '送入分析"]');
          if (input) messageInputs.push({ input, message, key: messageKey(message) });
        }
        article.append(block);
        directory.append(item);
      }
    }
    syncMessageSelection();
    const search = button('会话内查找', 'search', () => find.bar.hidden ? find.show() : find.close());
    find = createFindBar(pane, search);
    if (turns.length) {
      const filters = switcher('显示内容', ['全部', '对话', '改动'], mode => {
        const changes = mode === '改动';
        layout.dataset.filter = mode;
        for (const { block, item, turn } of entries) {
          block.hidden = item.hidden = changes && !turn.changes?.length;
        }
        const visible = entries.filter(entry => !entry.block.hidden).length;
        outlineHead.querySelector('span').textContent = String(visible);
        empty.hidden = visible > 0;
        pane.scrollTop = 0;
        find.search();
        syncScroll();
      });
      tools.append(toggle, filters);
    }
    tools.append(button('导出对话 Markdown', 'upload', () => exportSession(group, records), 'session-download'), search);
    loading.replaceWith(subhead, selectionBar, find.bar, layout);
    pane.addEventListener('scroll', syncScroll, { passive: true });
    const resize = new ResizeObserver(syncScroll);
    resize.observe(pane);
    resize.observe(article);
    request.signal.addEventListener('abort', () => resize.disconnect(), { once: true });
    syncScroll();
  }
  return { showList, preview, open, reset };
}
