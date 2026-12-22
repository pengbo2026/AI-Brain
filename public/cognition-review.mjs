import { createSelection } from "./bulk-delete.mjs";

const byId = (id) => document.getElementById(id);
const page = byId("panel-cognition-review");
const queueStatus = byId("cognitionState");
const reviewStatus = byId("cognitionReviewState");
const batchMode = byId("cognitionAutomaticMode");
const runAutomatic = byId("cognitionRun");
const runSelected = byId("cognitionRunSelected");
const selection = new Set();
const pageSize = 10;
const extractionLabels = {
  all: "全部", pending: "待提炼", running: "提炼中",
  completed: "已提炼", failed: "失败", needs_evidence: "待补证",
};
const reviewLabels = {
  all: "全部", proposed: "待审核", returned: "退回补证", disputed: "有争议",
  awaiting: "待发布", published: "已入库",
};
const badgeStyles = {
  running: "processing", completed: "completed", failed: "failed", needs_evidence: "failed",
  returned: "failed", disputed: "failed", awaiting: "processing", published: "completed",
};
const signalOrder = { running: 0, pending: 1, failed: 2, needs_evidence: 3, completed: 4 };
const queueList = {
  filterBar: byId("cognitionSignalFilters"), table: byId("cognitionPendingList"), pager: byId("cognitionPendingPager"),
  labels: extractionLabels, filter: "all", pageNumber: 1,
};
const reviewList = {
  filterBar: byId("cognitionReviewFilters"), table: byId("cognitionResultsPanel"), pager: byId("cognitionReviewPager"),
  labels: reviewLabels, filter: "all", pageNumber: 1,
};
const dialog = byId("cognitionDetail");
const detailTitle = byId("cognitionDetailTitle");
const detailMeta = byId("cognitionDetailMeta");
const detailBody = byId("cognitionDetailBody");
const detailFooter = byId("cognitionDetailFooter");
const detailMessage = byId("cognitionDetailMessage");
const detailActions = byId("cognitionDetailActions");
const closeDetail = byId("cognitionDetailClose");

let dashboard;
let snapshot;
let loadSequence = 0;
let lastRefresh = 0;
let detailSequence = 0;
let submitting = false;
let savingReview = false;
let startError = "";
const dockScreen = matchMedia("(min-width: 1180px)");
const inspector = byId("reviewInspector");
let selectedCandidate = "";

async function refreshDeleted() {
  if (dialog.open) dialog.close();
  await loadDashboard();
  document.dispatchEvent(new Event('workflow-changed'));
}
queueList.selection = createSelection(queueList.table, 'signals', {
  selected: selection, reload: refreshDeleted, onChange: updateSelection,
});
reviewList.selection = createSelection(reviewList.table, 'candidates', { reload: refreshDeleted });

function markCandidate() {
  for (const row of reviewList.table.querySelectorAll("[data-candidate]")) {
    const selected = row.dataset.candidate === selectedCandidate;
    row.classList.toggle("selected", selected);
    row.querySelector("button").setAttribute("aria-pressed", String(selected));
  }
}

function el(tag, content, className) {
  const element = document.createElement(tag);
  if (content != null) element.textContent = content;
  if (className) element.className = className;
  return element;
}

function button(text, action, className = "button") {
  const element = el("button", text, className);
  element.type = "button";
  element.addEventListener("click", action);
  return element;
}

async function request(path, body) {
  const response = await fetch("/api/cognition-agent/" + path, body ? {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  } : undefined);
  const data = await response.json();
  if (!response.ok) throw Error(data.error || "请求未完成，请稍后重试。");
  return data;
}

function reviewState(candidate) {
  if (candidate.publication_status === "published") return "published";
  if (candidate.proposal_status === "confirmed") return "awaiting";
  if (candidate.proposal_status === "disputed") return "disputed";
  return candidate.review_decision === "returned" ? "returned" : "proposed";
}

function badge(status, labels) {
  return el("span", labels[status], "media-task-status " + (badgeStyles[status] || "pending"));
}

function sourceLocatorLink(dataId) {
  if (!dataId) return null;
  const link = el("a", "定位信息库", "record-locator-link");
  link.href = "/?tab=library&data_id=" + encodeURIComponent(dataId);
  link.title = "打开信息库并定位到这条原始记录";
  link.setAttribute("aria-label", "打开信息库并定位到这条原始记录");
  return link;
}
function shortened(text, className = "cognition-row-name") {
  const element = el("span", text, className);
  element.title = text || "";
  return element;
}

