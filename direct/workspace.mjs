import { integrations } from "./integrations.mjs";
import { imageAgent, inspectImage } from "./images.mjs";
import { workspaceTools } from "./tools.mjs";
import { attachment, validate } from "./files.mjs";
import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
export function setupWorkspace(v, chat) {
  chat.files = new Map();
  const folder = () =>
    v.workspace.isTrusted &&
    v.workspace.workspaceFolders?.find((f) => f.uri.scheme === "file");
  const modal = (title, detail, act) =>
    v.window
      .showWarningMessage(title, { modal: true, detail }, act)
      .then((choice) => choice === act);
  chat.integrations = integrations(v, chat, folder);
  chat.hasFolder = () => !!folder();
  chat.tools = (report, ctx) => {
    const root = folder();
    if (!root) return;
    const auto = chat.permission === "auto";
    const approve = async (name, detail) => {
      if (auto && chat.permission === "auto" && name !== "trash") return true;
      return modal(
        "Relay · " + name + " · " + root.name,
        detail,
        name === "shell" ? "Выполнить" : "Разрешить",
      );
    };
    const agent = workspaceTools(v, root, approve, report);
    if (!chat.images || !ctx) return agent;
    return imageAgent(agent, {
      ...ctx,
      getConnection: chat.connection,
      root: root.uri.fsPath,
      valid: () =>
        folder()?.uri.fsPath === root.uri.fsPath &&
        !chat.disposed &&
        chat.images,
      approve,
      report,
    });
  };
  v.workspace.onDidChangeWorkspaceFolders(() => {
    chat.integrations.reset();
    chat.permission = "manual";
    chat.abort?.abort();
    chat.state();
  });
  let loading = false;
  return async (msg) => {
    if (msg.type === "preview" || msg.type === "openImage") {
      const c = chat.chats[0],
        root = folder();
      if (!root || !c || msg.id !== c.id) return true;
      const result = [
        ...c.turns,
        chat.pending?.id === c.id ? chat.pending : null,
      ]
        .flatMap((t) => t?.actions || [])
        .find((a) => a.image?.id === msg.image)?.image;
      if (!result) return true;
      try {
        const { file, url } = await inspectImage(root.uri.fsPath, result);
        if (c !== chat.chats[0]) return true;
        if (msg.type === "openImage")
          await v.commands.executeCommand("vscode.open", v.Uri.file(file));
        else chat.emit({ type: "preview", id: c.id, image: result.id, url });
      } catch {
        chat.emit({
          type: "preview",
          id: c.id,
          image: result.id,
          error: "Файл перемещён или изменился.",
        });
      }
      return true;
    }
    if (!["pick", "attach", "remove", "permission"].includes(msg.type))
      return false;
    const c = chat.chats[0];
    if (!c || msg.id !== c.id || chat.busy || loading) return true;
    loading = true;
    const valid = () => chat.chats[0] === c && !chat.busy && !chat.disposed;
    try {
      chat.error = "";
      if (msg.type === "permission") {
        if (chat.permission === "auto") chat.permission = "manual";
        else {
          const f = folder();
          if (!f) throw Error("Откройте доверенную локальную папку проекта.");
          if (
            (await modal(
              "Включить Auto для Relay в этой сессии?",
              f.uri.fsPath +
                "\n\nДля всех чатов этого окна модели смогут менять файлы и выполнять команды без подтверждения. Команды запускаются с правами вашего пользователя и могут затрагивать файлы вне проекта и сеть. Не включайте Auto для недоверенного кода или вложений. Удаление через корзину запрашивает подтверждение отдельно.",
              "Включить Auto",
            )) &&
            valid() &&
            folder()?.uri.fsPath === f.uri.fsPath
          )
            chat.permission = "auto";
        }
        return true;
      }
      const next = [...(chat.files.get(c.id) || [])];
      if (msg.type === "remove") {
        if (Number.isInteger(msg.index) && msg.index >= 0)
          next.splice(msg.index, 1);
      } else if (msg.type === "pick") {
        const uris = await v.window.showOpenDialog({
          canSelectFiles: true,
          canSelectFolders: false,
          canSelectMany: true,
          openLabel: "Прикрепить к Relay",
          title: "Изображения, текст, код, PDF или DOCX",
        });
        if (!uris) return true;
        if (uris.length + next.length > 10)
          throw Error("Максимум 10 вложений.");
        for (const uri of uris) {
          if (uri.scheme !== "file" || (await stat(uri.fsPath)).size > 10485760)
            throw Error("Выберите локальный файл до 10 МиБ.");
          next.push(
            await attachment(basename(uri.fsPath), await readFile(uri.fsPath)),
          );
          validate(next, chat.images);
        }
      } else {
        if (!Array.isArray(msg.files) || msg.files.length + next.length > 10)
          throw Error("Максимум 10 вложений.");
        for (const f of msg.files) {
          if (
            typeof f.data !== "string" ||
            f.data.length > 13981020 ||
            typeof f.name !== "string"
          )
            throw Error("Недопустимый файл.");
          next.push(await attachment(f.name, Buffer.from(f.data, "base64")));
          validate(next, chat.images);
        }
      }
      if (valid()) chat.files.set(c.id, next);
    } catch (e) {
      if (valid())
        chat.error = e.code ? "Не удалось прочитать файл." : e.message;
    } finally {
      loading = false;
      chat.state();
    }
    return true;
  };
}
