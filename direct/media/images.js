function imagePanel({ $, el, post, controls, draft, feed }) {
  const options = new Map(),
    mode = $("imageMode"),
    panel = $("imagePanel"),
    observer = new IntersectionObserver(
      (entries) => {
        for (const e of entries)
          if (e.isIntersecting) {
            observer.unobserve(e.target);
            post("preview", { id: current, image: e.target.dataset.id });
          }
      },
      { root: feed, rootMargin: "200px" },
    );
  let current,
    available = false,
    busy = false,
    count = 0;
  const settings = () => options.get(current);
  function update() {
    const o = settings();
    mode.hidden = !available;
    mode.disabled = busy;
    mode.setAttribute("aria-pressed", String(!!o));
    panel.hidden = !o;
    $("model").hidden = !!o;
    const edit = count > 0 || !!o?.source;
    draft.placeholder = o
      ? edit
        ? "Что изменить и что сохранить?"
        : "Опишите изображение…"
      : "Напишите в Relay или введите /relay…";
    $("send").title = o
      ? edit
        ? "Изменить через Codex"
        : "Создать через Codex"
      : "Отправить · Enter";
    $("imageTitle").textContent = edit ? "Правка · Codex" : "Создание · Codex";
    for (const field of ["source", "output", "quality"]) {
      const input = $("image-" + field);
      input.disabled = busy;
      if (o && input.value !== o[field]) input.value = o[field];
    }
  }
  function toggle(source) {
    if (!available || busy) return;
    if (settings() && source === undefined) options.delete(current);
    else
      options.set(current, {
        quality: "auto",
        source: source || "",
        output: "",
      });
    update();
    controls();
    draft.focus();
  }
  for (const field of ["source", "output", "quality"]) {
    const node = $("image-" + field);
    node.oninput = () => {
      if (settings()) {
        settings()[field] = node.value;
        update();
      }
    };
    node.onchange = node.oninput;
  }
  mode.onclick = () => toggle();
  $("imageExit").onclick = () => toggle();
  function sync(s) {
    current = s.current?.id;
    available = !!(s.images && s.hasFolder && current);
    busy = !!s.busy;
    count = s.files?.filter((f) => f.image).length || 0;
    for (const id of options.keys())
      if (!s.chats.some((c) => c.id === id)) options.delete(id);
    if (!available && settings()) options.delete(current);
    update();
  }
  function render(img) {
    const card = el(feed, "div", "result");
    const button = el(card, "button", "art", "Загрузка PNG…");
    button.dataset.id = img.id;
    const row = el(card, "div", "artbar");
    const link = el(row, "button", "name", img.path);
    link.title = "Открыть " + img.path;
    link.onclick = button.onclick = () =>
      post("openImage", { id: current, image: img.id });
    const edit = el(row, "button", "modify", "Изменить");
    edit.onclick = () => toggle(img.path);
    edit.hidden = !available;
    edit.disabled = busy;
    observer.observe(button);
  }
  function receive(m) {
    if (m.id !== current) return;
    const b = [...feed.querySelectorAll(".art")].find(
      (node) => node.dataset.id === m.image,
    );
    if (!b) return;
    if (!m.url || !m.url.startsWith("data:image/png;base64,")) {
      b.textContent = m.error || "Нет изображения";
      return;
    }
    b.replaceChildren();
    const pic = el(b, "img", "preview");
    pic.alt = "Открыть PNG в Cursor";
    pic.src = m.url;
  }
  return {
    settings,
    sync,
    render,
    receive,
    reset: () => observer.disconnect(),
    clear: (id) => options.delete(id),
  };
}
