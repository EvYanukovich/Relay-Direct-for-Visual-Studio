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
          ? evt.notifications
          : evt?.type === "notification"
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

export function unread(chats) {
  let count = 0,
    first;
  for (const c of chats)
    for (const note of c.notes || []) {
      if (note.read) continue;
      count++;
      if (!first || note.seq < first.seq)
        first = {
          id: note.id,
          chat: c.id,
          seq: note.seq,
          title: c.turns[0]?.prompt.slice(0, 55) || "Чат Dot",
        };
    }
  return { count, first };
}
export function collect(chats, events, pending) {
  let added = 0;
  for (const e of events) {
    if (
      e?.type !== "notification" ||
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
    if (!chat) continue;
    const notes = (chat.notes ??= []);
    if (notes.some((n) => n.id === e.message_id)) continue;
    const during = pending?.id === chat.id && pending.turn === e.turn;
    notes.push({
      id: e.message_id,
      seq: Number.isSafeInteger(e.sequence) ? e.sequence : e.created * 1000,
      text: e.text,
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
