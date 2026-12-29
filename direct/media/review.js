(() => {
  const api = acquireVsCodeApi();
  const $ = sel => document.querySelector(sel);
  const items = [];
  function el(parent, tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text != null) node.textContent = text;
    parent.append(node);
    return node;
  }
  function stats(parent, item) {
    if (item.reason) return;
    el(parent, "span", "plus", "+" + item.plus);
    el(parent, "span", "minus", "−" + item.minus);
  }
  function load(index) {
    const item = items[index];
    if (item.loaded || !item.box.open) return;
    item.loaded = true;
    api.postMessage({ type: "diff", index });
  }
  const lazy = new IntersectionObserver(entries => {
    for (const e of entries) if (e.isIntersecting) load(Number(e.target.dataset.index));
  }, { rootMargin: "400px" });
  function focus(index) {
    const { box } = items[index];
    box.open = true;
    load(index);
    box.scrollIntoView({ block: "start" });
    box.firstChild.focus({ preventScroll: true });
  }
  function summary(m) {
    $("#prompt").textContent = m.prompt;
    $("#count").textContent = "Файлов изменено · " + m.files.length;
    stats($("#totals"), m);
    const single = Number.isInteger(m.index) && !!m.files[m.index];
    m.files.forEach((f, index) => {
      const btn = el($("nav"), "button", "file");
      const badge = el(btn, "b", "kind " + f.kind, f.kind);
      badge.title = { A: "Создан", D: "Удалён", M: "Изменён" }[f.kind];
      el(btn, "span", "name", f.name);
      btn.title = f.name;
      btn.onclick = () => focus(index);
      const box = el($("main"), "details", "");
      box.open = !single || index === m.index;
      box.dataset.index = index;
      const title = el(box, "summary", "");
      el(title, "b", "kind " + f.kind, badge.title);
      el(title, "span", "path", f.name);
      stats(title, f);
      const content = el(box, "div", "diff", "Загрузка…");
      items.push({ box, content });
      lazy.observe(box);
      box.ontoggle = () => {
        if (box.open && box.getBoundingClientRect().top < innerHeight + 400) load(index);
      };
    });
    if (single) requestAnimationFrame(() => focus(m.index));
    $("#fold").onclick = () => {
      const expand = !items.some(i => i.box.open);
      for (const {box} of items) box.open = expand;
      $("#fold").textContent = expand ? "Свернуть все" : "Развернуть все";
    };
  }
  function render(m) {
    const { content } = items[m.index];
    content.replaceChildren();
    if (m.mode) el(content, "p", "note", "Права " + m.mode);
    if (!m.hunks?.length) {
      const size = n => n == null ? "—" : n.toLocaleString("ru-RU") + " Б";
      el(content, "p", "note", (m.reason || "Без изменений строк") + " · " + size(m.before) + " → " + size(m.after));
      return;
    }
    const grid = el(content, "div", "grid");
    // Batch long patches to keep the webview responsive.
    function* rows() {
      for (const h of m.hunks) {
        let a = h.oldStart, b = h.newStart;
        yield ["@", "", "", "@@ -" + a + "," + h.oldLines + " +" + b + "," + h.newLines + " @@"];
        for (const line of h.lines) {
          const op = line[0];
          if (op === "\\") yield ["@", "", "", "Нет перевода строки в конце файла"];
          else yield [op, op === "+" ? "" : a++, op === "-" ? "" : b++, line.slice(1).replace(/\r$/, "")];
        }
      }
    }
    const sequence = rows();
    function chunk() {
      for (let n = 0; n < 800; n++) {
        const { value, done } = sequence.next();
        if (done) return;
        const [op, a, b, text] = value;
        const line = el(grid, "div", op === "+" ? "add" : op === "-" ? "del" : op === "@" ? "hunk" : "");
        el(line, "span", "number", a);
        el(line, "span", "number", b);
        el(line, "span", "sign", op === "@" ? "" : op);
        el(line, "span", "code", text);
      }
      el(content, "button", "next", "Показать следующие строки").onclick = e => {
        e.currentTarget.remove();
        chunk();
      };
    }
    chunk();
  }
  window.addEventListener("message", ({ data }) => {
    if (data.type === "summary") summary(data);
    if (data.type === "diff") render(data);
  });
  api.postMessage({ type: "ready" });
})();