const dateFormat = new Intl.DateTimeFormat("zh-CN", { dateStyle: "medium", timeStyle: "short" });

function timestamp(value) {
  if (!value) return el("span", "—");
  const element = el("time", dateFormat.format(new Date(value)));
  element.dateTime = value;
  return element;
}

function renderFilters(list, items) {
  const counts = { all: items.length };
  for (const { status } of items) counts[status] = (counts[status] || 0) + 1;
  if (!list.filterBar.children.length) {
    for (const [status, label] of Object.entries(list.labels)) {
      const filter = button(label, () => {
        list.filter = status;
        list.pageNumber = 1;
        renderTables();
      }, "media-task-filter");
      filter.dataset.status = status;
      list.filterBar.append(filter);
    }
  }
  for (const filter of list.filterBar.children) {
    const { status } = filter.dataset;
    const active = status === list.filter;
    const label = list.labels[status] + " " + (counts[status] || 0);
    if (filter.textContent !== label) filter.textContent = label;
    filter.classList.toggle("active", active);
    filter.setAttribute("aria-pressed", String(active));
  }
}

function renderList(list, items, headers, rowCells) {
  renderFilters(list, items);
  const filtered = list.filter === "all" ? items : items.filter(({ status }) => status === list.filter);
  const totalPages = Math.max(1, Math.ceil(filtered.length / pageSize));
  list.pageNumber = Math.min(list.pageNumber, totalPages);
  const offset = (list.pageNumber - 1) * pageSize;
  const rows = filtered.slice(offset, offset + pageSize);
  list.selection.update(filtered, rows, {
    key: list.filter, filtered: list.filter !== 'all',
    disabled: list === queueList ? submitting || dashboard.running : savingReview,
    eligible: item => item.status !== 'running',
  });
  list.pager.replaceChildren();
  if (!filtered.length) {
    list.table.replaceChildren(el("div", "当前分类暂无记录。", "media-task-empty"));
    return;
  }
  const table = el("table", null, "media-task-table cognition-list");
  const columns = table.createTHead().insertRow();
  const pick = el('th', null, 'selection-column');
  pick.append(list.selection.checkbox(rows, '本页记录'));
  columns.append(pick);
  for (const header of headers) {
    const cell = el("th", header);
    cell.scope = "col";
    columns.append(cell);
  }
  const body = table.createTBody();
  for (const item of rows) {
    const row = body.insertRow();
    const cell = row.insertCell();
    cell.className = 'selection-column';
    cell.append(list.selection.checkbox([item], item.name || item.title || item.source_title || '认知记录'));
    for (const value of rowCells(item)) row.insertCell().append(value);
    if (list === reviewList) row.dataset.candidate = item.cognition_id;
  }
  list.table.replaceChildren(table);
  const previous = button("上一页", () => { list.pageNumber -= 1; renderTables(); });
  const next = button("下一页", () => { list.pageNumber += 1; renderTables(); });
  previous.disabled = list.pageNumber === 1;
  next.disabled = list.pageNumber === totalPages;
  list.pager.append(previous, el("span", "第 " + list.pageNumber + " / " + totalPages + " 页 · 共 " + filtered.length + " 条"), next);
}

function canExtract(item) {
  return ["pending", "failed", "needs_evidence"].includes(item.status);
}

function extractionCells(item, busy) {
  const id = item.proposal_id;
  const title = item.title || item.source_title || "认知线索";
  const details = button("详情", () => openSignal(item));
  const actions = el("div", null, "cognition-row-actions");
  actions.append(details);
  if (canExtract(item)) {
    const extract = button(item.status === "pending" ? "开始提炼" : "重试", () => startExtraction({ proposal_ids: [id] }), "button row-run");
    extract.disabled = busy;
    actions.append(extract);
  }
  const status = badge(item.status, extractionLabels);
  status.title = item.error_code || item.result?.reason || "";
  const name = el("div", null, "cognition-record-name");
  name.append(shortened(title));
  const locator = sourceLocatorLink(item.source_data_id);
  if (locator) name.append(locator);
  return [name, timestamp(item.created_at), status, actions];
}

