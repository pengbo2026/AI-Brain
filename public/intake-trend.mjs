const section = document.querySelector('.intake-trend');
const plot = document.getElementById('trendPlot');
const layout = document.getElementById('trendLayout');
const caption = document.getElementById('trendCaption');
const retry = document.getElementById('trendRetry');
const buckets = { information: '信息库', tool: '工具库', knowledge: '知识库', cognition: '认知库' };
const formatCount = new Intl.NumberFormat('zh-CN');
let period = 'days';
let data;
let loading = false;
const selected = { days: null, weeks: null };

function element(tag, className, text) {
  const node = document.createElement(tag);
  node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function periodTitle(row) {
  if (period === 'weeks') return row.date.slice(5).replace('-', '/') + ' – ' + row.end.slice(5).replace('-', '/');
  const [, month, day] = row.date.split('-').map(Number);
  return month + '月' + day + '日';
}

function total(row) {
  return Object.keys(buckets).reduce((n, key) => n + row[key], 0);
}

function selectRow(row) {
  selected[period] = row.date;
  for (const column of plot.children) column.setAttribute('aria-pressed', String(column.dataset.date === row.date));
  const date = document.getElementById('trendDate');
  const sum = total(row);
  date.replaceChildren(element('span', '', periodTitle(row) + ' · 四库入库占比'), element('span', 'trend-total', '共 ' + formatCount.format(sum) + ' 条'));
  const list = document.getElementById('trendCounts');
  list.replaceChildren();
  for (const [key, label] of Object.entries(buckets)) {
    const term = element('dt', 'trend-key', label);
    const item = element('div', 'trend-share');
    item.dataset.bucket = key;
    const percent = sum ? 100 * row[key] / sum : 0;
    const proportion = sum ? new Intl.NumberFormat('zh-CN', {maximumFractionDigits:1}).format(percent) + '%' : '—';
    const ring = element('span', 'share-ring', proportion);
    ring.style.setProperty('--share', percent + '%');
    ring.setAttribute('aria-label', sum ? '占当期入库量 ' + proportion : '当期暂无入库');
    const value = element('dd', '', formatCount.format(row[key]) + ' 条');
    value.prepend(ring);
    item.append(term, value);
    list.append(item);
  }
}

function render() {
  for (const button of section.querySelectorAll('[data-period]')) {
    button.setAttribute('aria-pressed', String(button.dataset.period === period));
  }
  if (!data) return;
  const rows = data[period];
  const max = Math.max(1, ...rows.map(total));
  const sum = rows.reduce((n, row) => n + total(row), 0);
  const span = period === 'days' ? '近 7 天' : '近 8 周（周一开始）';
  caption.textContent = span + '共入库 ' + formatCount.format(sum) + ' 条 · 按北京时间首次入库统计';
  plot.replaceChildren();
  plot.style.setProperty('--columns', rows.length);
  for (const row of rows) {
    const amount = total(row);
    const column = element('button', 'trend-column');
    column.type = 'button';
    column.dataset.date = row.date;
    const label = periodTitle(row) + '，共 ' + amount + ' 条';
    column.setAttribute('aria-label', label);
    column.title = label;
    const track = element('span', 'trend-track');
    const stack = element('span', 'trend-stack');
    stack.style.height = (100 * amount / max) + '%';
    for (const key of Object.keys(buckets)) {
      if (!row[key]) continue;
      const segment = element('span', 'trend-segment');
      segment.dataset.bucket = key;
      segment.style.flexGrow = row[key];
      stack.append(segment);
    }
    const tick = row.date.slice(5).replace('-', '/');
    track.append(element('span', 'trend-number', formatCount.format(amount)), stack);
    column.append(track, element('span', 'trend-tick', tick));
    column.addEventListener('click', () => selectRow(row));
    plot.append(column);
  }
  selectRow(rows.find(row => row.date === selected[period]) || rows.at(-1));
  layout.hidden = false;
}
section.querySelector('.trend-period').addEventListener('click', event => {
  const button = event.target.closest('[data-period]');
  if (!button || period === button.dataset.period) return;
  period = button.dataset.period;
  render();
});

async function refresh() {
  if (loading || document.body.dataset.page !== 'home') return;
  loading = true;
  retry.hidden = true;
  try {
    const response = await fetch('/api/intake-trend', { cache: 'no-store' });
    if (!response.ok) throw Error();
    data = await response.json();
    render();
  } catch {
    data = null;
    layout.hidden = true;
    caption.textContent = '入库统计暂时无法读取。';
    retry.hidden = false;
  } finally { loading = false; }
}
retry.onclick = refresh;
new MutationObserver(refresh).observe(document.body, { attributes: true, attributeFilter: ['data-page'] });
refresh();

