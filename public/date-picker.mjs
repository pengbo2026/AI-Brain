const start = document.getElementById("syncStartDate");
const end = document.getElementById("syncEndDate");
const weekday = new Intl.DateTimeFormat("zh-CN", {weekday: "long"});
const fullDate = new Intl.DateTimeFormat("zh-CN", {dateStyle: "full"});
const faces = new Map();
let active;
let cursor;

function localDay(year, month, day) {
  const date = new Date(2000, 0, 1, 12);
  date.setFullYear(year, month, day);
  return date;
}
function iso(date) {
  return [String(date.getFullYear()).padStart(4, "0"), String(date.getMonth()+1).padStart(2,"0"), String(date.getDate()).padStart(2,"0")].join("-");
}
function fromField(field) {
  if (!field.value) return new Date();
  const [y,m,d] = field.value.split("-").map(Number);
  return localDay(y,m-1,d);
}
function dateButton(text, label) {
  const button = document.createElement("button");
  button.type = "button";
  button.textContent = text;
  button.setAttribute("aria-label", label);
  return button;
}

const calendar = document.createElement("div");
calendar.id = "collectionCalendar";
calendar.popover = "auto";
calendar.setAttribute("role","dialog");
calendar.innerHTML = `<div class="month-bar">
  <button type="button" data-step="-1" aria-label="上个月">‹</button>
  <div><input class="calendar-year" type="number" min="1" max="9999" aria-label="年份"><span>年</span><select aria-label="月份"></select></div>
  <button type="button" data-step="1" aria-label="下个月">›</button></div>
  <div class="month-week" aria-hidden="true"></div><div class="month-grid" role="group" aria-label="选择日期"></div>
  <footer><button type="button" data-choose="clear">清空日期</button><button type="button" data-choose="today">选今天</button></footer>`;