function reviewCells(item) {
  const status = item.status;
  const title = item.name || "认知候选";
  const open = button(title, () => {
    if (savingReview || (dialog.open && selectedCandidate === item.cognition_id)) return;
    if (!dockScreen.matches || !document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) {
      openCandidate(item);
      return;
    }
    open.style.viewTransitionName = "candidate-heading";
    const transition = document.startViewTransition(() => {
      open.style.viewTransitionName = "";
      detailTitle.style.viewTransitionName = "candidate-heading";
      openCandidate(item);
    });
    transition.finished.finally(() => { detailTitle.style.viewTransitionName = ""; });
  }, "candidate-link");
  open.setAttribute("aria-label", "查看" + title);
  const identity = el("div", null, "candidate-name");
  identity.append(open, el("small", "v" + item.version + " · "), timestamp(item.updated_at));
  const sourceId = item.evidence?.find(evidence => evidence.source_data_id)?.source_data_id;
  const locator = sourceLocatorLink(sourceId);
  if (locator) identity.append(locator);
  return [
    identity, badge(status, reviewLabels),
  ];
}

function renderTables() {
  if (!dashboard) return;
  const latest = dashboard.batch?.current_item?.proposal_id;
  const signals = dashboard.signals.map((item) => latest === item.proposal_id ? { ...item, status: "running" } : item)
    .sort((a, b) => signalOrder[a.status] - signalOrder[b.status]);
  const busy = submitting || dashboard.running || signals.some((item) => item.status === "running");
  renderList(queueList, signals, ["线索", "进入队列", "提炼状态", "操作"], (item) => extractionCells(item, busy));
  renderList(reviewList, dashboard.candidates.map((item) => ({ ...item, status: reviewState(item) })),
    ["认知候选 / 最近更新", "审核状态"], reviewCells);
  markCandidate();
  runAutomatic.disabled = busy || !signals.some((item) => item.status === "pending");
  batchMode.disabled = busy;
  updateSelection();
}

function selectedForExtraction() {
  return dashboard.signals.filter(item => canExtract(item) && selection.has(item.proposal_id)).map(item => item.proposal_id);
}

function updateSelection() {
  const busy = submitting || dashboard.running || dashboard.signals.some(item => item.status === 'running');
  const count = selectedForExtraction().length;
  byId('cognitionSelection').textContent = '可提炼 ' + count + ' 条，可跨页勾选';
  runSelected.textContent = '提炼选中线索（' + count + '）';
  runSelected.disabled = busy || count === 0;
}

function renderBatchStatus() {
  const batch = dashboard?.batch;
  let text = "点击自动提炼后，按线索进入队列的时间依次处理。";
  if (submitting) text = "正在提交提炼任务…";
  else if (dashboard?.running && !batch?.current_item) text = "认知提炼正在运行…";
  else if (batch) {
    text = (batch.finished_at ? "本批提炼结束" : "正在提炼") + " · 已处理 " + batch.processed + " / " + batch.total
      + " 条 · 已提炼 " + batch.completed + " · 待补证 " + batch.needs_evidence + " · 失败 " + batch.failed;
    if (batch.skipped) text += " · 跳过 " + batch.skipped + " 条";
    if (batch.current_item) text += " · 当前 " + batch.current_item.title;
  }
  const issue = startError || batch?.error;
  if (issue) text = issue;
  if (queueStatus.textContent !== text) queueStatus.textContent = text;
  queueStatus.classList.toggle("error", Boolean(issue));
}

async function loadDashboard() {
  const requestId = ++loadSequence;
  lastRefresh = Date.now();
  try {
    const data = await request("queue?view=summary");
    if (requestId !== loadSequence) return;
    const nextSnapshot = JSON.stringify(data);
    dashboard = data;
    byId("deskSignals").textContent = data.signals.filter(item => item.status === "pending" && item.proposal_id !== data.batch?.current_item?.proposal_id).length;
    byId("deskReview").textContent = data.candidates.filter(item => reviewState(item) === "proposed").length;
    if (snapshot !== nextSnapshot) {
      snapshot = nextSnapshot;
      renderTables();
    }
    renderBatchStatus();
  } catch (error) {
    if (requestId !== loadSequence) return;
    byId("deskSignals").textContent = "—";
    byId("deskReview").textContent = "—";
    runAutomatic.disabled = true;
    runSelected.disabled = true;
    snapshot = null;
    queueList.selection.hide();
    reviewList.selection.hide();
    queueStatus.classList.add("error");
    queueStatus.textContent = error.message;
  }
}

