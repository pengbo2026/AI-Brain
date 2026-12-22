// Construct DOM nodes from saved messages. Even HTML-like text stays literal.
function node(tag, text) {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
}

function inline(parent, line, extended) {
  const pattern = extended
    ? /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]\n]+\]\([^)\n]+\))/g
    : /(\*\*[^*]+\*\*|`[^`]+`)/g;
  for (const part of line.split(pattern)) {
    if (part.startsWith('**') && part.endsWith('**')) parent.append(node('strong', part.slice(2, -2)));
    else if (part.startsWith('`') && part.endsWith('`')) parent.append(node('code', part.slice(1, -1)));
    else if (extended && part.startsWith('[') && part.includes('](') && part.endsWith(')')) {
      const split = part.indexOf('](');
      const href = part.slice(split + 2, -1);
      const link = node(/^https?:\/\//i.test(href) ? 'a' : 'code', part.slice(1, split));
      if (link.tagName === 'A') {
        link.href = href;
        link.target = '_blank';
        link.rel = 'noopener noreferrer';
      }
      link.title = href;
      parent.append(link);
    } else parent.append(part);
  }
}

function cells(line) {
  return line.trim().replace(/^\||\|$/g, '').split(/(?<!\\)\|/).map(value => value.trim().replaceAll('\\|', '|'));
}

export function markdown(text, extended = false) {
  const root = document.createDocumentFragment();
  const lines = text.split('\n');
  let code = null;
  let list = null;
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    if (/^\s*`{3}/.test(line)) {
      code = code ? null : node('pre');
      if (code) root.append(code);
      list = null;
      continue;
    }
    if (code) { code.append(line + '\n'); continue; }
    if (!line.trim()) { list = null; continue; }
    const item = /^\s*(?:[-*]|\d+\.)\s+(.+)/.exec(line);
    if (item) {
      const name = /^\s*\d/.test(line) ? 'OL' : 'UL';
      if (list?.tagName !== name) { list = node(name); root.append(list); }
      const li = node('li');
      inline(li, item[1], extended);
      list.append(li);
      continue;
    }
    list = null;
    if (extended && line.includes('|') && lines[index + 1]?.includes('|') && cells(lines[index + 1]).every(c => /^:?-{2,}:?$/.test(c))) {
      const wrapper = node('div');
      wrapper.className = 'session-table';
      const table = node('table');
      const header = index;
      do {
        const row = node('tr');
        for (const value of cells(lines[index])) {
          const cell = node(index === header ? 'th' : 'td');
          inline(cell, value, true);
          row.append(cell);
        }
        table.append(row);
        if (index === header) index++;
        index++;
      } while (lines[index]?.includes('|'));
      index--;
      wrapper.append(table);
      root.append(wrapper);
      continue;
    }
    const heading = /^#{1,6}\s+(.+)/.exec(line);
    const quote = extended && /^>\s?(.*)/.exec(line);
    const paragraph = node(heading ? 'h4' : quote ? 'blockquote' : 'p');
    inline(paragraph, heading?.[1] || quote?.[1] || line, extended);
    root.append(paragraph);
  }
  return root;
}
