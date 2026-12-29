// Read-only listener. The key stays in the extension host, never in URLs or webview messages.
export function listenDot(
  link,
  { receive, status, check },
  Socket = globalThis.WebSocket,
) {
  const url = new URL(link.base + "/dots/ws");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  let socket,
    retry,
    watch,
    closed = false,
    delay = 1000,
    queue = Promise.resolve();
  function dispose() {
    closed = true;
    clearTimeout(retry);
    clearInterval(watch);
    const old = socket;
    socket = null;
    try {
      old?.close();
    } catch {}
  }
  function later(code) {
    if (closed) return;
    status("retry");
    retry = setTimeout(open, code === 4403 || code === 4401 ? 60000 : delay);
    delay = Math.min(60000, delay * 2);
    retry.unref?.();
  }
  function open() {
    if (closed) return;
    let ws,
      ready = false,
      last = Date.now();
    try {
      ws = socket = new Socket(url.href);
    } catch {
      later();
      return;
    }
    const current = () => !closed && ws === socket;
    function lost(code) {
      if (!current()) return;
      socket = null;
      clearInterval(watch);
      try {
        ws.close();
      } catch {}
      later(code);
    }
    watch = setInterval(async () => {
      if (!current()) return;
      if (Date.now() - last > (ready ? 65000 : 15000)) return lost();
      if (!ready) return;
      try {
        if ((await check()) && current()) ws.send('{"type":"ping"}');
      } catch {
        lost();
      }
    }, 20000);
    watch.unref?.();
    ws.onopen = () => {
      if (!current()) return;
      try {
        ws.send(JSON.stringify({ type: "auth", key: link.key }));
      } catch {
        lost();
      }
    };
    ws.onclose = (e) => lost(e.code);
    ws.onerror = () => lost();
    ws.onmessage = ({ data }) => {
      if (!current() || typeof data !== "string") return;
      let evt;
      try {
        evt = JSON.parse(data);
      } catch {
        return;
      }
      last = Date.now();
      if (evt?.type === "ready") {
        ready = true;
        delay = 1000;
        status("live");
      }
      if (!ready) return;
      const batch =
        evt?.type === "ready"
          ? [
              ...(Array.isArray(evt.notifications) ? evt.notifications : []),
              ...(Array.isArray(evt.jobs) ? evt.jobs : []),
            ]
          : evt?.type === "notification" || evt?.type === "job"
            ? [evt]
            : [];
      if (!Array.isArray(batch) || !batch.length) return;
      queue = queue
        .then(async () => {
          if (!closed && (await check()) && !closed) await receive(batch);
        })
        .catch(() => lost());
    };
  }
  open();
  return { dispose };
}

export function inboxItems(chat) {
  return (chat.notes || []).concat(chat.turns.flatMap(t => t.delivery || []));
}

export function unread(chats) {
  let count = 0,
    first;
  for (const c of chats)
    for (const note of inboxItems(c)) {
      if (note.read) continue;
      count++;
      if (!first || note.seq < first.seq)
        first = {
          id: note.id,
          chat: c.id,
          seq: note.seq,
          title: c.name || c.turns[0]?.prompt.slice(0, 55) || "Чат Dot",
        };
    }
  return { count, first };
}
function clean(text, key) {
  if (typeof text !== "string" || text.length > 128000) return "";
  return text.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "").split(key).join("[скрыто]");
}

function progress(e, pending, key) {
  const notice = clean(e.notice, key).slice(0, 500);
  let status;
  if (e.reconnecting)
    status = "Связь с Dot прервалась. Relay сохраняет шаг и ждёт подключения.";
  else if (e.waiting) status = "Dot занят. Жду своей очереди.";
  else if (e.status === "queued") status = "Отправляю сообщение Dot…";
  else if (e.status === "delivered") status = "Сообщение доставлено Dot.";
  else if (e.status === "running")
    status = clean(e.text, key).slice(0, 1000) || "Dot читает сообщение…";
  else return false;
  if (pending.reconnecting && !e.reconnecting)
    status = "Связь с Dot восстановлена. " + status;
  pending.reconnecting = !!e.reconnecting;
  const value = [notice, status].filter(Boolean).join(" ");
  if (pending.progress === value) return false;
  pending.progress = value;
  return true;
}

// Only an interrupted local Dot turn can accept a result. While HTTP is live
// the target is a private backup, never the displayed conversation.
export function collectJobs(chats, events, pending, backup, key, notify) {
  let redraw = false, save = false;
  for (const e of events) {
    if (e?.type !== "job" || e.action || !/^ses_cursor_[\w-]{1,73}$/.test(e.chat) ||
        !/^msg_[\w-]{1,80}$/.test(e.turn)) continue;
    const active = pending?.id === e.chat && pending.turn === e.turn;
    const target = active ? backup : chats.find(c => c.id === e.chat)
      ?.turns.find(t => t.turn === e.turn);
    if (!target?.interrupted) continue;
    if (e.status !== "completed" && e.status !== "failed") {
      if (active && progress(e, pending, key)) redraw = true;
      continue;
    }
    let answer = clean(e.text, key);
    if (e.status === "failed")
      answer = "Dot не смог выполнить запрос. " + (answer || "Попробуйте ещё раз.");
    if (!answer.trim()) continue;
    target.answer = [clean(e.notice, key), answer].filter(Boolean).join("\n\n");
    target.title = "Dot · отложенный ответ";
    target.delivery = { id: target.turn, seq: Date.now(), read: !notify };
    if (e.status === "failed") target.delivery.failed = true;
    delete target.interrupted;
    save = true;
    if (!active) redraw = true;
  }
  return { redraw, save };
}

export function collect(chats, events, pending, key) {
  let added = 0;
  for (const e of events) {
    if (
      e?.type !== "notification" ||
      e.inline_job ||
      !/^ses_cursor_[\w-]{1,73}$/.test(e.chat) ||
      !/^msg_[\w-]{1,80}$/.test(e.turn) ||
      !/^chat_[a-f0-9]{24}_[\w-]{1,34}$/.test(e.message_id) ||
      typeof e.text !== "string" ||
      !e.text.trim() ||
      e.text.length > 128000 ||
      !Number.isSafeInteger(e.created)
    )
      continue;
    const chat = chats.find((c) => c.id === e.chat);
    if (!chat || chat.discarded?.includes(e.turn) || chat.discarded?.includes(e.message_id)) continue;
    const notes = (chat.notes ??= []);
    if (notes.some((n) => n.id === e.message_id)) continue;
    const during = pending?.id === chat.id && pending.turn === e.turn;
    notes.push({
      id: e.message_id,
      turn: e.turn,
      seq: Number.isSafeInteger(e.sequence) ? e.sequence : e.created * 1000,
      text: clean(e.text, key),
      created: e.created,
      read: false,
      at: chat.turns.length,
      inside: during ? e.turn : null,
    });
    notes.sort((a, b) => a.seq - b.seq);
    // The server retains at most 50 notifications per key during its replay window.
    while (notes.length > 100) {
      const idx = notes.findIndex(
        (n) => n.read && n.created < Date.now() / 1000 - 900,
      );
      notes.splice(idx < 0 ? 0 : idx, 1);
    }
    added++;
  }
  return added;
}