async function startExtraction(body) {
  if (submitting || dashboard?.running) return;
  submitting = true;
  startError = "";
  renderTables();
  renderBatchStatus();
  try {
    await request("run", body);
    for (const id of body.proposal_ids || []) selection.delete(id);
  } catch (error) {
    startError = error.message;
  } finally {
    await loadDashboard();
    submitting = false;
    if (snapshot !== null) {
      renderTables();
      renderBatchStatus();
    }
  }
}

function resetDetail(title, metadata) {
  detailTitle.textContent = title;
  detailTitle.title = title;
  detailMeta.textContent = metadata;
  detailBody.replaceChildren();
  detailBody.scrollTop = 0;
  detailActions.replaceChildren();
  detailFooter.hidden = true;
  showDetailMessage("");
  if (!dialog.open) {
    if (selectedCandidate && dockScreen.matches) dialog.show();
    else dialog.showModal();
  }
}

function showDetailMessage(message, error = false) {
  detailMessage.textContent = message;
  detailMessage.hidden = !message;
  detailMessage.classList.toggle("error", error);
}

function renderEvidence(parent, entries) {
  if (!entries.length) {
    parent.append(el("p", "暂无可展示的原文证据。"));
    return;
  }
  for (const entry of entries) {
    const evidence = el("article", null, "cognition-evidence");
    evidence.append(el("small", entry.label), el("blockquote", entry.quote));
    if (entry.paragraph && entry.paragraph !== entry.quote) {
      const context = el("details");
      context.append(el("summary", "展开原文上下文"), el("p", entry.paragraph));
      evidence.append(context);
    }
    if (entry.note) evidence.append(el("small", entry.note));
    parent.append(evidence);
  }
}

function openSignal(item) {
  selectedCandidate = "";
  page.append(dialog);
  detailSequence += 1;
  resetDetail(item.title || item.source_title || "认知线索",
    extractionLabels[item.status] + " · 线索把握度 " + Math.round(Number(item.confidence) * 100) + "%");
  detailBody.append(el("h4", "提炼线索"));
  if (item.summary) detailBody.append(el("p", item.summary));
  if (item.rationale) detailBody.append(el("p", item.rationale));
  if (item.error_code || item.result?.reason) {
    detailBody.append(el("h4", "提炼结果"), el("p", item.error_code || item.result.reason));
  }
  if (item.result?.missing_items?.length) detailBody.append(el("p", "待核实事项 · " + item.result.missing_items.join("、")));
  if (item.input_truncated) detailBody.append(el("p", "原资料较长，分类仅覆盖其中一段。"));
  detailBody.append(el("h4", "原文证据"));
  renderEvidence(detailBody, (item.evidence || []).map((entry) => ({
    label: entry.source_locator,
    quote: entry.quote,
  })));
}

async function openCandidate(item, message = "") {
  selectedCandidate = item.cognition_id;
  if (dialog.parentElement !== inspector) inspector.append(dialog);
  markCandidate();
  const requestId = ++detailSequence;
  resetDetail(item.name || item.snapshot?.name || "认知候选", "");
  detailBody.append(el("p", "正在读取候选和原文证据…"));
  try {
    const candidate = await request("candidate?id=" + encodeURIComponent(item.cognition_id));
    if (requestId !== detailSequence || !dialog.open) return;
    renderCandidate(candidate);
    if (message) {
      detailFooter.hidden = false;
      showDetailMessage(message, true);
    }
  } catch (error) {
    if (requestId === detailSequence && dialog.open) detailBody.replaceChildren(el("p", error.message));
  }
}

