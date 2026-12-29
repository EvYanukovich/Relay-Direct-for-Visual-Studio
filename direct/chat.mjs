import { withFiles, multimodal, validate } from "./files.mjs";
import { listenDot, unread, collect } from "./dot.mjs";
import { prices } from "./pricing.mjs";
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
  for (const t of turns.slice(-20).reverse()) {
    left -= Buffer.byteLength(t.prompt) + Buffer.byteLength(t.answer);
    if (left < 0) break;
    list.unshift(
      { role: "user", content: t.prompt },
      { role: "assistant", content: t.answer },
    );
  }
  return list;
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
  constructor(store, emit, notifications = false, resolveConnection = connection) {
    this.connection = resolveConnection;
    this.notifications = notifications;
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
    this.integrations?.reset();
    this.abort?.abort();
    this.disconnect();
  }
  disconnect() {
    this.socket?.dispose();
    this.socket = null;
    this.channel = "off";
  }
  connect(link, enabled) {
    if (!this.notifications || this.disposed || !enabled) {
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
          this.disconnect();
          this.abort?.abort();
          this.jump = null;
          this.chats = [];
          this.integrations?.reset();
          this.key = undefined;
          this.models = [];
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
        if (this.key !== key || !collect(this.chats, events, this.pending))
          return;
        this.state();
        await this.persist();
      },
    });
  }
  resetConnection() {
    this.integrations?.reset();
    this.disconnect();
    this.key = undefined;
    this.jump = null;
    this.chats = [];
    this.models = [];
    this.prices = [];
    this.balance = "";
    this.error = "";
    this.info = "";
    this.images = false;
    this.permission = "manual";
    this.files?.clear();
    this.emit({ type: "reset" });
    this.state();
  }
  async persist() {
    const key = this.key,
      copy = structuredClone(this.chats);
    this.writes = this.writes
      .catch(() => {})
      .then(() => this.store.update(key, copy));
    try {
      await this.writes;
    } catch {
      this.error = "Не удалось сохранить историю на компьютере.";
      this.state();
    }
  }
  async navigate(msg) {
    const first = unread(this.chats).first;
    if (msg.type === "read" || msg.type === "dismiss") {
      const target = msg.type === "dismiss" ? first : this.jump;
      if (!target || target.id !== msg.note || target.chat !== msg.id) return;
      const note = this.chats
        .find((c) => c.id === target.chat)
        ?.notes?.find((n) => n.id === target.id);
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
  state() {
    this.emit({
      type: "state",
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
        title: c.turns[0]?.prompt.slice(0, 70) || "Новый чат",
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
  async refresh(link) {
    const key = "relay.direct." + scope(link);
    if (key !== this.key) {
      this.integrations?.reset();
      this.disconnect();
      this.jump = null;
      this.files?.clear();
      this.permission = "manual";
      this.key = key;
      this.models = [];
      this.prices = [];
      this.balance = "";
      this.info = "";
      const saved = this.store.get(key);
      this.chats = Array.isArray(saved)
        ? structuredClone(saved).filter(
            (t, i) => i === 0 || t.turns.length || t.notes?.length,
          )
        : [];
      if (!this.chats.length) this.chats = [fresh()];
      this.chats[0].tab ??= Date.now();
    }
    const signal = AbortSignal.timeout(12000);
    this.images = false;
    const [list, q] = await Promise.allSettled([
      catalog(link, signal),
      quota(link, signal, (on) => (this.images = on)),
    ]);
    this.balance = q.status === "fulfilled" ? q.value : "Баланс недоступен";
    this.models = [];
    this.prices = [];
    if (list.status === "rejected") throw list.reason;
    this.connect(
      link,
      list.value.routes.some((r) => r.dot && r.available !== false),
    );
    this.prices = prices(list.value);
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
  async handle(msg) {
    if (msg?.type === "stop") {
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
      this.state();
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
      if (msg.type === "new") {
        ensure(
          this.chats.filter((t) => !t.turns.length).length < 10,
          "Закройте одну из пустых вкладок.",
        );
        this.chats.unshift(fresh(c.model));
      } else if (msg.type === "closeOthers") {
        for (const t of this.chats.slice(1)) delete t.tab;
        this.chats = this.chats.filter(
          (t) => t === c || t.turns.length || t.notes?.length,
        );
      } else if (msg.type === "delete" || msg.type === "close") {
        const index = this.chats.findIndex((t) => t.id === msg.id);
        if (index < 0 || (msg.type === "delete" && index !== 0)) return;
        const t = this.chats[index];
        delete t.tab;
        if (!(t.turns.length || t.notes?.length) || msg.type === "delete") {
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
          this.info =
            info === "/relay-models" ? this.models.join("  ·  ") : this.balance;
          this.emit({ type: "clear", id: c.id });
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
        await this.persist();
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
        let reply;
        try {
          const extra = !direct && agent && await this.integrations?.prepare(agent,prompt,files,report,signal);
          if (extra) agent = extra.agent;
          reply = direct
            ? await agent.direct(prompt, direct, signal)
            : await ask(link, model, prompt, signal, {
                effort: this.store.get(this.key + ".efforts")?.[model],
                chat: c.id,
                turn,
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
          if (!actions.some((a) => a.image)) throw e;
          reply =
            "Codex · PNG сохранён\n\n" +
            reason(e) +
            " Проверьте созданное изображение перед повтором.";
        }
        const pos = reply.indexOf("\n\n");
        this.files?.delete(c.id);
        c.turns.push({
          turn,
          direct: !!direct,
          names,
          actions,
          prompt,
          model,
          title: reply.slice(0, pos),
          answer: reply.slice(pos + 2),
        });
        c.model = model;
        while (
          c.turns.length > 1 &&
          (c.turns.length > 80 || JSON.stringify(c.turns).length > 1000000)
        ) {
          c.turns.shift();
          for (const n of c.notes || []) n.at = Math.max(0, n.at - 1);
        }
        this.emit({ type: "clear", id: c.id });
        this.pending = null;
        this.balance = "Обновление баланса…";
        this.state();
        this.balance = await quota(
          link,
          AbortSignal.timeout(4000),
          (on) => (this.images = on),
        ).catch(() => "Баланс недоступен");
      } else return;
      await this.save();
    } catch (e) {
      this.error = reason(e);
      if (this.pending && !this.pending.direct)
        this.error += " Автоповтора нет. Перед повтором проверьте журнал.";
    } finally {
      this.busy = false;
      this.pending = null;
      this.abort = null;
      this.state();
    }
  }
}
