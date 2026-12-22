import { createSelection, deleteRecords } from './bulk-delete.mjs';
const get = id => document.getElementById(id);
function element(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

export function createRecapPanel() {
  const panel = get('panel-think'), side = get('recapSide'), toggle = get('recapToggle');
  const content = get('recapContent'), actions = get('recapActions'), status = get('recapStatus');
  const picker = get('recapSession'), tabs = [...side.querySelectorAll('[data-recap-tab]')];
  let chatId, enabled = false, closed = matchMedia('(max-width:750px)').matches;
  let tab = 'sources', sessions = [], sessionId;
  let request = 0, polling;
  const pending = new Set();
  const pager = get('recapPager');
  let currentKey, page = 1, updateActions;
  const selections = {};
  for (const kind of ['sources','results']) {
    selections[kind] = createSelection(content, 'recap_' + kind, {
      remove: (scope, rows) => deleteRecords(scope, rows, sessionId),
      reload: () => refresh(),
      onChange: () => { if (kind === tab) updateActions?.(); },
    });
  }

  async function api(path, body) {
    const response = await fetch('/api/recap/' + path, body && {
      method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
    });
    const data = await response.json();
    if (!response.ok) throw Error(data.error || '复盘操作未完成。');
    return data;
  }
  function layout() {
    panel.classList.toggle('is-recap', enabled);
    panel.classList.toggle('recap-closed', closed);
    side.hidden = toggle.hidden = !enabled;
    side.inert = closed;
    toggle.setAttribute('aria-expanded', String(!closed));
    toggle.querySelector('span').textContent = closed ? '展开列表' : '收起列表';
  }
  toggle.onclick = () => { closed = !closed; layout(); };

  async function refresh(preferLatest = false) {
    if (!enabled || !chatId) return;
    const token = ++request;
    clearTimeout(polling);
    try {
      const data = await api('list?' + new URLSearchParams({chat_id:chatId}));
      if (token !== request) return;
      sessions = data.items;
      if (preferLatest || !sessions.some(session => session.recap_id === sessionId)) {
        const latest = sessions[0];
        sessionId = latest?.recap_id;
        tab = latest?.status === 'result' ? 'results' : 'sources';
      }
      render();
      if (sessions.some(session => session.status === 'running')) polling = setTimeout(refresh, 3000);
    } catch (error) {
      if (token === request) status.textContent = error.message;
    }
  }

  function setChat(chat) {
    const isRecap = chat.chat_type === 'recap';
    if (chatId === chat.id && enabled === isRecap) return;
    request++;
    clearTimeout(polling);
    chatId = chat.id;
    enabled = isRecap;
    sessionId = undefined;
    sessions = [];
    status.textContent = '';
    tab = 'sources';
    layout();
    render();
    void refresh(true);
  }

  function button(label, use, disabled = false, primary = false) {
    const button = element('button',label,primary ? 'button primary' : 'button');
    button.type = 'button';
    button.disabled = disabled;
    button.onclick = use;
    return button;
  }
  function row(title, item, detail) {
    const article = element('article',null,'recap-row');
    const label = element('label');
    const check = selections[tab].checkbox([item],title);
    const name = element('span',title);
    label.append(check,name);
    article.append(label);
    if (detail) article.append(element('small',detail));
    return article;
  }
  async function act(session, path, body) {
    const id = session.recap_id;
    const originalChat = chatId;
    pending.add(id);
    status.textContent = path === 'run' ? '认知 Agent 正在比较所选资料…' : '正在提交认知审核…';
    render();
    try {
      const data = await api(path,{recap_id:id,...body});
      if (chatId !== originalChat) return;
      const updated = data.recap || data;
      sessions = sessions.map(item => item.recap_id === id ? updated : item);
      if (sessionId === id && path === 'run') tab = 'results';
      status.textContent = path === 'run' ? '复盘已完成。' : '已送审 ' + data.queued + ' 条。';
    } catch (error) {
      if (chatId === originalChat) {
        status.textContent = error.message;
        void refresh();
      }
    } finally {
      pending.delete(id);
      if (chatId === originalChat) render();
    }
  }
  function render() {
    tabs.forEach(button => button.setAttribute('aria-pressed',String(button.dataset.recapTab === tab)));
    content.replaceChildren();
    actions.replaceChildren();
    updateActions = null;
    pager.hidden = true;
    for (const group of Object.values(selections)) group.hide();
    get('recapSessionLabel').hidden = !sessions.length;
    picker.replaceChildren(...sessions.map(item => new Option(item.theme,item.recap_id)));
    picker.value = sessionId || '';
    const session = sessions.find(item => item.recap_id === sessionId);
    if (!session) {
      content.append(element('p','在对话中说明想复盘的主题。找到的资料会出现在这里。','recap-empty'));
      return;
    }
    const busy = pending.has(sessionId) || session.status === 'running';
    if (busy && !status.textContent) status.textContent = '认知 Agent 正在比较所选资料…';
    const key = sessionId + ':' + tab;
    if (key !== currentKey) { currentKey = key; page = 1; }
    const selection = selections[tab].selected;
    const rows = tab === 'sources' ? session.items : (session.result.candidates || [])
      .map((candidate, index) => ({ candidate, data_id:String(index) })).filter(row => row.candidate);
    const items = rows.map(row => ({...row, row_revision:session.row_revision}));
    const pages = Math.max(1, Math.ceil(rows.length / 10));
    page = Math.min(page, pages);
    const visible = items.slice((page - 1) * 10, page * 10);
    selections[tab].update(items, visible, {key, disabled:busy});
    if (pages > 1) {
      pager.hidden = false;
      const move = delta => { page += delta; render(); content.scrollTop = 0; };
      pager.replaceChildren(button('上一页', () => move(-1), page === 1),
        element('span',page + ' / ' + pages),button('下一页', () => move(1), page === pages));
    }
    updateActions = renderActions;
    function renderActions() {
      const count = selection.size;
      if (tab === 'sources') {
        actions.replaceChildren(
          button('选择前 ' + Math.min(12,session.items.length) + ' 条', () => {
            selection.clear();
            selections.sources.toggle(session.items.slice(0,12).map(item => item.data_id), true);
          },busy || !session.items.length || session.status === 'result'),
          button('复盘选中资料（' + count + '）', () => act(session,'run',{source_ids:[...selection]}),
            busy || count < 2 || count > 12 || session.status === 'result',true),
        );
      } else {
        const ids = [...selection].map(Number).filter(index => !session.result.queued?.[index]);
        actions.replaceChildren(
          button('送入认知审核（' + ids.length + '）', () => act(session,'queue',{candidate_indexes:ids}),busy || !ids.length,true),
        );
        if (Object.keys(session.result.queued || {}).length) {
          const review = button('打开认知审核',null);
          review.dataset.go = 'cognition-review';
          review.dataset.section = 'cognitionReviewTab';
          actions.append(review);
        }
      }
    }
    if (tab === 'sources') {
      if (session.status === 'failed') content.append(element('p','上次复盘未完成，可以重试。','recap-empty'));
      if (!session.items.length) content.append(element('p','没有找到关联资料。可以在对话中补充项目、时间或关键词。','recap-empty'));
      else content.append(element('p',session.items.length + ' 份候选资料 · 每次勾选 2 至 12 份','recap-list-intro'));
      for (const item of visible) {
        const entry = row(item.title, item, item.association_reason);
        entry.append(element('p',item.preview));
        content.append(entry);
      }
    } else {
      const result = session.result;
      if (session.status !== 'result') content.append(element('p',busy ? '正在生成复盘结果…' : '勾选资料并开始复盘后，结果会出现在这里。','recap-empty'));
      if (result.reason) content.append(element('p',result.reason,'recap-list-intro'));
      if (result.missing_items?.length) content.append(element('p','待补证 · ' + result.missing_items.join('、'),'recap-list-intro'));
      if (session.status === 'result' && !rows.length) content.append(element('p','没有足够证据生成认知候选。','recap-empty'));
      for (const item of visible) {
        const { candidate, data_id } = item;
        const queued = Boolean(result.queued?.[data_id]);
        const entry = row(candidate.name, item, queued ? '已送认知审核' : candidate.context.scope);
        entry.append(element('p',candidate.claim));
        const evidence = element('details');
        evidence.append(element('summary','查看原文证据'));
        for (const item of result.evidence.filter(e => [...candidate.evidence_refs,...candidate.counterevidence_refs].includes(e.evidence_id))) {
          const role = {supports:'支持',limits:'限制',opposes:'反对'}[item.evidence_role];
          evidence.append(element('small',role + ' · ' + item.source_title),element('blockquote',item.excerpt));
        }
        entry.append(evidence);
        content.append(entry);
      }
    }
    renderActions();
  }
  for (const button of tabs) button.onclick = () => { tab = button.dataset.recapTab; render(); };
  picker.onchange = () => { sessionId = picker.value; status.textContent = ''; render(); };
  return {setChat, refresh};
}