function renderCandidate(candidate) {
  const record = candidate.snapshot;
  const status = reviewState(candidate);
  const readOnly = candidate.proposal_status === "confirmed";
  resetDetail(record.name || "认知候选", reviewLabels[status] + " · v" + candidate.version);

  const content = el("div");
  const evidence = el("div");
  const tabs = el("div", null, "media-task-filters");
  const tabButton = (label, showEvidence) => button(label, () => switchDetail(showEvidence), "media-task-filter");
  const contentButton = tabButton("认知内容", false);
  const evidenceButton = tabButton("原文证据（" + (candidate.evidence?.length || 0) + "）", true);
  function switchDetail(showEvidence) {
    content.hidden = showEvidence;
    evidence.hidden = !showEvidence;
    contentButton.classList.toggle("active", !showEvidence);
    evidenceButton.classList.toggle("active", showEvidence);
    contentButton.setAttribute("aria-pressed", String(!showEvidence));
    evidenceButton.setAttribute("aria-pressed", String(showEvidence));
    detailBody.scrollTop = 0;
  }
  tabs.append(contentButton, evidenceButton);
  detailBody.append(tabs, content, evidence);
  switchDetail(false);

  const fields = el("div", null, "cognition-fields");
  const inputs = {};
  const original = {
    claim: record.claim || "", subject_id: record.subject_id || "", scope: record.context?.scope || "",
    decision_effect: record.decision_effect || "", operationalization: record.operationalization || "",
  };
  for (const [key, label, wide, singleLine] of [
    ["claim", "判断", true, false], ["subject_id", "判断主体", false, true],
    ["scope", "适用范围", false, true], ["decision_effect", "决策影响", false, false],
    ["operationalization", "操作说明", false, false],
  ]) {
    const element = el(readOnly ? "div" : "label", label, "cognition-field");
    if (wide) element.classList.add("cognition-field-wide");
    if (readOnly) {
      element.append(el("span", original[key] || "—", "cognition-field-value"));
    } else {
      const input = el(singleLine ? "input" : "textarea");
      if (singleLine) input.type = "text";
      else input.rows = 2;
      input.value = original[key];
      input.maxLength = 4000;
      element.append(input);
      inputs[key] = input;
    }
    fields.append(element);
  }
  content.append(fields);
  for (const [label, values] of [
    ["触发条件", record.trigger_conditions], ["例外", record.exceptions],
    ["局限", record.known_limitations], ["待核实", record.missing_items],
  ]) {
    if (values?.length) content.append(el("p", label + " · " + values.join("、")));
  }
  content.append(el("p", "归纳依据 · " + record.inference_basis + " · 把握度 " + Math.round(Number(record.confidence) * 100) + "%"));
  if (candidate.review_note) content.append(el("p", "上次审核意见 · " + candidate.review_note));

  evidence.append(el("h4", record.recap_id ? "跨资料复盘证据" : "来源 v" + record.source_version));
  if (!record.recap_id) evidence.append(el("p", candidate.source_title));
  renderEvidence(evidence, (candidate.evidence || []).map((entry) => ({
    label: ((record.counterevidence_refs || []).includes(entry.evidence_id) ? "反例或限定 · " : "支持 · ") +
      (entry.source_title || candidate.source_title) + " · v" + entry.source_version,
    quote: entry.excerpt, paragraph: entry.paragraph, note: entry.context_note,
  })));

  const check = el("input");
  check.type = "checkbox";
  const note = el("textarea");
  note.rows = 2;
  note.maxLength = 4000;
  if (!readOnly) {
    const noteLabel = el("label", "审核意见或补证依据", "cognition-field");
    noteLabel.append(note);
    content.append(noteLabel);
    if (record.missing_items?.length) {
      const label = el("label", " 已核实待补事项", "record-meta");
      label.prepend(check);
      content.append(label);
    }
  }

  const send = (decision) => {
    const edited = Object.fromEntries(Object.entries(inputs).map(([key, input]) => [key, input.value]));
    if (decision === "confirmed" && Object.entries(edited).some(([key, value]) => value !== original[key])) {
      showDetailMessage("请先保存修订，再确认新版本。", true);
      return;
    }
    if (!["confirmed", "publish", "transit"].includes(decision) && !note.value.trim()) {
      switchDetail(false);
      note.focus();
      showDetailMessage("请填写审核意见。", true);
      return;
    }
    saveReview(candidate, { decision, edited, reason: note.value, resolve_missing: check.checked });
  };
  const moveToTransit = ["transit", "转入中转区"];
  const actions = readOnly
    ? status === "awaiting" ? [["publish", "重试发布"]] : []
    : [moveToTransit, ["returned", "退回补证"], ["disputed", "标记争议"], ["revised", "保存修订"], ["confirmed", "确认并入库"]];
  detailFooter.hidden = !actions.length;
  for (const [decision, label] of actions) {
    const style = decision === "transit" ? "button cognition-hold"
      : ["confirmed", "publish"].includes(decision) ? "button primary" : "button";
    detailActions.append(button(label, () => send(decision), style));
  }
}

