function changeCards({ el, feed, post }) {
  const open = new Map();
  function icon(parent, d = "M9 4 3 10l6 6M4 10h10a5 5 0 0 1 0 10h-3") {
    const ns = "http://www.w3.org/2000/svg";
    const svg = document.createElementNS(ns, "svg");
    const path = document.createElementNS(ns, "path");
    svg.setAttribute("viewBox", "0 0 24 24");
    svg.setAttribute("aria-hidden", "true");
    path.setAttribute("d", d);
    svg.append(path);
    parent.append(svg);
  }
  function rewind(parent, c, t, label) {
    const btn = el(parent, "button", "rewind", label);
    icon(btn);
    btn.title = "Откатить проект и чат к состоянию перед этим запросом";
    btn.setAttribute("aria-label", btn.title);
    btn.onclick = () => post("rewind", { id: c.id, turn: t.turn });
  }
  function question(c, t) {
    const box = el(feed, "div", "user");
    if (t.changes?.id) rewind(box, c, t);
    el(box, "span", "", t.prompt);
  }
  function stats(parent, item) {
    const sum = el(parent, "span", "lineCounts");
    if (item.reason) {
      sum.title = item.reason;
      sum.textContent = "—";
    } else {
      el(sum, "span", "added", "+" + item.plus);
      el(sum, "span", "removed", "−" + item.minus);
    }
  }
  function summary(c, t) {
    const s = t.changes;
    if (!s) return;
    if (!s.count) {
      el(feed, "div", "emptyChanges", s.unavailable ? "Снимок недоступен" : "Файлы не изменены");
      return;
    }
    const card = el(feed, "div", "changes");
    const header = el(card, "div", "changeHead");
    icon(el(header, "span", "changeIcon"), "M6 3h12a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM9 9h6m-3-3v6m-3 4h6");
    const n = s.count;
    const word = n % 100 >= 11 && n % 100 <= 14 ? "файлов" :
      n % 10 === 1 ? "файл" : [2,3,4].includes(n % 10) ? "файла" : "файлов";
    const title = el(header, "div", "changeTitle");
    el(title, "strong", "", (word === "файл" ? "Изменён " : "Изменено ") + n + " " + word);
    stats(title, s);
    const review = index => post("review", { id: c.id, turn: t.turn, index });
    rewind(header, c, t, "Отменить");
    el(header, "button", "review", "Просмотреть изменения").onclick = () => review();
    const list = el(card, "div", "changeFiles");
    function render(rows) {
      list.replaceChildren();
      rows.forEach((f, index) => {
        const btn = el(list, "button", "changeFile");
        btn.title = ({ A: "Создан", D: "Удалён", M: "Изменён" })[f.kind] + " · " + f.name;
        if (f.kind !== "M") el(btn, "span", f.kind === "A" ? "added" : "removed", f.kind === "A" ? "+" : "−");
        el(btn, "span", "name", f.name);
        stats(btn, f);
        btn.onclick = () => review(index);
      });
    }
    const expanded = open.get(t.turn);
    render(expanded || s.rows);
    if (n <= 3) return;
    const toggle = el(card, "button", "moreFiles");
    const update = () => {
      const shown = open.has(t.turn);
      toggle.setAttribute("aria-expanded", String(shown));
      toggle.textContent = shown ? "Свернуть  ⌃" : "Показать ещё " + (n - 3) + "  ›";
    };
    update();
    toggle.onclick = () => {
      if (open.delete(t.turn)) { render(s.rows); update(); }
      else post("rows", { id: c.id, turn: t.turn });
    };
    toggle.dataset.turn = t.turn;
    toggle.expand = rows => { open.set(t.turn, rows); render(rows); update(); };
  }
  function receive(m) {
    const button = [...feed.querySelectorAll(".moreFiles")].find(b => b.dataset.turn === m.turn);
    button?.expand(m.rows);
  }
  return { question, summary, receive, reset: () => open.clear() };
}
