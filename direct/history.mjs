import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { Timeline, row } from "./timeline.mjs";

export function setupHistory(v, context, chat) {
  const root = () => v.workspace.isTrusted &&
    v.workspace.workspaceFolders?.find(f => f.uri.scheme === "file")?.uri.fsPath;
  const storage = context.storageUri?.scheme === "file" && context.storageUri.fsPath;
  const panels = new Set();
  let timeline;
  const reset = () => {
    timeline = undefined;
    for (const p of panels) p.dispose();
    panels.clear();
  };
  context.subscriptions.push({ dispose: reset }, v.workspace.onDidChangeWorkspaceFolders(reset));
  chat.resetHistory = reset;
  chat.history = () => {
    const dir = root(), key = chat.key;
    if (!dir || !storage || !key) return;
    if (!timeline?.valid()) {
      const current = new Timeline(dir, storage, key,
        () => timeline === current && chat.key === key && root() === dir && !chat.disposed,
        file => v.workspace.textDocuments.some(d =>
          d.isDirty && d.uri.scheme === "file" && !path.relative(file, d.uri.fsPath)));
      timeline = current;
    }
    return timeline;
  };
  chat.rename = c => v.window.showInputBox({
    title: "Переименовать чат", prompt: "Оставьте поле пустым для автоматического названия",
    value: c.name || c.turns[0]?.prompt.slice(0, 70).replace(/\s+/g, " ") || "",
    validateInput: s => s.trim().length > 100 ? "Не более 100 символов" : undefined,
  });
  chat.confirmRollback = async (target, count, plan) => {
    const samples = plan.files.slice(0, 8).map(f =>
      (!f.before ? "Удалить · " : !f.after ? "Вернуть · " : "Изменить · ") + f.name);
    if (plan.files.length > samples.length) samples.push("Ещё файлов · " + (plan.files.length - samples.length));
    const detail = [
      "«" + target.prompt.slice(0, 110) + "»",
      "Запросов к отмене · " + count + ". Выбранный вопрос и вся переписка после него исчезнут из чата. Вопрос заменит черновик. Вложения потребуется добавить заново.",
      "Файлов к восстановлению: " + plan.files.length,
      ...samples,
    ].join("\n");
    return await v.window.showWarningMessage("Вернуться к состоянию перед запросом?",
      { modal: true, detail }, "Откатить") === "Откатить";
  };
  chat.review = async (history, t, index) => {
    const { files } = await history.record(t);
    history.check();
    const media = v.Uri.joinPath(context.extensionUri, "media");
    const panel = v.window.createWebviewPanel("relayDirect.changes", "Изменения · " +
      t.prompt.replace(/\s+/g, " ").slice(0, 45), v.ViewColumn.Active,
      { enableScripts: true, localResourceRoots: [media] });
    panels.add(panel);
    panel.onDidDispose(() => panels.delete(panel));
    const web = panel.webview;
    web.onDidReceiveMessage(async m => {
      if (!panels.has(panel) || !history.valid()) return;
      if (m?.type === "ready") {
        await web.postMessage({ type: "summary", files: files.map(row), prompt: t.prompt.slice(0, 250),
          plus: t.changes.plus, minus: t.changes.minus, index });
      } else if (m?.type === "diff" && Number.isInteger(m.index) && files[m.index]) {
        const f = files[m.index];
        const diff = await history.diff(f).catch(() => ({ reason: "Не удалось открыть снимок" }));
        if (history.valid() && panels.has(panel))
          await web.postMessage({ type: "diff", index: m.index, ...diff,
            before: f.before?.size, after: f.after?.size,
            mode: f.before && f.after && f.before.mode !== f.after.mode ?
              f.before.mode.toString(8) + " → " + f.after.mode.toString(8) : "" });
      }
    });
    web.html = readFileSync(path.join(context.extensionUri.fsPath, "media", "review.html"), "utf8")
      .replaceAll("%SOURCE%", web.cspSource)
      .replaceAll("%NONCE%", randomBytes(24).toString("base64"))
      .replaceAll("%MEDIA%", web.asWebviewUri(media).toString());
  };
}