async function saveReview(candidate, body) {
  if (savingReview) return;
  savingReview = true;
  closeDetail.disabled = true;
  detailBody.inert = true;
  detailActions.inert = true;
  showDetailMessage("正在保存审核结果…");
  try {
    const order = dashboard.candidates.filter(item => reviewState(item) === "proposed").map(item => item.cognition_id);
    const indexBefore = order.indexOf(candidate.cognition_id);
    const followup = indexBefore < 0 ? order : [...order.slice(indexBefore + 1), ...order.slice(0, indexBefore)];
    const result = await request("review", { cognition_id: candidate.cognition_id, version: candidate.version, ...body });
    reviewStatus.hidden = false;
    reviewStatus.textContent = body.decision === "transit" ? "已转入中转区。你可以从中转区恢复审核。"
      : body.decision === "revised" ? "修订已保存，可打开新版本继续审核。"
      : body.decision === "returned" ? "已退回补证。" : "审核已保存 · " + reviewLabels[result.status];
    await loadDashboard();
    if (!page.hidden && !byId("cognitionReview").hidden && dialog.open && snapshot !== null) {
      const remaining = new Map(dashboard.candidates.filter(item => reviewState(item) === "proposed").map(item => [item.cognition_id, item]));
      const nextPending = followup.find(id => remaining.has(id));
      const next = body.decision === "revised" ? dashboard.candidates.find(item => item.cognition_id === candidate.cognition_id)
        : ["all", "proposed"].includes(reviewList.filter) ? remaining.get(nextPending) : null;
      if (next) {
        const filtered = dashboard.candidates.filter(item => reviewList.filter === "all" || reviewState(item) === reviewList.filter);
        const index = filtered.findIndex(item => item.cognition_id === next.cognition_id);
        if (index >= 0) reviewList.pageNumber = Math.floor(index / pageSize) + 1;
        renderTables();
        await openCandidate(next);
      } else dialog.close();
    } else if (dialog.open) dialog.close();
  } catch (error) {
    if (error.message.startsWith("确认已保存，发布待重试。")) {
      await Promise.all([openCandidate(candidate, error.message), loadDashboard()]);
    } else {
      showDetailMessage(error.message, true);
    }
  } finally {
    savingReview = false;
    closeDetail.disabled = false;
    detailBody.inert = false;
    detailActions.inert = false;
  }
}

closeDetail.addEventListener("click", () => dialog.close());
dialog.addEventListener("cancel", (event) => { if (savingReview) event.preventDefault(); });
dialog.addEventListener("close", () => {
  if (dialog.open) return;
  detailSequence += 1;
  selectedCandidate = "";
  markCandidate();
});
document.addEventListener("desk-review-filter", ({detail}) => {
  const list = detail.section === "cognitionReviewTab" ? reviewList : queueList;
  if (!Object.hasOwn(list.labels, detail.filter)) return;
  list.filter = detail.filter;
  list.pageNumber = 1;
  renderTables();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && dialog.open && !dialog.matches(":modal") && !document.querySelector("dialog:modal") && !savingReview) dialog.close();
});
dockScreen.addEventListener("change", () => {
  if (!dialog.open || !selectedCandidate) return;
  dialog.close();
  if (dockScreen.matches) dialog.show();
  else dialog.showModal();
});
new MutationObserver(() => {
  if (dialog.open && (page.hidden || (selectedCandidate && byId("cognitionReview").hidden))) dialog.close();
}).observe(page, {subtree:true, attributes:true, attributeFilter:["hidden"]});
runAutomatic.addEventListener("click", () => {
  const mode = batchMode.value;
  startExtraction({ automatic_mode: mode === "all" ? mode : Number(mode) });
});
runSelected.addEventListener("click", () => startExtraction({ proposal_ids: selectedForExtraction() }));
const refresh = () => {
  startError = "";
  loadDashboard();
};
document.addEventListener('source-records-changed', loadDashboard);
byId("cognitionRefresh").addEventListener("click", refresh);
byId("cognitionRefreshReview").addEventListener("click", refresh);
document.querySelector('[data-tab="cognition-review"]').addEventListener("click", loadDashboard);
setInterval(() => {
  if (page.hidden && byId("panel-home").hidden) return;
  const interval = dashboard?.running || dashboard?.signals.some((item) => item.status === "running") ? 2500 : 20000;
  if (Date.now() - lastRefresh >= interval) loadDashboard();
}, 2500);
if (!page.hidden || !byId("panel-home").hidden) loadDashboard();
