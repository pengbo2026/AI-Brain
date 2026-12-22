const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)");

// The selected filter changes synchronously. Move its underline from the old label.
document.addEventListener("click", event => {
  const target = event.target.closest(".media-task-filter");
  if (!target || reduceMotion.matches) return;
  const previous = target.parentElement.querySelector(".media-task-filter.active");
  if (!previous || previous === target) return;
  const start = previous.getBoundingClientRect();
  requestAnimationFrame(() => {
    if (!target.classList.contains("active")) return;
    const end = target.getBoundingClientRect();
    if (!end.width) return;
    const offset = Math.abs(start.top - end.top) < 3 ? start.left - end.left : 0;
    target.animate([{transform: "translateX(" + offset + "px) scaleX(" + start.width / end.width + ")"},
      {transform: "none"}], {pseudoElement:"::after", duration:230, easing:"cubic-bezier(.22,.78,.22,1)"});
  });
}, true);

function transitionIn(element, direction = 0) {
  if (reduceMotion.matches) return;
  element.getAnimations().forEach((animation) => animation.cancel());
  element.animate(
    [{ opacity: .22, transform: direction ? "translateX(" + direction * 18 + "px)" : "translateY(14px)" },
      { opacity: 1, transform: "translate(0)" }],
    { duration: 330, easing: "cubic-bezier(.2,.8,.2,1)" },
  );
}

for (const tabList of document.querySelectorAll(".workspace-tabs")) {
  const tabs = [...tabList.querySelectorAll('[role="tab"]')];
  const panels = tabs.map((tab) => document.getElementById(tab.getAttribute("aria-controls")));
  const marker = document.createElement("span");
  marker.className = "sliding-tab-mark";
  marker.setAttribute("aria-hidden", "true");
  tabs.find(tab => tab.getAttribute("aria-selected") === "true").append(marker);

  function selectTab(index) {
    if (tabs[index].getAttribute("aria-selected") === "true") return;
    const previous = tabs.indexOf(marker.parentElement);
    const start = marker.getBoundingClientRect();
    tabs.forEach((tab, tabIndex) => {
      const selected = index === tabIndex;
      tab.setAttribute("aria-selected", String(selected));
      tab.tabIndex = selected ? 0 : -1;
      panels[tabIndex].hidden = !selected;
    });
    tabs[index].append(marker);
    const end = marker.getBoundingClientRect();
    if (!reduceMotion.matches && start.width && end.width) {
      marker.getAnimations().forEach(animation => animation.cancel());
      marker.animate([
        { transform: "translateX(" + (start.left - end.left) + "px) scaleX(" + start.width / end.width + ")" },
        { transform: "none" }
      ], { duration: 350, easing: "cubic-bezier(.2,.8,.2,1)" });
    }
    transitionIn(panels[index], Math.sign(index - previous));
  }

  tabs.forEach((tab, index) => tab.addEventListener("click", () => selectTab(index)));
  tabList.addEventListener("keydown", (event) => {
    const current = tabs.indexOf(event.target);
    if (current < 0) return;
    const next = {
      ArrowLeft: (current - 1 + tabs.length) % tabs.length,
      ArrowRight: (current + 1) % tabs.length,
      Home: 0,
      End: tabs.length - 1,
    }[event.key];
    if (next === undefined) return;
    event.preventDefault();
    selectTab(next);
    tabs[next].focus();
  });
}

const sidebar = document.getElementById("workspaceSidebar");
const menu = document.getElementById("workspaceMenu");
const narrowScreen = matchMedia("(max-width: 880px)");

function setMenuOpen(open) {
  const next = open && narrowScreen.matches;
  sidebar.dataset.open = String(next);
  menu.setAttribute("aria-expanded", String(next));
}

menu.addEventListener("click", () => {
  const open = sidebar.dataset.open !== "true";
  setMenuOpen(open);
  if (open) sidebar.querySelector(".nav button").focus();
});

narrowScreen.addEventListener("change", () => setMenuOpen(false));
document.addEventListener("keydown", (event) => {
  if (event.key !== "Escape" || sidebar.dataset.open !== "true") return;
  setMenuOpen(false);
  menu.focus();
});
document.addEventListener("pointerdown", (event) => {
  if (sidebar.dataset.open !== "true" || sidebar.contains(event.target) || menu.contains(event.target)) return;
  setMenuOpen(false);
});

