(() => {
  const api = acquireVsCodeApi(),
    $ = (id) => document.getElementById(id);
  const md = window
    .markdownit({ html: false, linkify: false, breaks: true })
    .disable(["image", "link", "autolink"]);
  const drafts = new Map(),
    paused = new Map(),
    draft = $("draft"),
    feed = $("feed"),
    models = $("model");
  let state = {},
    flight,
    sending = false,
    chosen;
  const post = (type, data = {}) => api.postMessage({ type, ...data });
  let connected = false, authWorking = true, authOpen = true;
  const authAddress = $("authAddress"), authKey = $("authKey");
  function authState(m) {
    const wasOpen = authOpen;
    connected = !!m.connected; authWorking = !!m.busy; authOpen = !!m.open;
    document.body.classList.toggle("auth-open", authOpen);
    if (authOpen && !wasOpen) authAddress.value = m.base || "";
    else if (!authAddress.value && m.base) authAddress.value = m.base;
    $("authCancel").hidden = !connected;
    $("authLogout").hidden = !connected;
    for (const id of ["authAddress","authKey","authReveal","authConnect","authCancel","authLogout"])
      $(id).disabled = authWorking;
    $("authConnect").textContent = authWorking ? "Проверка подключения…" : "Подключиться";
    $("authError").hidden = !m.error;
    $("authError").textContent = m.error || "";
    if (!authOpen) {
      authKey.value = "";
      authKey.type = "password";
      $("authReveal").setAttribute("aria-pressed","false");
      $("authReveal").setAttribute("aria-label","Показать ключ");
    }
    controls();
  }
  $("authForm").onsubmit = (e) => {
    e.preventDefault();
    if (authWorking || !authOpen) return;
    authWorking = true;
    const key = authKey.value;
    authKey.value = "";
    authKey.type = "password";
    $("authReveal").setAttribute("aria-pressed","false");
    $("authReveal").setAttribute("aria-label","Показать ключ");
    post("authConnect",{ address: authAddress.value, key });
    authState({connected, busy:true, open:true});
  };
  $("authReveal").onclick = () => {
    authKey.type = authKey.type === "password" ? "text" : "password";
    $("authReveal").setAttribute("aria-pressed",String(authKey.type === "text"));
    $("authReveal").setAttribute("aria-label",authKey.type === "text" ? "Скрыть ключ" : "Показать ключ");
  };
  $("authCancel").onclick = () => { authKey.value = ""; post("authCancel"); };
  $("authLogout").onclick = () => { authKey.value = ""; post("authLogout"); };
  $("authSettings").onclick = () => post("authOpen");
  function el(parent, tag, cls, text) {
    const node = document.createElement(tag);
    node.className = cls;
    if (text !== undefined) node.textContent = text;
    parent.append(node);
    return node;
  }
  function copy(parent, text) {
    const btn = el(parent, "button", "copy", "Копировать");
    btn.onclick = async () => {
      try {
        await navigator.clipboard.writeText(text);
        btn.textContent = "Готово";
      } catch {
        btn.textContent = "Выделите текст";
      }
      setTimeout(() => (btn.textContent = "Копировать"), 1600);
    };
  }
  function bot(t) {
    const article = el(feed, "article", "answer"),
      meta = el(article, "div", "meta");
    el(meta, "span", "", t.title);
    copy(meta, t.answer);
    const content = el(article, "div", "markdown");
    content.innerHTML = md.render(t.answer);
    for (const pre of content.querySelectorAll("pre")) {
      const bar = document.createElement("div");
      bar.className = "meta codebar";
      el(
        bar,
        "span",
        "",
        pre.querySelector("code")?.className.replace("language-", "") || "Код",
      );
      copy(bar, pre.textContent);
      pre.before(bar);
    }
    return article;
  }
  const images = imagePanel({ $, el, post, controls, draft, feed });
  const levelNames = { default: "По умолчанию", low: "Low", medium: "Medium",
    high: "High", xhigh: "Extra High", max: "Max", ultra: "Ultra" };
  const hints = {default:"Определяет провайдер",low:"Быстрые ответы",medium:"Баланс",
    high:"Сложные задачи",xhigh:"Глубокий анализ",max:"Максимальная глубина",ultra:"Длительная работа"};
  function renderEffort() {
    const model = models.value;
    const levels = state.prices?.find(p => p.id === model)?.levels || [];
    $("effort").hidden = !levels.length;
    $("effortLevels").replaceChildren();
    if (!levels.length) return;
    const saved = state.efforts?.[model] || "default";
    $("effortValue").textContent = levels.includes(saved) || saved === "default" ? levelNames[saved] : "Выберите заново";
    for (const value of ["default", ...levels]) {
      const button = el($("effortLevels"), "button", "", value === "default" ? "Станд." : value === "medium" ? "Med" : value === "xhigh" ? "XHigh" : levelNames[value]);
      button.setAttribute("aria-label", levelNames[value]);
      button.setAttribute("aria-pressed", String(value === saved));
      button.title = levelNames[value] + " · " + hints[value] + ". Глубина влияет на время и расход кредитов.";
      button.onclick = () => {
        if (state.busy || sending || value === saved) return;
        for (const b of $("effortLevels").children) b.disabled = true;
        withID("effort", {model, value});
      };
    }
  }
  function controls() {
    for (const node of document.querySelectorAll(
      "header button,#delete,#rename,#refresh,#model,#effort button,#attach,#permission,#files button,.changes button,.rewind",
    ))
      node.disabled =
        sending || state.busy || (!state.current && node.id !== "refresh");
    if (state.running && !sending)
      for (const btn of document.querySelectorAll(".switch,#history"))
        btn.disabled = false;
    for (const node of document.querySelectorAll(
      "#imageMode,#imageExit,.modify",
    ))
      node.disabled = !!(state.busy || sending);
    if (!state.models?.length) models.disabled = true;
    $("delete").disabled ||= !(
      state.current?.name || state.current?.turns.length || state.current?.notes?.length
    );
    const queued = flight && flight.id === state.current?.id;
    $("stop").hidden = !state.pending;
    $("send").setAttribute("aria-label", queued ? "В очередь" : "Отправить");
    if (queued) {
      draft.placeholder = "Уточнение · Enter отправит после ответа";
      $("send").title = "В очередь после ответа · Enter";
    }
    $("authSettings").disabled = !!(state.busy || sending || authWorking);
    if (queued) {
      $("send").disabled = !draft.value.trim() || flight.stopped;
      return;
    }
    $("send").disabled = !!(
      flight ||
      state.busy ||
      (!draft.value.trim() && (!!images.settings() || !state.files?.length)) ||
      loading ||
      !state.current ||
      (!images.settings() &&
        !models.value &&
        !/^\/relay-(models|quota)$/i.test(draft.value.trim()))
    );
  }
  function hold(id, texts) {
    if (texts.length) paused.set(id, [...texts, ...(paused.get(id) || [])]);
  }
  function renderQueue() {
    const box = $("outbox"), id = state.current?.id;
    box.replaceChildren();
    function group(title, list) {
      if (!list?.length) return;
      el(box, "div", "caption", title + " · " + list.length);
      list.forEach((text, index) => {
        const row = el(box, "div", "queued");
        const edit = el(row, "button", "edit", text);
        edit.title = "Вернуть в поле ввода\n" + text;
        const remove = el(row, "button", "remove", "×");
        remove.title = "Убрать сообщение";
        remove.setAttribute("aria-label", remove.title);
        remove.onclick = () => {
          list.splice(index, 1);
          renderQueue();
        };
        edit.onclick = () => {
          list.splice(index, 1);
          if (draft.value) hold(id, [draft.value]);
          draft.value = text;
          renderQueue();
          controls();
          draft.focus();
        };
      });
    }
    if (flight && flight.id === id) group("После ответа", flight.queue);
    group("Не отправлено", paused.get(id));
    box.hidden = !box.childElementCount;
  }
  function submit(text, queue, image) {
    const id = state.current.id;
    const request = crypto.randomUUID();
    flight = { id, request, text, queue };
    sending = true;
    renderQueue();
    controls();
    post("send", {
      text: text.trim() ? text : "Проанализируй вложения.",
      image,
      model: models.value,
      id, request,
    });
  }
  function send() {
    if ($("send").disabled) return;
    const text = draft.value;
    draft.value = "";
    if (flight) {
      flight.queue.push(text);
      renderQueue();
      controls();
    } else submit(text, [], images.settings());
    draft.focus();
  }
  function finish(result) {
    if (!flight || result?.request !== flight.request || result.id !== flight.id) return;
    const { id, text, queue, stopped } = flight;
    flight = undefined;
    const here = id === state.current?.id;
    if (result.ok) {
      images.clear(id);
      if (here && !stopped && !result.pause && !state.busy && !state.files?.length)
        return queue;
    } else if (text.trim()) {
      if (here ? draft.value : drafts.get(id)) queue.unshift(text);
      else if (here) draft.value = text;
      else drafts.set(id, text);
    }
    hold(id, queue);
  }
  let loading = false;
  const withID = (type, data = {}) =>
    post(type, { id: state.current?.id, ...data });
  $("attach").onclick = () => {
    loading = true;
    controls();
    withID("pick");
  };
  $("permission").onclick = () => withID("permission");
  async function addFiles(files) {
    if (loading || state.busy || !state.current) return;
    const id = state.current.id;
    loading = true;
    controls();
    try {
      if (
        files.length > 10 ||
        files.some((f) => f.size > 10485760) ||
        files.reduce((n, f) => n + f.size, 0) > 12582912
      )
        throw Error("До 10 файлов и до 12 МиБ за одно перетаскивание.");
      const encoded = await Promise.all(
        files.map(
          (f) =>
            new Promise((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () =>
                resolve({ name: f.name, data: reader.result.split(",")[1] });
              reader.onerror = () =>
                reject(Error("Не удалось загрузить файл."));
              reader.readAsDataURL(f);
            }),
        ),
      );
      post("attach", { files: encoded, id });
    } catch (e) {
      $("error").hidden = false;
      $("error").textContent = e.message;
      loading = false;
      controls();
    }
  }
  draft.onpaste = (e) => {
    if (e.clipboardData.files.length) {
      e.preventDefault();
      addFiles([...e.clipboardData.files]);
    }
  };
  document.ondragover = (e) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
      $("box").classList.add("drop");
    }
  };
  document.ondragleave = () => $("box").classList.remove("drop");
  document.ondrop = (e) => {
    e.preventDefault();
    $("box").classList.remove("drop");
    if (e.dataTransfer.files.length) addFiles([...e.dataTransfer.files]);
  };
  function extras(t) {
    if (t.names?.length) el(feed, "div", "names", t.names.join(" · "));
    for (const a of t.actions || []) {
      const row = el(feed, "div", "action " + a.status);
      el(
        row,
        "b",
        "",
        { running: "…", ok: "✓", error: "×" }[a.status] + " " + a.name,
      );
      el(row, "span", "", a.subject);
      row.title = a.subject;
      if (a.image) images.render(a.image);
    }
  }
  draft.oninput = controls;
  draft.onkeydown = (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
      e.preventDefault();
      if (!e.repeat) send();
    }
  };
  $("send").onclick = send;
  $("stop").onclick = () => {
    if (flight) {
      flight.stopped = true;
      hold(flight.id, flight.queue.splice(0));
      renderQueue();
      controls();
    }
    post("stop");
    draft.focus();
  };
  const selected = new Map();
  const menus = relayMenus({
    $,
    el,
    post,
    choose(id) {
      models.value = chosen = id;
      selected.set(state.current.id, id);
      menus.update(state);
      renderEffort();
      controls();
      draft.focus();
    },
  });
  $("integrations").onclick = () => post("integrations");
  $("refresh").onclick = () => post("refresh");
  const dot = dotMessages({ $, post, feed, bot });
  const cards = changeCards({ el, feed, post });
  window.addEventListener("message", (e) => {
    const m = e.data;
    if (m.type === "rows") {
      if (m.id === state.current?.id) cards.receive(m);
      return;
    }
    if (m.type === "rewound") {
      cards.reset();
      images.clear(m.id);
      drafts.set(m.id, m.text);
      selected.set(m.id, m.model);
      if (state.current?.id === m.id) {
        chosen = m.model;
        draft.value = m.text;
        draft.focus();
        draft.setSelectionRange(m.text.length, m.text.length);
      }
      return;
    }
    if (m.type === "auth") { authState(m); return; }
    if (m.type === "insert") {
      if (m.id === state.current?.id) {
        draft.value = m.text + " " + draft.value;
        controls();
        draft.focus();
      }
      return;
    }
    if (m.type === "preview") {
      images.receive(m);
      return;
    }
    if (m.type === "channel") {
      dot.status(m.channel);
      return;
    }
    if (m.type === "reset") {
      cards.reset();
      drafts.clear();
      paused.clear();
      flight = undefined;
      sending = false;
      $("outbox").replaceChildren();
      $("outbox").hidden = true;
      selected.clear();
      chosen = undefined;
      state = {};
      draft.value = "";
      feed.replaceChildren();
      $("dotBanner").hidden = true;
      return;
    }
    if (m.type === "focus") {
      draft.focus();
      return;
    }
    if (m.type !== "state") return;
    const prev = state.current,
      c = m.current,
      changed = prev?.id !== c?.id;
    if (changed) {
      cards.reset();
      if (prev && m.chats.some((t) => t.id === prev.id))
        drafts.set(prev.id, draft.value);
      draft.value = drafts.get(c?.id) || "";
      chosen = selected.get(c?.id);
    }
    if (m.pending && !m.pending.direct) {
      chosen = m.pending.model;
      selected.set(c.id, chosen);
    }
    for (const map of [drafts, selected, paused])
      for (const id of map.keys())
        if (!m.chats.some((t) => t.id === id)) map.delete(id);
    const oldScroll = feed.scrollTop;
    const noteChange =
      c?.notes?.at(-1)?.id !== prev?.notes?.at(-1)?.id ||
      c?.notes?.length !== prev?.notes?.length;
    const redraw =
      m.pending?.connectionStatus !== state.pending?.connectionStatus ||
      m.pending?.progress !== state.pending?.progress ||
      c?.turns.some((t, i) => t.delivery?.id !== prev?.turns[i]?.delivery?.id) ||
      JSON.stringify(m.pending?.actions) !==
        JSON.stringify(state.pending?.actions) ||
      noteChange ||
      changed ||
      !!m.pending !== !!state.pending ||
      c?.turns.length !== prev?.turns.length ||
      c?.turns.at(-1)?.turn !== prev?.turns.at(-1)?.turn ||
      !feed.childNodes.length;
    const x = m.integrations || {}, plug = $("integrations");
    plug.disabled = !!m.busy;
    plug.classList.toggle("enabled", !!(x.skills || x.rules || x.mcp));
    plug.title = "Интеграции Cursor\nПравила " + (x.rules ? "вкл." : "выкл.") +
      " · Навыки " + (x.skills ? "вкл." : "выкл.") + " · MCP " + (x.mcp || 0);
    state = m;
    const active = flight;
    const next = finish(m.finished);
    loading = false;
    $("permission").textContent = m.permission === "auto" ? "Auto" : "Manual";
    $("permission").classList.toggle("auto", m.permission === "auto");
    $("files").replaceChildren();
    $("files").hidden = !!m.pending || !m.files?.length;
    m.files?.forEach((f, index) => {
      const b = el($("files"), "button", "file");
      el(b, "span", "name", f.name);
      el(b, "span", "", "×");
      b.title = "Убрать " + f.name + " · " + Math.ceil(f.size / 1024) + " КБ";
      b.onclick = () => withID("remove", { index });
    });
    sending = !!flight && !m.running && !m.pending;
    const model = chosen || c?.model;
    models.value = m.models.includes(model) ? model : "";
    menus.update(m);
    renderEffort();
    images.sync(m);
    if (changed || active !== flight) renderQueue();
    dot.update(m);
    $("balance").textContent =
      m.balance.split("\n")[0].replace("Relay · остаток ", "Осталось ") ||
      "Баланс недоступен";
    $("balance").title = m.balance;
    for (const id of ["error", "info"]) {
      $(id).hidden = !m[id];
      $(id).textContent = m[id];
    }
    if (redraw) {
      images.reset();
      feed.style.paddingBottom = "";
      feed.replaceChildren();
      if (!c?.turns.length && !c?.notes?.length && !m.pending) {
        const empty = el(feed, "div", "empty");
        el(empty, "strong", "", "Relay");
        el(empty, "p", "", "Начните новый чат");
        for (const cmd of ["/relay-models", "/relay-quota"]) {
          const btn = el(empty, "button", "", cmd);
          btn.onclick = () => {
            if (!state.busy && !draft.value.trim() && !images.settings()) {
              draft.value = cmd;
              controls();
              send();
            } else draft.focus();
          };
        }
      }
      const turns = c?.turns || [],
        notes = c?.notes || [];
      const incoming = notes.filter(
        (n) =>
          !n.inside ||
          !(turns[n.at]?.turn === n.inside || m.pending?.turn === n.inside),
      );
      for (const [i, t] of turns.entries()) {
        for (const n of incoming) if (n.at === i) dot.append(n);
        cards.question(c, t);
        extras(t);
        for (const n of notes)
          if (n.inside && n.inside === t.turn) dot.append(n);
        if (t.failed) {
          el(feed, "article", "meta", t.failed);
        } else if (t.interrupted) {
          const issue = typeof t.interrupted === "string" ? t.interrupted : "Ожидание прервано.";
          el(feed, "article", "meta", issue + " Если Dot завершит запрос, ответ появится здесь. Автоповтора нет.");
        } else {
          const item = bot(t);
          if (t.delivery) item.id = "note-" + t.delivery.id;
        }
        cards.summary(c, t);
      }
      for (const n of incoming) if (n.at >= turns.length) dot.append(n);
      if (m.pending) {
        el(feed, "div", "user", m.pending.prompt);
        extras(m.pending);
        for (const n of notes)
          if (n.inside && n.inside === m.pending.turn) dot.append(n);
        el(feed, "article", "meta", m.pending.connectionStatus || m.pending.progress || m.pending.model + " · ожидаю ответ…");
      }
      feed.scrollTop =
        noteChange && !changed && !m.pending ? oldScroll : feed.scrollHeight;
    }
    if (next?.length) submit(next.shift(), next);
    else controls();
    if (!authOpen && (changed || m.error)) draft.focus({ preventScroll: true });
    dot.reveal(m);
  });
  authState({ connected:false, busy:true, open:true });
  post("ready");
})();
