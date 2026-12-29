import { withFiles, multimodal, validate } from "./files.mjs";
import { listenDot, unread, inboxItems, collect, collectJobs } from "./dot.mjs";
import { prices } from "./pricing.mjs";
import { row } from "./timeline.mjs";
import { RelayTransport } from "./transport.mjs";
import { randomUUID } from "node:crypto";
import {
  connection,
  catalog,
  quota,
  ask,
  scope,
  reason,
  ensure,
} from "../relay/relay.mjs";

export function messages(turns, prompt, dot) {
  let left = (dot ? 31990 : 96000) - Buffer.byteLength(prompt);
  ensure(
    left >= 0,
    dot ? "Сократите запрос к Dot до 31 КБ." : "Сократите текст до 96 КБ.",
  );
  const list = [{ role: "user", content: prompt }];
  for (const t of turns.filter(t => !t.interrupted && !t.failed).slice(-20).reverse()) {
    left -= Buffer.byteLength(t.prompt) + Buffer.byteLength(t.answer);
    if (left < 0) break;
    list.unshift(
      { role: "user", content: t.prompt },
      { role: "assistant", content: t.answer },
    );
  }
  return list;
}
function appendTurn(chat, turn) {
  chat.turns.push(turn);
  while (chat.turns.length > 1 &&
         (chat.turns.length > 80 || JSON.stringify(chat.turns).length > 1000000)) {
    chat.turns.shift();
    for (const n of chat.notes || []) n.at = Math.max(0, n.at - 1);
  }
}