for (const link of sidebar.querySelectorAll("[data-tab]")) {
  link.addEventListener("click", () => {
    setMenuOpen(false);
    const panel = document.getElementById("panel-" + link.dataset.tab);
    transitionIn(['think','recap'].includes(link.dataset.tab) ? document.getElementById('thinkLog') : panel);
    window.scrollTo(0, 0);
    if (narrowScreen.matches) document.getElementById("pageTitle").focus({ preventScroll: true });
  });
}

const snow = document.getElementById("winterSnow");
const snowToggle = document.getElementById("snowToggle");
const hero = document.querySelector(".workspace-hero");
const finePointer = matchMedia("(hover: hover) and (pointer: fine)");
let snowEnabled = localStorage.getItem("ai-brain.snow") !== "off";

for (let index = 0; index < 33; index += 1) {
  const flake = document.createElement("span");
  flake.className = "winter-flake";
  flake.style.setProperty("--snow-x", ((index * 37 + 11) % 101) + "%");
  flake.style.setProperty("--snow-size", (2 + index % 4) + "px");
  flake.style.setProperty("--snow-duration", (7 + index % 7) + "s");
  flake.style.setProperty("--snow-delay", (-index * .73) + "s");
  snow.append(flake);
}

function renderSnow() {
  const enabled = snowEnabled && !reduceMotion.matches;
  snow.hidden = !enabled;
  snowToggle.disabled = reduceMotion.matches;
  snowToggle.setAttribute("aria-pressed", String(enabled));
  snowToggle.title = reduceMotion.matches ? "已随系统的减少动态效果设置关闭" : (enabled ? "关闭飘雪" : "开启飘雪");
  document.getElementById("snowLabel").textContent = enabled ? "飘雪 · 开" : "飘雪 · 关";
}

function swingOrnament() {
  if (reduceMotion.matches) return;
  snowToggle.getAnimations().forEach(motion => motion.cancel());
  snowToggle.animate([{rotate: "0deg"}, {rotate: "-11deg", offset: .20}, {rotate:"7deg", offset:.50},
    {rotate: "-3deg", offset:.78}, {rotate:"0deg"}], {duration: 840, easing: "ease-in-out"});
}
snowToggle.addEventListener("pointerenter", swingOrnament);
snowToggle.addEventListener("click", () => {
  snowEnabled = !snowEnabled;
  localStorage.setItem("ai-brain.snow", snowEnabled ? "on" : "off");
  renderSnow();
  swingOrnament();
});

let sceneFrame = 0;
function resetScene() {
  cancelAnimationFrame(sceneFrame);
  sceneFrame = 0;
  hero.style.removeProperty("--scene-x");
  hero.style.removeProperty("--scene-y");
}
hero.addEventListener("pointermove", event => {
  if (sceneFrame || !finePointer.matches || reduceMotion.matches) return;
  sceneFrame = requestAnimationFrame(() => {
    sceneFrame = 0;
    const rect = hero.getBoundingClientRect();
    hero.style.setProperty("--scene-x", ((.5 - (event.clientX - rect.left) / rect.width) * 20) + "px");
    hero.style.setProperty("--scene-y", ((.5 - (event.clientY - rect.top) / rect.height) * 12) + "px");
  });
});
hero.addEventListener("pointerleave", resetScene);
reduceMotion.addEventListener("change", () => { resetScene(); renderSnow(); });
renderSnow();

