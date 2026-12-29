"use strict";
function relayMenus({ $, el, post, choose }) {
  const tabs = $("tabs"),
    tip = $("tip"),
    picker = $("model"),
    menu = $("modelMenu");
  const titles = { auto: "Auto", eco: "Eco", max: "Max" };
  const label = (o) => (o?.mode ? titles[o.mode] : o?.id || "Выбрать модель");
  const paths = {
    chat: "M4 4h16v13H9l-5 4z",
    close: "M6 6l12 12M18 6 6 18",
    check: "m5 12 4 4 10-10",
    eco: "M19 4C13 8 4 3 4 13a7 7 0 0 0 13 3c2-3 2-8 2-12M3 21l10-10",
    auto: "m12 3 2.4 6.6L21 12l-6.6 2.4L12 21l-2.4-6.6L3 12l6.6-2.4z",
    max: "m5 12 7-7 7 7M5 19l7-7 7 7",
    model: "m12 2 9 5v10l-9 5-9-5V7zM3 7l9 5 9-5M12 12v10",
  };
  function icon(target, name) {
    const ns = "http://www.w3.org/2000/svg",
      s = document.createElementNS(ns, "svg"),
      p = document.createElementNS(ns, "path");
    s.setAttribute("viewBox", "0 0 24 24");
    s.setAttribute("aria-hidden", "true");
    p.setAttribute("d", paths[name]);
    s.append(p);
    target.append(s);
  }
  const fmt = (v) =>
    v.toLocaleString("ru-RU", {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    });
  function describe(o) {
    if (!o) return "Тариф недоступен";
    const values = (r) =>
      "Вход " + fmt(r.input) + "  ·  Выход " + fmt(r.output);
    if (o.mode) {
      const range = (k) => {
        const list = o.rates.map((r) => r[k]),
          a = Math.min(...list),
          b = Math.max(...list);
        return a === b ? fmt(a) : fmt(a) + "–" + fmt(b);
      };
      return (
        "Цена зависит от модели" +
        (o.rates.length
          ? "\nКредиты за 1 млн токенов\nВход " +
            range("input") +
            "\nВыход " +
            range("output") +
            (o.partial ? "\nЧасть тарифов неизвестна" : "")
          : "\nСтавки недоступны")
      );
    }
    if (!o.base) return "Тариф недоступен";
    let text = "Кредиты за 1 млн токенов\n" + values(o.base);
    if (o.base.cached != null && o.base.cached !== o.base.input)
      text += "\nЧтение кеша " + fmt(o.base.cached);
    if (o.long && o.threshold)
      text +=
        "\nСвыше " +
        o.threshold.toLocaleString("ru-RU") +
        " токенов\n" +
        values(o.long);
    return text;
  }
  function hideTip() {
    tip.hidden = true;
  }
  function showTip(anchor, o) {
    const rect = anchor.getBoundingClientRect();
    tip.textContent = describe(o);
    tip.hidden = false;
    tip.style.right = Math.max(6, innerWidth - rect.right - 10) + "px";
    if (tip.getBoundingClientRect().left < 6) tip.style.right = "6px";
    const h = tip.offsetHeight;
    tip.style.top =
      Math.max(
        4,
        rect.top > h + 8
          ? rect.top - h - 6
          : Math.min(innerHeight - h - 4, rect.bottom + 6),
      ) + "px";
  }
  function price(node, o) {
    node.textContent = o?.badge || "";
    node.setAttribute("aria-label", describe(o));
    node.onmouseenter = () => showTip(node, o);
    node.onmouseleave = hideTip;
  }
  let opened;
  function close(restore = false) {
    hideTip();
    if (!opened) return;
    $(opened + "Menu").hidden = true;
    $(opened).setAttribute("aria-expanded", "false");
    if (restore) $(opened).focus();
    opened = null;
  }
  function sizeMenu() {
    const bottom = innerHeight - picker.getBoundingClientRect().top + 6;
    menu.style.bottom = bottom + "px";
    menu.style.maxHeight = Math.max(45, innerHeight - bottom - 6) + "px";
  }
  for (const id of ["model", "history", "more"]) {
    const parent = $(id + "Menu"),
      trigger = $(id);
    trigger.onclick = () => {
      const same = opened === id;
      close();
      if (same) return;
      opened = id;
      parent.hidden = false;
      trigger.setAttribute("aria-expanded", "true");
      if (id === "model") sizeMenu();
      (
        parent.querySelector('[aria-selected="true"]') ||
        parent.querySelector("button:enabled")
      )?.focus({ preventScroll: true });
      parent.querySelector(":focus")?.scrollIntoView({ block: "nearest" });
    };
    parent.onscroll = hideTip;
    parent.onkeydown = (e) => {
      const list = [...parent.querySelectorAll("button:enabled")],
        i = list.indexOf(document.activeElement);
      if (
        !list.length ||
        !["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)
      )
        return;
      e.preventDefault();
      const n =
        e.key === "Home"
          ? 0
          : e.key === "End"
            ? list.length - 1
            : (i + list.length + (e.key === "ArrowDown" ? 1 : -1)) %
              list.length;
      list[n].focus();
      if (id === "model") showTip(list[n], list[n].tariff);
    };
  }
  window.addEventListener("resize", () => {
    hideTip();
    if (opened === "model") sizeMenu();
  });
  document.addEventListener("pointerdown", (e) => {
    if (
      opened &&
      !$(opened + "Menu").contains(e.target) &&
      !$(opened).contains(e.target)
    )
      close();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && opened) {
      e.preventDefault();
      close(true);
    }
  });
  document.addEventListener("focusin", (e) => {
    if (
      opened &&
      !$(opened + "Menu").contains(e.target) &&
      !$(opened).contains(e.target)
    )
      close();
  });
  $("closeOthers").onclick = () => {
    close();
    post("closeOthers");
  };
  $("rename").onclick = () => {
    close();
    post("rename", { id: currentId });
  };
  $("delete").onclick = () => {
    close();
    post("delete", { id: currentId });
  };
  $("new").onclick = () => post("new");
  let currentId;
  tabs.addEventListener(
    "wheel",
    (e) => {
      if (e.deltaY && tabs.scrollWidth > tabs.clientWidth) {
        tabs.scrollLeft += e.deltaY;
        e.preventDefault();
      }
    },
    { passive: false },
  );
  function update(state) {
    close();
    currentId = state.current?.id;
    const items = state.models.map(
        (id) => state.prices?.find((o) => o.id === id) || { id },
      ),
      active = items.find((o) => o.id === picker.value);
    $("modelName").textContent = label(active);
    price($("cost"), active);
    picker.setAttribute(
      "aria-label",
      "Модель Relay · " + label(active) + " · " + describe(active),
    );
    menu.replaceChildren();
    for (const modes of [true, false]) {
      const rows = items.filter((o) => !!o.mode === modes);
      if (!rows.length) continue;
      el(menu, "div", "caption", modes ? "Режимы" : "Модели");
      for (const o of rows) {
        const row = el(menu, "button", "option");
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(o === active));
        row.tariff = o;
        icon(row, o.mode || "model");
        el(row, "span", "name", label(o));
        price(el(row, "span", "price"), o);
        if (o === active) icon(row, "check");
        else el(row, "span", "space");
        row.onclick = () => {
          close();
          choose(o.id);
        };
      }
    }
    const history = $("historyMenu");
    history.replaceChildren();
    el(history, "div", "caption", "История чатов");
    tabs.replaceChildren();
    const open = state.chats
      .filter((c) => c.tab != null || c.id === currentId)
      .sort((a, b) => a.tab - b.tab);
    for (const item of open) {
      const selected = item.id === currentId;
      const box = el(tabs, "div", selected ? "tab active" : "tab");
      const btn = el(box, "button", "switch");
      icon(btn, "chat");
      el(btn, "span", "name", item.title);
      if (item.unread) el(btn, "span", "dotBadge", String(item.unread));
      btn.title = item.title;
      btn.ondblclick = () => post("rename", { id: item.id });
      btn.setAttribute("role", "tab");
      btn.setAttribute("aria-selected", String(selected));
      btn.onclick = () => {
        if (!selected) post("select", { id: item.id });
        else $("draft").focus();
      };
      const x = el(box, "button", "x");
      icon(x, "close");
      x.title = "Закрыть вкладку";
      x.setAttribute("aria-label", "Закрыть вкладку " + item.title);
      x.onclick = () => post("close", { id: item.id });
    }
    tabs
      .querySelector(".active")
      ?.scrollIntoView({ block: "nearest", inline: "nearest" });
    for (const item of state.chats) {
      const btn = el(history, "button", "option");
      icon(btn, "chat");
      el(btn, "span", "name", item.title);
      if (item.unread) el(btn, "span", "dotBadge", String(item.unread));
      btn.title = item.title;
      if (item.id === currentId) icon(btn, "check");
      btn.onclick = () => {
        close();
        post("select", { id: item.id });
      };
    }
    $("closeOthers").disabled = open.length < 2;
  }
  return { update, close };
}