const fresh = (model = "auto") => ({
  id: "ses_cursor_" + randomUUID(),
  model,
  tab: Date.now(),
  turns: [],
});
export function parse(text, selected, models) {
  const value = text.trim();
  if (/^\/relay-(quota|models)$/i.test(value))
    return { info: value.toLowerCase() };
  ensure(
    !/^\/relay-/i.test(value),
    "Команды для справки — /relay-models и /relay-quota.",
  );
  let prompt = value,
    model = selected;
  if (/^\/relay(?:\s|$)/i.test(value)) {
    prompt = value.slice(6).trim();
    const word = prompt.split(/\s/, 1)[0].replace(/^relay\//, "");
    if (models.includes(word)) {
      model = word;
      prompt = prompt.slice(prompt.search(/\s|$/)).trim();
    } else
      ensure(
        !/^(?:gpt-|claude-|gemini-|deepseek-|relay\/|dot$|auto$|eco$|max$)/i.test(
          prompt.split(/\s/, 1)[0],
        ),
        "Нет такой модели. Проверьте /relay-models.",
      );
  }
  ensure(models.includes(model), "Выберите доступную модель Relay.");
  ensure(
    prompt && prompt.length <= 64000,
    "Введите вопрос до 64 000 символов.",
  );
  ensure(
    !/rl_[\w-]{32,}|sk-[\w-]{32,}/.test(prompt),
    "Удалите ключи доступа из запроса.",
  );
  return { model, prompt };
}
export class Chat {
  constructor(store, emit, dotEnabled = false, resolveConnection = connection) {
    this.transport = new RelayTransport();
    this.connection = async () => ({ ...await resolveConnection(), transport: this.transport });
    this.dotEnabled = dotEnabled;
    this.notifications = true;
    this.channel = "off";
    this.writes = Promise.resolve();
    this.store = store;
    this.emit = emit;
    this.models = [];
    this.prices = [];
    this.chats = [];
    this.balance = "";
    this.info = "";
    this.error = "";
  }
  dispose() {
    this.disposed = true;
    this.resetHistory?.();
    this.integrations?.reset();
    this.abort?.abort();
    this.transport.close();
    this.disconnect();
  }
  disconnect() {
    this.socket?.dispose();
    this.socket = null;
    this.channel = "off";
  }
  connect(link, enabled) {
    if (!this.dotEnabled || this.disposed || !enabled) {
      this.disconnect();
      return;
    }
    if (this.socket) return;
    const key = this.key;
    this.channel = "connecting";
    this.socket = listenDot(link, {
      check: async () => {
        if (this.key !== key || this.disposed) return false;
        const now = await this.connection().catch(() => null);
        if (this.key !== key || this.disposed) return false;
        if (!now || scope(now) !== scope(link)) {
          this.resetHistory?.();
          this.disconnect();
          this.abort?.abort();
          this.jump = null;
          this.chats = [];
          this.integrations?.reset();
          this.key = undefined;
          this.clearCatalog();
          this.files?.clear();
          this.permission = "manual";
          this.emit({ type: "reset" });
          if (!this.busy) void this.handle({ type: "refresh" });
          return false;
        }
        return true;
      },
      status: (value) => {
        this.channel = value;
        this.emit({ type: "channel", channel: value });
      },
      receive: async (events) => {
        if (this.rewinding) await this.rewinding;
        if (this.key !== key) return;
        const notes = this.notifications && collect(this.chats, events, this.pending, link.key);
        const jobs = collectJobs(this.chats, events, this.pending, this.backup, link.key, this.notifications);
        if (notes || jobs.redraw) this.state();
        if (notes || jobs.save) await this.persist();
      },
    });
  }
  resetConnection() {
    this.transport.close();
    this.lastFinished = undefined;
    this.resetHistory?.();
    this.integrations?.reset();
    this.disconnect();
    this.key = undefined;
    this.jump = null;
    this.chats = [];
    this.clearCatalog();
    this.balance = "";
    this.error = "";
    this.info = "";
    this.images = false;
    this.permission = "manual";
    this.files?.clear();
    this.emit({ type: "reset" });
    this.state();
  }
  async persist(strict = false) {
    const key = this.key,
      copy = structuredClone(this.chats);
    // A restart is equivalent to losing HTTP. Save the fallback in the
    // snapshot only, so a normal response can still replace it atomically.
    if (this.backup) {
      const chat = copy.find(c => c.id === this.pending.id);
      if (chat) appendTurn(chat, structuredClone(this.backup));
    }
    this.writes = this.writes
      .catch(() => {})
      .then(() => this.store.update(key, copy));
    try {
      await this.writes;
    } catch {
      if (strict) throw Error("Не удалось сохранить историю на компьютере.");
      this.error = "Не удалось сохранить историю на компьютере.";
      this.state();
    }
  }
  async navigate(msg) {
    const first = unread(this.chats).first;
    if (msg.type === "read" || msg.type === "dismiss") {
      const target = msg.type === "dismiss" ? first : this.jump;
      if (!target || target.id !== msg.note || target.chat !== msg.id) return;
      const chat = this.chats.find(c => c.id === target.chat);
      const note = chat && inboxItems(chat).find(n => n.id === target.id);
      if (!note) return;
      note.read = true;
      if (this.jump?.id === note.id) this.jump = null;
    } else {
      const item = msg.type === "jump" ? first : { chat: msg.id };
      if (!item) return;
      const index = this.chats.findIndex((t) => t.id === item.chat);
      if (index < 0) return;
      const chosen = this.chats.splice(index, 1)[0];
      chosen.tab ??= Date.now();
      this.chats.unshift(chosen);
      this.jump = msg.type === "jump" ? item : null;
      this.info = "";
      this.error = "";
    }
    this.state();
    await this.persist();
  }
  state(finished) {
    // A hidden webview can miss the final update. Replay the receipt when idle.
    if (finished) this.lastFinished = finished;
    this.emit({
      type: "state",
      finished: finished || (!this.busy ? this.lastFinished : undefined),
      models: this.models,
      prices: this.prices,
      integrations: this.integrations?.status(),
      efforts: this.key ? this.store.get(this.key + ".efforts") || {} : {},
      balance: this.balance,
      info: this.info,
      error: this.error,
      busy: !!this.busy,
      pending: this.pending?.id === this.chats[0]?.id ? this.pending : null,
      running: this.pending?.id,
      channel: this.channel,
      images: !!this.images,
      hasFolder: !!this.hasFolder?.(),
      permission: this.permission || "manual",
      inbox: unread(this.chats),
      jump: this.jump,
      chats: this.chats.map((c) => ({
        id: c.id,
        tab: c.tab,
        hasMessages: !!(c.turns.length || c.notes?.length),
        unread: unread([c]).count,
        title: c.name || c.turns[0]?.prompt.slice(0, 70) || "Новый чат",
      })),
      files: (this.files?.get(this.chats[0]?.id) || []).map((f) => ({
        name: f.name,
        size: f.size,
        image: !!f.url,
      })),
      current: this.chats[0],
    });
  }
  async save() {
    let count = 0;
    const saved = this.chats.filter(
      (t) => !t.turns.length || ++count <= 20 || unread([t]).count,
    );
    while (saved.length > 1 && JSON.stringify(saved).length > 1600000) {
      const index = saved.findLastIndex(
        (t) => !unread([t]).count && t.id !== this.pending?.id,
      );
      if (index <= 0) break;
      saved.splice(index, 1);
    }
    this.chats = saved;
    await this.persist();
  }
  clearCatalog() {
    this.catalog = undefined;
    this.refreshedAt = 0;
    this.models = [];
    this.prices = [];
    this.images = false;
  }
  async refresh(link) {
    const key = "relay.direct." + scope(link);
    if (key !== this.key) {
      this.lastFinished = undefined;
      this.resetHistory?.();
      this.integrations?.reset();
      this.disconnect();
      this.jump = null;
      this.files?.clear();
      this.permission = "manual";
      this.key = key;
      this.clearCatalog();
      this.balance = "";
      this.info = "";
      const saved = this.store.get(key);
      this.chats = Array.isArray(saved)
        ? structuredClone(saved).filter(
            (t, i) => i === 0 || t.name || t.turns.length || t.notes?.length,
          )
        : [];
      if (!this.chats.length) this.chats = [fresh()];
      this.chats[0].tab ??= Date.now();
    }
    const signal = AbortSignal.timeout(30000);
    let images;
    const [list, q] = await Promise.allSettled([
      catalog(link, signal),
      quota(link, signal, (on) => (images = on)),
    ]);
    if (this.key !== key || this.disposed) return;
    this.balance = q.status === "fulfilled" ? q.value : "Баланс недоступен\n" + reason(q.reason);
    if (q.status === "rejected" && q.reason.status === 401) {
      this.clearCatalog();
      this.disconnect();
      throw q.reason;
    }
    if (list.status === "rejected") {
      if ([401, 403].includes(list.reason.status)) {
        this.clearCatalog();
        this.disconnect();
      }
      if (this.models.length) {
        this.info = reason(list.reason) + " Использую предыдущий список моделей.";
        return;
      }
      throw list.reason;
    }
    this.images = images ?? false;
    this.catalog = list.value;
    this.refreshedAt = Date.now();
    this.connect(
      link,
      list.value.routes.some((r) => r.dot && r.available !== false),
    );
    this.prices = prices(this.catalog);
    this.models = [
      ...new Set([
        ...list.value.profiles.map(([id, mode]) => mode),
        ...list.value.routes
          .filter((r) => r.available !== false)
          .map((r) => r.id),
      ]),
    ];
    ensure(this.models.length, "Нет доступных моделей.");
    if (
      !this.chats[0].turns.length &&
      !this.models.includes(this.chats[0].model)
    )
      this.chats[0].model = this.models[0];
  }
  async rewind(c, index, history) {
    const tail = c.turns.slice(index), target = tail[0];
    const plan = await history.plan(tail);
    if (!await this.confirmRollback(target, tail.length, plan)) return;
    if (this.chats[0] !== c || this.disposed) return;
    const rejected = new Set(tail.map(t => t.turn));
    const updated = {
      ...c, turns: c.turns.slice(0, index), model: target.model,
      notes: c.notes?.filter(n => !rejected.has(n.turn || n.inside) && n.seq <= target.noteSeq),
      discarded: [...(c.discarded || []), ...rejected,
        ...(c.notes || []).filter(n => n.seq > target.noteSeq).map(n => n.id)].slice(-1000),
    };
    const commit = async () => {
      if (this.chats[0] !== c) throw Error("Диалог изменился.");
      this.chats[0] = updated;
      try { await this.persist(true); }
      catch (e) { if (this.chats[0] === updated) this.chats[0] = c; throw e; }
    };
    await history.restore(plan, commit);
    this.files?.delete(c.id);
    this.emit({ type: "rewound", id: c.id, text: target.prompt, model: target.model });
    await history.prune(this.chats).catch(() => {});
  }
  async handle(msg) {
    // Acknowledge this submission only once, after persistence and quota refresh.
    // Progress, navigation and incoming Dot events may also emit state updates.
    const finished = msg?.type === "send"
      ? { id: msg.id, request: msg.request, ok: false }
      : undefined;
    if (this.rewinding) {
      if (finished) this.state(finished);
      return;
    }
    if (msg?.type === "stop") {
      if (this.abort) this.stopped = true;
      this.abort?.abort();
      return;
    }
    if (["jump", "read", "dismiss", "select"].includes(msg?.type)) {
      const link = await this.connection().catch(() => null);
      if (!link || this.key !== "relay.direct." + scope(link)) {
        if (!this.busy) await this.handle({ type: "refresh" });
        return;
      }
      return this.navigate(msg);
    }
    if (this.busy) {
      this.state(finished);
      return;
    }
    this.busy = true;
    this.error = "";
    this.info = "";
    try {
      const link = await this.connection();
      if (msg.type === "refresh" || msg.type === "ready") {
        await this.refresh(link);
        return;
      }
      if (this.key !== "relay.direct." + scope(link)) {
        await this.refresh(link);
        ensure(
          false,
          "Подключение изменилось. Проверьте чат и модель. Запрос не отправлен.",
        );
      }
      const c = this.chats[0];
      this.jump = null;
      if (msg.type === "effort") {
        const route = this.prices.find(r => r.id === msg.model);
        ensure(c.id === msg.id && route?.levels?.length &&
          (msg.value === "default" || route.levels.includes(msg.value)), "Обновите список моделей.");
        const key = this.key + ".efforts";
        const prefs = { ...this.store.get(key), [msg.model]: msg.value };
        if (msg.value === "default") delete prefs[msg.model];
        await this.store.update(key, prefs);
        return;
      }
      if (msg.type === "rename" && this.rename && c.id === msg.id) {
        const name = await this.rename(c);
        if (typeof name !== "string" || this.chats[0] !== c) return;
        c.name = name.trim().replace(/\s+/g, " ").slice(0, 100) || undefined;
      } else if (["review", "rows", "rewind"].includes(msg.type)) {
        if (msg.id !== c.id || !msg.turn) return;
        const index = c.turns.findIndex(t => t.turn === msg.turn);
        const t = c.turns[index];
        if (!t?.changes?.id) return;
        try {
          const history = this.history?.();
          if (!history) throw Error("Откройте исходную доверенную папку проекта.");
          if (msg.type === "review") await this.review(history, t, msg.index);
          if (msg.type === "rows") {
            const data = await history.record(t);
            this.emit({ type: "rows", id: c.id, turn: t.turn, rows: data.files.map(row) });
          }
          if (msg.type === "rewind") {
            let unlock;
            this.rewinding = new Promise(resolve => { unlock = resolve; });
            this.state();
            try { await this.rewind(c, index, history); }
            finally { this.rewinding = null; unlock(); }
          }
        } catch (e) { this.error = "История проекта. " + e.message; }
        return;
      } else if (msg.type === "new") {
        ensure(
          this.chats.filter((t) => !t.name && !t.turns.length).length < 10,
          "Закройте одну из пустых вкладок.",
        );
        this.chats.unshift(fresh(c.model));
      } else if (msg.type === "closeOthers") {
        for (const t of this.chats.slice(1)) delete t.tab;
        this.chats = this.chats.filter(
          (t) => t === c || t.name || t.turns.length || t.notes?.length,
        );
      } else if (msg.type === "delete" || msg.type === "close") {
        const index = this.chats.findIndex((t) => t.id === msg.id);
        if (index < 0 || (msg.type === "delete" && index !== 0)) return;
        const t = this.chats[index];
        delete t.tab;
        if (!(t.name || t.turns.length || t.notes?.length) || msg.type === "delete") {
          this.chats.splice(index, 1);
          this.files?.delete(t.id);
        }
        if (t === c) {
          const next = this.chats.findIndex((t) => t.tab != null);
          if (next < 0) this.chats.unshift(fresh(c.model));
          else this.chats.unshift(...this.chats.splice(next, 1));
        }
      } else if (msg.type === "send" && typeof msg.text === "string") {
        ensure(msg.id === c.id, "Выберите текущий чат.");
        const direct = msg.image;
        const { prompt, model, info } = direct
          ? { prompt: msg.text.trim(), model: c.model }
          : parse(msg.text, msg.model, this.models);
        if (direct)
          ensure(
            this.images,
            "У ключа нет доступа к изображениям. Обновите список моделей и баланс.",
          );
        if (info) {
          await this.refresh(link);
          this.info ||=
            info === "/relay-models" ? this.models.join("  ·  ") : this.balance;
          finished.ok = true;
          return;
        }
        const files = this.files?.get(c.id) || [];
        try {
          validate(files, !!direct);
        } catch (e) {
          ensure(false, e.message);
        }
        if (direct)
          ensure(
            files.every((f) => f.url),
            "Для правки прикрепите только изображения.",
          );
        const input = withFiles(files, prompt),
          pics = files.filter((f) => f.url);
        const names = files.map((f) => f.name),
          actions = [];
        this.abort = new AbortController();
        const turn = "msg_" + randomUUID();
        const noteSeq = c.notes?.at(-1)?.seq || 0;
        this.pending = {
          prompt,
          model: direct ? "Codex · PNG" : model,
          id: c.id,
          turn,
          names,
          actions,
          direct: !!direct,
        };
        this.state();
        const signal = AbortSignal.any([
          this.abort.signal,
          AbortSignal.timeout(905000),
        ]);
        let submitted = false;
        const status = value => {
          if (this.pending?.turn !== turn || this.pending.connectionStatus === value) return;
          this.pending.connectionStatus = value;
          this.state();
        };
        link.onRetry = status;
        link.onSend = path => {
          if (path === "/chat/completions") submitted = true;
          status(undefined);
        };
        const report = (action) => {
            if (action.status === "running") actions.push(action);
            else actions[actions.length - 1] = action;
            this.state();
        };
        let agent = this.tools?.(report, { link, chat: c.id, files: pics });
        if (direct)
          ensure(
            agent?.direct,
            "Откройте доверенную папку проекта для сохранения PNG.",
          );
        let history, start, changes;
        try {
          history = this.history?.();
          start = await history?.scan(signal);
        } catch (e) {
          if (signal.aborted) throw e;
          ensure(false, "Не удалось создать снимок проекта. Запрос не отправлен. " + e.message);
        }
        const capture = async () => {
          if (!history) return;
          try { changes = await history.finish(start, turn); }
          catch (e) {
            changes = { unavailable: true };
            this.error = "Не удалось зафиксировать изменения проекта. " + e.message;
          }
        };
        let reply;
        try {
          const extra = !direct && agent && await this.integrations?.prepare(agent,prompt,files,report,signal);
          if (extra) agent = extra.agent;
          reply = direct
            ? await agent.direct(prompt, direct, signal)
            : await ask(link, model, prompt, signal, {
                // Use the same scoped catalog the user selected the model from.
                catalog: this.catalog,
                effort: this.store.get(this.key + ".efforts")?.[model],
                chat: c.id,
                turn,
                beforeDot: async () => {
                  if (!this.dotEnabled) return;
                  signal.throwIfAborted();
                  this.backup = { turn, model, prompt, names, actions, noteSeq, interrupted: true };
                  await this.persist();
                },
                agent,
                media: !!pics.length,
                images: pics.length,
                bytes: pics.reduce((n, f) => n + f.size, 0),
                messages: (dot) => {
                  const enriched = extra ? extra.context(input,dot) : input;
                  const list = messages(c.turns, enriched, dot);
                  list.at(-1).content = multimodal(pics, enriched);
                  return list;
                },
              });
        } catch (e) {
          await capture();
          if (!this.chats.includes(c)) return;
          // A failed first handshake cannot have produced a delayed Dot job.
          // Later tool steps may already have reached the same turn.
          if (this.backup && e.beforeSend && !submitted) {
            this.backup = null;
            await this.persist();
          }
          if (this.backup) {
            const fallback = this.backup;
            this.backup = null;
            if (this.stopped) {
              if (changes) appendTurn(c, { turn, model, prompt, names, actions, noteSeq, changes, failed: reason(e) });
              await this.persist();
              throw e;
            }
            fallback.changes = changes;
            if (fallback.interrupted) fallback.interrupted = reason(e);
            else {
              this.files?.delete(c.id);
              finished.ok = true;
              finished.pause = !!fallback.delivery.failed;
            }
            appendTurn(c, fallback);
            c.model = model;
            this.pending = null;
            await this.save();
            await history?.prune(this.chats).catch(() => {});
            return;
          }
          if (changes) {
            appendTurn(c, { turn, model, prompt, names, actions, noteSeq, changes, failed: reason(e) });
            this.pending = null;
            await this.save();
            await history.prune(this.chats).catch(() => {});
            return;
          }
          if (!actions.some((a) => a.image)) throw e;
          finished.pause = true;
          reply =
            "Codex · PNG сохранён\n\n" +
            reason(e) +
            " Проверьте созданное изображение перед повтором.";
        }
        await capture();
        if (!this.chats.includes(c)) return;
        const pos = reply.indexOf("\n\n");
        this.files?.delete(c.id);
        this.backup = null;
        appendTurn(c, {
          turn,
          noteSeq,
          changes,
          direct: !!direct,
          names,
          actions,
          prompt,
          model,
          title: reply.slice(0, pos),
          answer: reply.slice(pos + 2),
        });
        c.model = model;
        finished.ok = true;
        this.pending = null;
        this.balance = "Обновление баланса…";
        this.state();
        await this.save();
        await history?.prune(this.chats).catch(() => {});
        this.balance = await quota(
          link,
          AbortSignal.timeout(4000),
          (on) => (this.images = on),
        ).catch(e => "Баланс недоступен\n" + reason(e));
        return;
      } else return;
      await this.save();
      if (msg.type === "delete") await this.history?.()?.prune(this.chats).catch(() => {});
    } catch (e) {
      this.error = reason(e);
      if (this.pending && !this.pending.direct && !e.beforeSend)
        this.error += " Автоповтора нет. Перед повтором проверьте журнал.";
    } finally {
      if (finished && (this.stopped || this.error)) finished.pause = true;
      this.busy = false;
      this.stopped = false;
      this.backup = null;
      this.pending = null;
      this.abort = null;
      this.state(finished);
    }
  }
}