const byId = id => document.getElementById(id);
const paths = {
  network: "M12 5v4m0 0-7 6m7-6 7 6M9 3h6v4H9zM2 15h6v5H2zM16 15h6v5h-6z",
  split: "M3 5h18v14H3z M15 5v14",
  compose: "M14 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-8 M10 14l1-4 8-8 3 3-8 8z",
  copy: "M9 8h11v13H9z M15 5V3H3v13h3",
  dots: "M4.5 12h1m6 0h1m6 0h1",
  retry: "M20 5v6h-6 M20 11a8 8 0 1 0-2 7",
  trash: "M4 6h16 M9 6V3h6v3 M7 6l1 15h8l1-15",
  plus: "M12 5v14M5 12h14",
  paperclip: "M8 13.5l7.6-7.6a3 3 0 0 1 4.2 4.2l-9 9a5.1 5.1 0 0 1-7.2-7.2l9.1-9.1M6.7 15.1a1.6 1.6 0 0 0 2.3 2.3l7.8-7.8",
  send: "M12 20V4m-7 7 7-7 7 7",
  search: "M20 20l-5-5 M17 10.5a6.5 6.5 0 1 1-13 0 6.5 6.5 0 0 1 13 0Z",
  home: "M3 4h7v8H3z M14 4h7v4h-7z M3 16h7v4H3z M14 12h7v8h-7z",
  upload: "M12 15V3m-5 5 5-5 5 5 M4 15v5h16v-5",
  messages: "M4 4h14v10H9l-5 4z M10 17h6l4 3V9",
  folder: "M3 7V5h6l2 2h10v12H3z",
  layers: "m12 3 9 5-9 5-9-5z M3 12l9 5 9-5 M3 16l9 5 9-5",
  scan: "M3 9V4h5m8 0h5v5m0 6v5h-5m-8 0H3v-5 M6 12h12",
  spark: "m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z",
  check: "M20 12v8H4V4h11 M8 10l3 3 9-9",
  archive: "M3 4h18v5H3z M5 9v11h14V9 M9 13h6",
  tool: "M20 3a6 6 0 0 0-8 7l-8 8a2 2 0 0 0 3 3l8-8a6 6 0 0 0 6-8l-4 4-3-3z",
  book: "M12 6q-4-3-9-2v14q5-1 9 2 4-3 9-2V4q-5-1-9 2v14",
  transit: "M3 13l4-8h10l4 8v6H3z M3 13h5l2 3h4l2-3h5",
  settings: "M4 6h8m4 0h4 M4 12h2m4 0h10 M4 18h10m4 0h2 M12 3v6m-6 0v6m8 0v6",
  arrow: "M5 12h14m-6-6 6 6-6 6",
  snow: "M12 2v20 M3.4 7l17.2 10m0-10L3.4 17 M9 4l3 3 3-3 M9 20l3-3 3 3",
};

export function icon(name) {
  const node = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  node.setAttribute("viewBox", "0 0 24 24");
  node.setAttribute("aria-hidden", "true");
  node.classList.add("desk-icon");
  const path = document.createElementNS(node.namespaceURI, "path");
  path.setAttribute("d", paths[name]);
  node.append(path);
  return node;
}
for (const holder of document.querySelectorAll("[data-icon]")) holder.replaceWith(icon(holder.dataset.icon));
const navIcons = { home: "home", think: "messages", recap:"network", library: "archive", tool: "tool", knowledge: "book", cognition: "spark", transit: "transit", settings: "settings" };
for (const [page, name] of Object.entries(navIcons)) sidebar.querySelector('[data-tab="' + page + '"]').prepend(icon(name));
byId("codexGroupToggle").prepend(icon("messages"));
byId("analysisGroupToggle").prepend(icon("layers"));
const now = new Date();
byId("deskDate").dateTime = now.toLocaleDateString("sv-SE");
byId("deskDate").textContent = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "long", day: "numeric", weekday: "long" }).format(now);


function navigate({go, section, filter, query}) {
  const link = sidebar.querySelector('[data-tab="' + go + '"]');
  const group = link.closest(".subnav");
  if (group && (group.hidden || group.inert)) group.parentElement.querySelector(".nav-parent").click();
  link.click();
  if (section) byId(section).click();
  if (filter && go === "cognition-review") {
    document.dispatchEvent(new CustomEvent("desk-review-filter", {detail: {section, filter}}));
  } else if (filter) {
    document.querySelector('[data-' + go + '-filter="' + filter + '"]').click();
  }
  if (query) {
    if (go === "library") {
      document.dispatchEvent(new CustomEvent("desk-information-search", { detail: { query } }));
    } else {
      byId(go + "Query").value = query;
      document.querySelector('[data-search-bucket="' + go + '"]').click();
    }
  }
  byId("pageTitle").focus({preventScroll:true});
}
document.addEventListener("click", event => {
  const link = event.target.closest("[data-go]");
  if (!link) return;
  navigate(link.dataset);
});

