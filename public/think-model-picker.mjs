const byId = id => document.getElementById(id);

export function createModelPicker(api) {
  const trigger = byId('thinkModel');
  const menu = byId('thinkModelMenu');
  const list = byId('thinkModelList');
  const filter = byId('thinkModelFilter');
  const refresh = byId('thinkModelRefresh');
  const notice = byId('thinkModelNotice');
  const root = trigger.parentElement;
  let options;
  let model;
  let request = 0;

  function close() {
    request++;
    menu.hidden = true;
    menu.inert = true;
    trigger.setAttribute('aria-expanded', 'false');
  }
  function update(data) {
    options = data;
    const key = 'ai-brain.chat-model.' + data.modelScope;
    model = sessionStorage.getItem(key) || data.activeModel;
    if (!data.models.includes(model) && !data.notice && !menu.hidden) {
      sessionStorage.removeItem(key);
      model = data.activeModel;
      notice.textContent = '上次选择的模型已下线，已切回默认模型。';
    }
    trigger.firstElementChild.textContent = model || '选择模型';
    trigger.title = model ? '切换对话模型 · ' + model : '选择对话模型';
    byId('thinkProvider').textContent = data.providerName;
    if (!menu.hidden) renderList();
  }
  function renderList() {
    const focused = list.contains(document.activeElement) ? document.activeElement.value : null;
    const models = options?.models || [];
    filter.parentElement.hidden = models.length <= 8;
    if (filter.parentElement.hidden) filter.value = '';
    const query = filter.value.trim().toLowerCase();
    const rows = document.createDocumentFragment();
    for (const id of models) {
      if (!id.toLowerCase().includes(query)) continue;
      const item = document.createElement('button');
      item.type = 'button';
      item.value = id;
      item.title = id;
      item.setAttribute('aria-pressed', String(model === id));
      const label = document.createElement('span');
      label.textContent = id;
      item.append(label);
      if (id === options.activeModel) {
        const mark = document.createElement('small');
        mark.textContent = '默认';
        item.append(mark);
      }
      rows.append(item);
    }
    if (!rows.childElementCount && query) {
      const empty = document.createElement('p');
      empty.textContent = '没有匹配的模型';
      rows.append(empty);
    }
    list.replaceChildren(rows);
    const current = list.querySelector('[aria-pressed="true"]');
    if (focused) ([...list.children].find(item => item.value === focused) || current || trigger).focus();
    else if (current) list.scrollTop = current.offsetTop - (list.clientHeight - current.offsetHeight) / 2;
    else list.scrollTop = 0;
  }
  async function load() {
    const version = ++request;
    refresh.disabled = true;
    notice.textContent = '正在获取模型…';
    try {
      const data = await api('models');
      if (version !== request) return;
      notice.textContent = data.notice || '';
      update(data);
    } catch {
      if (version === request) notice.textContent = '模型列表刷新失败，请稍后重试。';
    } finally {
      if (version === request) refresh.disabled = false;
    }
  }
  function open() {
    menu.hidden = false;
    menu.inert = false;
    trigger.setAttribute('aria-expanded', 'true');
    filter.value = '';
    renderList();
    void load();
  }
  trigger.onclick = () => menu.hidden ? open() : close();
  refresh.onclick = load;
  filter.oninput = renderList;
  list.onclick = event => {
    const item = event.target.closest('button');
    if (!item || !options) return;
    sessionStorage.setItem('ai-brain.chat-model.' + options.modelScope, item.value);
    close();
    update(options);
    byId('thinkPrompt').focus();
  };
  byId('thinkModelSettings').onclick = () => {
    close();
    document.querySelector('.provider-scopes [data-scope="chat"]').click();
  };
  root.addEventListener('keydown', event => {
    if (event.isComposing) return;
    if (event.key === 'Escape' && !menu.hidden) {
      event.stopPropagation();
      close();
      trigger.focus();
      return;
    }
    if (event.key === 'Enter' && event.target === filter) {
      list.querySelector('button')?.click();
      return;
    }
    if (!['ArrowDown','ArrowUp'].includes(event.key)) return;
    event.preventDefault();
    if (menu.hidden) open();
    const rows = [...list.querySelectorAll('button')];
    if (!rows.length) return;
    const index = rows.indexOf(event.target);
    const step = event.key === 'ArrowDown' ? 1 : -1;
    const next = index < 0 ? (step === 1 ? 0 : rows.length - 1) : (index + step + rows.length) % rows.length;
    rows[next].focus();
  });
  function dismiss(event) {
    if (!menu.hidden && !root.contains(event.target)) close();
  }
  document.addEventListener('pointerdown', dismiss);
  document.addEventListener('focusin', dismiss);
  return {close, update, choice: () => model && options ? {model, modelScope:options.modelScope} : undefined};
}
