import { icon } from './workspace.mjs';

export function createChatLibrary({ api, current, start, open, drawHeading, copyChat, isBusy, showDialog }) {
  const get = id => document.getElementById(id);
  const shelf = get('thinkShelf'), menu = get('thinkChatMenu');
  const dialog = get('thinkDialog'), body = get('thinkDialogBody');
  let projects = [], chats = [], version = 0;

  function action(label, iconName, handler, className = '') {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = className;
    button.title = label;
    if (iconName) button.append(icon(iconName));
    const text = document.createElement('span');
    text.textContent = label;
    button.append(text);
    button.onclick = () => Promise.resolve().then(handler).catch(error => { get('thinkStatus').textContent = error.message; });
    return button;
  }
  function fold(control, list, initial) {
    const key = 'ai-brain.fold.' + list.id;
    control.setAttribute('aria-controls', list.id);
    function apply(expanded) {
      control.setAttribute('aria-expanded', String(expanded));
      list.hidden = !expanded;
    }
    const saved = localStorage.getItem(key);
    apply(saved === null ? initial : saved === 'open');
    let motion;
    control.onclick = () => {
      const expanded = control.getAttribute('aria-expanded') !== 'true';
      const from = list.getBoundingClientRect().height;
      const opacity = list.hidden ? 0 : getComputedStyle(list).opacity;
      motion?.cancel();
      control.setAttribute('aria-expanded', String(expanded));
      localStorage.setItem(key, expanded ? 'open' : 'closed');
      if (!expanded && list.contains(document.activeElement)) control.focus();
      list.inert = !expanded;
      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        list.hidden = !expanded;
        list.classList.remove('shelf-moving');
        return;
      }
      list.hidden = false;
      const to = expanded ? list.getBoundingClientRect().height : 0;
      list.classList.add('shelf-moving');
      motion = list.animate([
        {height:from + 'px', opacity},
        {height:to + 'px', opacity:expanded ? 1 : 0}
      ], {duration:expanded ? 250 : 180, easing:'cubic-bezier(.22,.8,.28,1)'});
      motion.onfinish = () => {
        list.hidden = !expanded;
        list.classList.remove('shelf-moving');
      };
    };
  }
  for (const toggle of shelf.querySelectorAll('.shelf-heading .shelf-fold')) fold(toggle, get(toggle.getAttribute('aria-controls')), true);
  function reveal(projectId) {
    const list = current().chat_type === 'recap' ? get('thinkRecaps') : projectId ? get('thinkProjects') : get('thinkRecent');
    const groups = [list, projectId && get('project-' + projectId)].filter(Boolean);
    for (const group of groups) {
      const toggle=shelf.querySelector('[aria-controls="' + group.id + '"]');
      if (toggle?.getAttribute('aria-expanded') === 'false') toggle.click();
    }
  }
  function closeMobileNav() {
    if (get('workspaceMenu').getAttribute('aria-expanded') === 'true') get('workspaceMenu').click();
  }
  function markCurrent() {
    for (const row of shelf.querySelectorAll('[data-chat], #thinkNew, #thinkNewRecap, [data-new-project]')) {
      const active=current().id ? row.dataset.chat === current().id
        : current().project_id ? row.dataset.newProject === current().project_id
          : row.id === (current().chat_type === 'recap' ? 'thinkNewRecap' : 'thinkNew');
      if (active) row.setAttribute('aria-current', 'true');
      else row.removeAttribute('aria-current');
    }
  }
  function renderChats(container, items, empty) {
    if (!items.length) {
      const hint = document.createElement('small');
      hint.textContent = empty;
      container.append(hint);
    }
    for (const item of items) {
      const row = document.createElement('div');
      row.className = 'shelf-chat-row';
      const chatButton = action(item.title, null, async () => {
        if (isBusy()) return;
        await open(item.id);
        closeMobileNav();
      }, 'shelf-chat');
      chatButton.dataset.chat = item.id;
      const deleteButton = action('删除对话：' + item.title, 'trash', async () => {
        if (isBusy() || !confirm('删除对话“' + item.title + '”及其中的附件文本？')) return;
        try {
          await api('chats/' + item.id, 'DELETE');
          if (current().id === item.id) start(current().project_id, current().chat_type);
          get('thinkStatus').textContent = '已删除对话：' + item.title;
          await refresh();
        } catch (error) { get('thinkStatus').textContent = error.message; }
      }, 'shelf-delete-chat');
      deleteButton.setAttribute('aria-label', '删除对话：' + item.title);
      row.append(chatButton, deleteButton);
      container.append(row);
    }
  }
  function render() {
    const list = get('thinkProjects'), recent = get('thinkRecent'), recaps = get('thinkRecaps');
    list.replaceChildren(); recent.replaceChildren(); recaps.replaceChildren();
    if (!projects.length) list.append(action('创建第一个项目', 'folder', () => projectForm(), 'shelf-empty-action'));
    for (const project of projects) {
      const heading = document.createElement('div');
      heading.className = 'shelf-project';
      const toggle = action(project.title, 'folder', () => {}, 'shelf-fold');
      const add = action('在此项目中新聊天', 'plus', () => { start(project.id); closeMobileNav(); }, 'shelf-small');
      add.dataset.newProject = project.id;
      const edit = action('管理项目', 'dots', () => projectForm(project), 'shelf-small');
      heading.append(toggle, add, edit);
      const contents = document.createElement('div');
      contents.id = 'project-' + project.id;
      contents.className = 'shelf-children';
      fold(toggle, contents, current().project_id === project.id);
      renderChats(contents, chats.filter(chat => chat.chat_type !== 'recap' && chat.project_id === project.id), '暂无聊天');
      list.append(heading, contents);
    }
    renderChats(recent, chats.filter(chat => chat.chat_type !== 'recap' && !chat.project_id), '暂无独立聊天');
    renderChats(recaps, chats.filter(chat => chat.chat_type === 'recap'), '暂无复盘聊天');
    markCurrent();
  }
  async function refresh() {
    const request = ++version;
    try {
      const [p,c] = await Promise.all([api('projects'), api('chats')]);
      if (request !== version) return;
      projects = p.items; chats = c.items;
      render();
      get('thinkListStatus').textContent = '';
      drawHeading();
    } catch {
      if (request !== version) return;
      const retry = action('重新读取', null, refresh);
      get('thinkListStatus').replaceChildren('聊天列表暂时无法读取。', retry);
    }
  }
  function editForm(title, label, input, submitText, save) {
    menu.open = false;
    showDialog(title);
    const form = document.createElement('form');
    form.className = 'chat-edit-form';
    const field = document.createElement('label');
    field.textContent = label; field.append(input);
    const submit = document.createElement('button');
    submit.type = 'submit'; submit.textContent = submitText; submit.className = 'button primary';
    const feedback = document.createElement('p');
    feedback.setAttribute('role', 'status');
    form.append(field, submit, feedback);
    body.replaceChildren(form);
    input.focus();
    if (input.select && input.tagName === 'INPUT') input.select();
    form.onsubmit = async event => {
      event.preventDefault();
      if (submit.disabled) return;
      submit.disabled = true;
      try {
        await save(input.value.trim());
        dialog.close();
        await refresh();
      } catch (error) { feedback.textContent = error.message; }
      finally { submit.disabled = false; }
    };
    return form;
  }
  function titleInput(value) {
    const input = document.createElement('input');
    input.value = value; input.required = true; input.maxLength = 80;
    return input;
  }
  function projectForm(project) {
    const form = editForm(project ? '管理项目' : '新建项目', '项目名称', titleInput(project?.title || ''), project ? '保存' : '创建', async title => {
      if (project) await api('projects/' + project.id, 'PATCH', { title });
      else {
        const created = await api('projects', 'POST', { title });
        localStorage.setItem('ai-brain.fold.project-' + created.id, 'open');
        if (get('thinkProjects').hidden) shelf.querySelector('[aria-controls="thinkProjects"]').click();
        closeMobileNav();
        start(created.id);
      }
    });
    if (project) form.append(action('移除项目', 'trash', async () => {
      if (!confirm('移除这个项目？里面的对话会保存在「独立聊天」。')) return;
      await api('projects/' + project.id, 'DELETE');
      if (current().project_id === project.id) current().project_id = null;
      dialog.close();
      await refresh();
    }, 'chat-delete-project'));
  }
  get('thinkAddProject').onclick = () => projectForm();
  get('thinkNew').onclick = () => { start(null); closeMobileNav(); };
  get('thinkNewRecap').onclick = () => { start(null, 'recap'); closeMobileNav(); };
  get('thinkRename').onclick = () => {
    const chat = current();
    editForm('重命名对话', '对话标题', titleInput(chat.title), '保存', async title => {
      Object.assign(chat, await api('chats/' + chat.id, 'PATCH', { title }));
      drawHeading();
    });
  };
  get('thinkMove').onclick = () => {
    const chat = current(), select = document.createElement('select');
    select.add(new Option('独立聊天', ''));
    for (const project of projects) select.add(new Option(project.title, project.id));
    select.value = chat.project_id || '';
    editForm('移动对话', '目标项目', select, '移动', async value => {
      Object.assign(chat, await api('chats/' + chat.id, 'PATCH', { project_id: value || null }));
      reveal(value);
      drawHeading();
    });
  };
  get('thinkCopy').onclick = async () => {
    menu.open = false;
    try { await copyChat(); } catch (error) { get('thinkStatus').textContent = error.message; }
  };
  async function deleteCurrentChat() {
    menu.open = false;
    const chat = current();
    if (!chat.id || !confirm('删除当前对话及其中的附件文本？')) return;
    try {
      await api('chats/' + chat.id, 'DELETE');
      start(chat.project_id, chat.chat_type);
      await refresh();
    } catch (error) { get('thinkStatus').textContent = error.message; }
  }
  get('thinkDelete').onclick = deleteCurrentChat;
  get('thinkDeleteQuick').onclick = deleteCurrentChat;
  document.addEventListener('pointerdown', event => { if (!menu.contains(event.target)) menu.open = false; });
  menu.addEventListener('keydown', event => {
    if (event.key === 'Escape') { menu.open = false; menu.querySelector('summary').focus(); }
  });
  return { refresh, reveal, markCurrent, projectName: id => projects.find(p => p.id === id)?.title || '' };
}