document.body.append(calendar);
const yearInput = calendar.querySelector(".calendar-year");
const months = calendar.querySelector("select");
const grid = calendar.querySelector(".month-grid");
for (let month=0; month<12; month++) months.add(new Option((month+1)+"月",String(month)));
for (const day of "一二三四五六日") {
  const label = document.createElement("span");
  label.textContent = day;
  calendar.querySelector(".month-week").append(label);
}
function updateFace(field) {
  const button = faces.get(field);
  const date = fromField(field);
  button.querySelector("b").textContent = field.value ? String(date.getDate()).padStart(2,"0") : "—";
  button.querySelector("strong").textContent = field.value ? date.getFullYear()+" 年 "+(date.getMonth()+1)+" 月" : "选择日期";
  button.querySelector("small").textContent = field.value ? weekday.format(date) : "打开月历";
  button.setAttribute("aria-label", button.dataset.label + "，" + (field.value ? fullDate.format(date) : "未选择"));
}
function draw() {
  const year = cursor.getFullYear(), month = cursor.getMonth();
  yearInput.value = year;
  months.value = month;
  const offset = (localDay(year,month,1).getDay()+6)%7;
  const last = localDay(year,month+1,0).getDate();
  const today = iso(new Date());
  const cells = document.createDocumentFragment();
  for (let n=1; n<=last; n++) {
    const day = localDay(year,month,n), value = iso(day);
    const cell = dateButton(String(n),fullDate.format(day));
    if (n === 1) cell.style.gridColumnStart = offset+1;
    cell.dataset.date = value;
    cell.tabIndex = n === cursor.getDate() ? 0 : -1;
    cell.setAttribute("aria-pressed", String(value === active.value));
    if (value === today) cell.setAttribute("aria-current","date");
    if (start.value && end.value && start.value <= value && value <= end.value) cell.classList.add("in-range");
    cells.append(cell);
  }
  grid.replaceChildren(cells);
}
function position() {
  if (!calendar.matches(":popover-open")) return;
  const anchor = faces.get(active).getBoundingClientRect();
  const roomBelow = window.innerHeight - anchor.bottom;
  const h = calendar.offsetHeight, w = calendar.offsetWidth;
  const top = roomBelow >= h+8 || anchor.top < h+8 ? anchor.bottom+5 : anchor.top-h-5;
  calendar.style.left = Math.max(6,Math.min(anchor.left,window.innerWidth-w-6))+"px";
  calendar.style.top = Math.max(6,Math.min(top,window.innerHeight-h-6))+"px";
}
function finish(value) {
  active.value = value;
  active.dispatchEvent(new Event("input",{bubbles:true}));
  active.dispatchEvent(new Event("change",{bubbles:true}));
  calendar.hidePopover();
  faces.get(active).focus({preventScroll:true});
}
function moveMonth(y,m) {
  const next = localDay(y,m,1);
  if (next.getFullYear() < 1 || next.getFullYear() > 9999) { draw(); return; }
  next.setDate(Math.min(cursor.getDate(), localDay(y,m+1,0).getDate()));
  cursor = next;
  draw();
  position();
}
calendar.addEventListener("click",event => {
  const button = event.target.closest("button");
  if (!button) return;
  if (button.dataset.date) finish(button.dataset.date);
  else if (button.dataset.step) moveMonth(cursor.getFullYear(),cursor.getMonth()+Number(button.dataset.step));
  else finish(button.dataset.choose === "today" ? iso(new Date()) : "");
});
yearInput.addEventListener("change",() => {
  if (yearInput.value && yearInput.validity.valid) moveMonth(Number(yearInput.value),cursor.getMonth());
  else draw();
});
months.addEventListener("change",() => moveMonth(cursor.getFullYear(),Number(months.value)));
grid.addEventListener("keydown",event => {
  const deltas = {ArrowLeft:-1,ArrowRight:1,ArrowUp:-7,ArrowDown:7,Home:-(cursor.getDay()+6)%7,End:6-(cursor.getDay()+6)%7};
  if (!Object.hasOwn(deltas,event.key)) return;
  event.preventDefault();
  const next = localDay(cursor.getFullYear(),cursor.getMonth(),cursor.getDate()+deltas[event.key]);
  if (next.getFullYear()<1 || next.getFullYear()>9999) return;
  cursor = next;
  draw();
  grid.querySelector('[tabindex="0"]').focus({preventScroll:true});
});
calendar.addEventListener("focusin",event => {
  const value = event.target.dataset.date;
  if (value) {
    const [y,m,d] = value.split("-").map(Number);
    cursor = localDay(y,m-1,d);
  }
});
calendar.addEventListener("toggle",() => {
  for (const [field,face] of faces) face.setAttribute("aria-expanded",String(field===active && calendar.matches(":popover-open")));
});
window.addEventListener("resize",position);
document.addEventListener("scroll",position,true);
for (const field of ("showPopover" in HTMLElement.prototype ? [start,end] : [])) {
  const label = field.labels[0];
  const face = dateButton("",label.textContent);
  face.className = "date-face";
  face.id = field.id+"Face";
  face.dataset.label = label.textContent;
  face.innerHTML = '<b></b><span><strong></strong><small></small></span><i aria-hidden="true"></i>';
  face.setAttribute("aria-haspopup","dialog");
  face.setAttribute("aria-controls",calendar.id);
  face.setAttribute("aria-expanded","false");
  label.htmlFor = face.id;
  field.hidden = true;
  field.after(face);
  faces.set(field,face);
  updateFace(field);
  field.addEventListener("change",() => updateFace(field));
  face.addEventListener("click",() => {
    if (active === field && calendar.matches(":popover-open")) { calendar.hidePopover(); return; }
    active = field;
    cursor = fromField(field);
    calendar.setAttribute("aria-label",face.dataset.label+"月历");
    draw();
    calendar.showPopover({source:face});
    position();
    grid.querySelector('[tabindex="0"]').focus({preventScroll:true});
  });
}
