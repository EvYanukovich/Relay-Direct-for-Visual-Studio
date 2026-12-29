function dotMessages({ $, post, feed, bot }) {
  let first, active;
  $("nextDot").onclick = () => post("jump");
  $("dismissDot").onclick = () => {
    if (first) post("dismiss", { id: first.chat, note: first.id });
  };
  function status(value) {
    const node = $("dotStatus");
    node.hidden = !value || value === "off";
    node.dataset.channel = value;
    node.title =
      value === "live"
        ? "Уведомления Dot подключены"
        : value === "retry"
          ? "Восстанавливаю связь с Dot"
          : "Подключаю уведомления Dot";
    node.textContent = "Dot";
  }
  function append(n) {
    const stamp = new Date(n.created * 1000).toLocaleString("ru-RU", {
      day: "2-digit",
      month: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
    });
    const item = bot({ answer: n.text, title: "Dot · " + stamp });
    item.id = "note-" + n.id;
    item.classList.add("dotMessage");
  }
  function update(m) {
    status(m.channel);
    first = m.inbox?.first;
    $("dotBanner").hidden = !first;
    if (!first) return;
    $("dotCount").textContent = "Новое от Dot (" + m.inbox.count + ")";
    $("dotTitle").textContent = m.current?.id === first.chat ? "" : first.title;
  }
  function reveal(m) {
    if (!m.jump) {
      active = null;
      return;
    }
    const { chat, id } = m.jump;
    if (chat !== m.current?.id || active === id) return;
    const item = $("note-" + id);
    if (!item) return;
    active = id;
    function show() {
      if (active !== id) return;
      if (!item.isConnected) {
        active = null;
        reveal(m);
        return;
      }
      if (document.hidden || !feed.clientHeight) {
        active = null;
        document.addEventListener(
          "visibilitychange",
          () => {
            if (!document.hidden && item.isConnected) reveal(m);
          },
          { once: true },
        );
        return;
      }
      feed.style.paddingBottom =
        Math.max(16, feed.clientHeight - item.offsetHeight - 12) + "px";
      feed.scrollTop +=
        item.getBoundingClientRect().top -
        feed.getBoundingClientRect().top -
        10;
      item.classList.remove("flash");
      void item.offsetWidth;
      item.classList.add("flash");
      const r = item.getBoundingClientRect(),
        f = feed.getBoundingClientRect();
      if (r.top >= f.top - 1 && r.top < f.bottom)
        post("read", { id: chat, note: id });
      else active = null;
    }
    requestAnimationFrame(show);
  }
  return { status, append, update, reveal };
}