// The palette routes searches through the same library controls as the full pages.
const palette = byId("commandPalette");
const queryBox = byId("commandQuery");
for (const input of document.querySelectorAll('input[type="search"]')) {
  const isPalette = input === queryBox;
  let shell = input.parentElement;
  if (!isPalette) {
    const wrapper = document.createElement("div");
    wrapper.className = "search search-shell";
    shell.replaceWith(wrapper);
    wrapper.append(icon("search"),input);
    shell = wrapper;
  }
  const clear = document.createElement("button");
  clear.type = "button";
  clear.className = "query-clear";
  clear.textContent = "×";
  clear.setAttribute("aria-label","清空搜索");
  input.after(clear);
  const localFilter = shell.parentElement.querySelector("[data-filter-library], #filterTransit");
  const semantic = shell.parentElement.querySelector("[data-search-bucket]");
  clear.addEventListener("click",() => {
    input.value = "";
    input.dispatchEvent(new Event("input",{bubbles:true}));
    localFilter?.click();
    input.focus();
  });
  if (localFilter) input.addEventListener("keydown",event => {
    if (event.key !== "Enter" || event.isComposing || event.keyCode === 229) return;
    event.preventDefault();
    (input.value.trim() && semantic ? semantic : localFilter).click();
  });
}
const results = byId("commandResults");
const commands = [
  ["审核认知候选", "cognition-review", "cognitionReviewTab", "proposed"],
  ["查看分析失败的资料", "analysis", "analysisQueueTab", "failed"],
  ["查看文本化失败的资料", "media", "mediaQueueTab", "failed"],
  ["导入项目材料", "collection", "collectionMaterialsTab"],
  ...[...sidebar.querySelectorAll("[data-tab]")].map(link => [link.textContent.trim(), link.dataset.tab])
];
function paletteGroup(title, choices) {
  if (!choices.length) return;
  const heading = document.createElement("h3");
  heading.textContent = title;
  results.append(heading);
  for (const [label, destination] of choices) {
    const choice = document.createElement("button");
    choice.type = "button";
    choice.append(icon(navIcons[destination.go] || "arrow"), document.createTextNode(label));
    choice.addEventListener("click", () => {
      palette.close();
      navigate(destination);
    });
    results.append(choice);
  }
}
function renderPalette() {
  const query = queryBox.value.trim();
  results.replaceChildren();
  const matches = commands.filter(([name]) => name.toLowerCase().includes(query.toLowerCase()));
  paletteGroup(query ? "匹配页面" : "快捷操作", (query ? matches : matches.slice(0, 4)).map(([name, go, section, filter]) => [name, {go, section, filter}]));
  if (query) {
    paletteGroup("在资料库中语义搜索", [["知识库", "knowledge"], ["认知库", "cognition"], ["工具库", "tool"], ["信息库", "library"]]
      .map(([name, go]) => [name + "中搜索「" + query + "」", {go, query}]));
  } else {
    paletteGroup("资料库", commands.filter(([,go]) => ["library", "tool", "knowledge", "cognition"].includes(go)).map(([name,go]) => [name, {go}]));
  }
}
function openCommands() {
  setMenuOpen(false);
  queryBox.value = "";
  renderPalette();
  if (!palette.open) palette.showModal();
  queryBox.focus();
}
document.querySelectorAll("[data-command]").forEach(link => link.addEventListener("click", openCommands));
byId("commandClose").addEventListener("click", () => palette.close());
palette.addEventListener("click", event => {
  if (event.target !== palette) return;
  const rect = palette.getBoundingClientRect();
  if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) palette.close();
});
queryBox.addEventListener("input", renderPalette);
document.addEventListener("keydown", event => {
  if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k" && !document.querySelector("dialog:modal:not(#commandPalette)")) {
    event.preventDefault();
    if (palette.open) palette.close();
    else openCommands();
  }
});
palette.addEventListener("keydown", event => {
  if (event.isComposing || event.keyCode === 229) return;
  const buttons = [...results.querySelectorAll("button")];
  if (event.key === "Enter" && event.target === queryBox) {
    event.preventDefault();
    buttons[0]?.click();
  }
  if (!["ArrowDown","ArrowUp"].includes(event.key) || !buttons.length) return;
  event.preventDefault();
  const index = buttons.indexOf(document.activeElement);
  if (index === 0 && event.key === "ArrowUp") queryBox.focus();
  else buttons[event.key === "ArrowDown" ? (index + 1) % buttons.length : (index < 0 ? buttons.length - 1 : index - 1)].focus();
});
