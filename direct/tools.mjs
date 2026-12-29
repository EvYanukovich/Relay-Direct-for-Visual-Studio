import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { attachment, credential, sensitive } from "./files.mjs";

const specs = [
  [
    "list",
    "List entries in a relative folder. Defaults to project root.",
    [],
    ["path"],
  ],
  ["glob", "Find files by path glob, e.g. **/*.ts.", ["pattern"]],
  [
    "grep",
    "Search for literal text in project files. Optional glob pattern.",
    ["query"],
    ["pattern"],
  ],
  [
    "read",
    "Read a workspace file, including images, PDF and DOCX. For text, startLine and endLine are 1-based inclusive.",
    ["filePath"],
    ["startLine", "endLine"],
  ],
  [
    "editor",
    "Read selection or cursor position and path of the active editor.",
    [],
  ],
  [
    "diagnostics",
    "Show errors and warnings from Cursor for a relative file or the project.",
    [],
    ["filePath"],
  ],
  ["symbols", "List document symbols in a file.", ["filePath"]],
  [
    "definition",
    "Find symbol definition at 1-based line and column.",
    ["filePath", "line", "column"],
  ],
  [
    "references",
    "Find references at 1-based line and column.",
    ["filePath", "line", "column"],
  ],
  [
    "write",
    "Create a new UTF-8 file. Missing directories are created.",
    ["filePath", "content"],
  ],
  [
    "edit",
    "Read file first. Replace one exact unique match, preserving unrelated content.",
    ["filePath", "oldString", "newString"],
  ],
  [
    "move",
    "Rename or move a file to a new relative path.",
    ["filePath", "destination"],
  ],
  [
    "trash",
    "Move a single workspace file to trash. Always requires explicit approval.",
    ["filePath"],
  ],
  [
    "shell",
    "Run a short noninteractive command at workspace root, using " +
      (process.platform === "win32" ? "Windows PowerShell" : "sh") +
      ". Use file tools for edits. Respect refusals. Timeout 90 seconds.",
    ["command"],
  ],
];
export const definitions = specs.map(
  ([name, description, required, optional = []]) => ({
    type: "function",
    function: {
      name,
      description,
      parameters: {
        type: "object",
        properties: Object.fromEntries(
          [...required, ...optional].map((k) => [
            k,
            {
              type: ["startLine", "endLine", "line", "column"].includes(k)
                ? "integer"
                : "string",
            },
          ]),
        ),
        required,
        additionalProperties: false,
      },
    },
  }),
);
function must(ok, msg = "Недопустимый параметр") {
  if (!ok) throw Error(msg);
}
const omit =
  /^(?:\.git|\.ssh|\.gnupg|\.aws|\.cursor|\.vscode|node_modules|\.venv|\.idea)$/i;
export const hidden = (n) => omit.test(n) || sensitive(n);
function inside(root, target) {
  const rel = path.relative(root, target);
  return (
    !path.isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + path.sep)
  );
}
export async function local(root, name = ".", newFile = false) {
  must(
    typeof name === "string" &&
      name.length > 0 &&
      !path.isAbsolute(name) &&
      !/[<>\x00-\x1f:]/.test(name),
    "Укажите путь в рабочей папке.",
  );
  let target = root;
  for (const part of name.split(/[\\/]+/)) {
    if (!part || part === ".") continue;
    must(
      part !== ".." &&
        !hidden(part) &&
        !/[. ]$/.test(part) &&
        !/^(?:con|nul|aux|prn|com[0-9]|lpt[0-9])(?:[.]|$)/i.test(part),
      "Путь вне проекта или защищён.",
    );
    target = path.join(target, part);
    must(inside(root, target));
    try {
      const stat = await fs.lstat(target);
      must(
        !stat.isSymbolicLink() &&
          (stat.isDirectory() || (stat.isFile() && stat.nlink === 1)),
        "Ссылки и специальные файлы недоступны.",
      );
    } catch (e) {
      if (!newFile || e.code !== "ENOENT") throw e;
    }
  }
  return target;
}
const digest = (text) => createHash("sha256").update(text).digest("hex");
function execShell(command, cwd, signal) {
  return new Promise((resolve, reject) => {
    const win = process.platform === "win32",
      env = { ...process.env };
    for (const k of Object.keys(env))
      if (/(?:KEY|TOKEN|PASSWORD|SECRET|CREDENTIAL|AUTHORIZATION)/i.test(k))
        delete env[k];
    const proc = spawn(
      win
        ? path.join(
            process.env.SystemRoot,
            "System32/WindowsPowerShell/v1.0/powershell.exe",
          )
        : "/bin/sh",
      win
        ? [
            "-NoLogo",
            "-NoProfile",
            "-NonInteractive",
            "-EncodedCommand",
            Buffer.from(
              "[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" + command,
              "utf16le",
            ).toString("base64"),
          ]
        : ["-c", command],
      {
        cwd,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
        detached: !win,
      },
    );
    let text = "",
      stopped = false;
    const data = (s) => {
      if (text.length < 42000) text += s;
    };
    for (const stream of [proc.stdout, proc.stderr])
      stream.setEncoding("utf8").on("data", data);
    const terminate = () => {
      if (!proc.pid || stopped || proc.exitCode !== null) return;
      stopped = true;
      if (win)
        spawn(
          path.join(process.env.SystemRoot, "System32/taskkill.exe"),
          ["/pid", String(proc.pid), "/t", "/f"],
          { windowsHide: true, stdio: "ignore" },
        ).on("error", () => proc.kill());
      else
        try {
          process.kill(-proc.pid, "SIGKILL");
        } catch {
          proc.kill();
        }
    };
    const timer = setTimeout(terminate, 90000);
    signal.addEventListener("abort", terminate, { once: true });
    proc.once("error", reject);
    proc.once("close", (code) => {
      clearTimeout(timer);
      signal.removeEventListener("abort", terminate);
      resolve((stopped ? "Stopped" : "Exit " + code) + "\n" + text);
    });
  });
}
export function workspaceTools(vscode, folder, approve, report) {
  const root = folder.uri.fsPath,
    seen = new Map(),
    uri = (p) => vscode.Uri.file(p);
  const rel = (p) => path.relative(root, p).split(path.sep).join("/");
  const doc = (p) =>
    vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === "file" && d.uri.fsPath === p,
    );
  const check = (signal) => {
    signal.throwIfAborted();
    must(
      vscode.workspace.isTrusted &&
        vscode.workspace.workspaceFolders?.some((f) => f.uri.fsPath === root),
      "Рабочая папка закрыта или не является доверенной.",
    );
  };
  async function files(pattern) {
    must(
      !pattern.includes("..") &&
        !pattern.includes(":") &&
        !pattern.startsWith("/"),
    );
    return vscode.workspace.findFiles(
      new vscode.RelativePattern(folder, pattern),
      "**/{.git,node_modules,.venv,.ssh,.aws,.cursor,.vscode}/**",
      1000,
    );
  }
  async function fileText(p) {
    const st = await fs.stat(p);
    must(st.isFile() && st.size <= 2000000, "Нужен текстовый файл до 2 МБ.");
    const text =
      doc(p)?.getText() ??
      new TextDecoder("utf-8", { fatal: true }).decode(await fs.readFile(p));
    must(
      !text.includes("\0") && !credential.test(text),
      "Двоичный файл или секреты.",
    );
    return text;
  }
  async function run(name, a, signal) {
    check(signal);
    const spec = definitions.find((t) => t.function.name === name)?.function
      .parameters;
    must(
      spec &&
        a &&
        typeof a === "object" &&
        !Array.isArray(a) &&
        spec.required.every((k) => Object.hasOwn(a, k)) &&
        Object.entries(a).every(
          ([k, v]) =>
            Object.hasOwn(spec.properties, k) &&
            (spec.properties[k].type === "integer"
              ? Number.isSafeInteger(v) && v > 0
              : typeof v === "string"),
        ),
    );
    if (name === "shell") {
      must(
        a.command.trim() &&
          !a.command.includes("\0") &&
          a.command.length <= 10000,
      );
      must(
        await approve(name, a.command),
        "Пользователь отклонил команду. Не повторяйте её.",
      );
      check(signal);
      return execShell(a.command, root, signal);
    }
    if (name === "editor") {
      const e = vscode.window.activeTextEditor;
      must(
        e?.document.uri.scheme === "file" &&
          inside(root, e.document.uri.fsPath),
        "Нет активного файла проекта.",
      );
      const file = rel(e.document.uri.fsPath);
      await local(root, file);
      return JSON.stringify({
        file,
        line: e.selection.active.line + 1,
        column: e.selection.active.character + 1,
        selection: e.document.getText(e.selection),
      });
    }
    if (name === "list") {
      const rows = await fs.readdir(await local(root, a.path || "."), {
        withFileTypes: true,
      });
      return rows
        .filter((r) => !hidden(r.name) && !r.isSymbolicLink())
        .map((r) => r.name + (r.isDirectory() ? "/" : ""))
        .sort()
        .join("\n");
    }
    if (name === "glob" || name === "grep") {
      const rows = [],
        items = await files(a.pattern || "**/*");
      if (name === "grep") must(a.query.trim());
      for (const f of items) {
        check(signal);
        const file = rel(f.fsPath);
        try {
          const p = await local(root, file);
          if (name === "glob") rows.push(file);
          else {
            const lines = (await fileText(p)).split(/\r?\n/);
            for (let i = 0; i < lines.length && rows.length < 150; i++)
              if (lines[i].includes(a.query))
                rows.push(file + ":" + (i + 1) + " " + lines[i].slice(0, 320));
          }
        } catch {}
        if (name === "grep" && rows.length >= 150) break;
      }
      return (
        rows.join("\n") +
        (items.length >= 1000 || rows.length >= 150 ? "\n[Result limited]" : "")
      );
    }
    if (name === "diagnostics") {
      const results = [];
      for (const [f, list] of vscode.languages.getDiagnostics()) {
        if (f.scheme !== "file" || !inside(root, f.fsPath)) continue;
        const file = rel(f.fsPath);
        if (a.filePath && a.filePath !== file) continue;
        try {
          await local(root, file);
        } catch {
          continue;
        }
        for (const d of list)
          if (d.severity <= 1)
            results.push(
              file + ":" + (d.range.start.line + 1) + " " + d.message,
            );
      }
      return results.join("\n");
    }
    const p = await local(root, a.filePath, name === "write");
    must(p !== root);
    if (name === "read") {
      if (/\.(png|jpe?g|gif|webp|pdf|docx)$/i.test(p)) {
        must(
          (await fs.stat(p)).size <= 4194304,
          "Размер файла превышает 4 МиБ.",
        );
        const file = await attachment(a.filePath, await fs.readFile(p));
        return file.url ? file : file.text;
      }
      const text = await fileText(p);
      seen.set(p, digest(text));
      return text
        .split(/\r?\n/)
        .slice((a.startLine || 1) - 1, a.endLine)
        .join("\n");
    }
    if (["symbols", "definition", "references"].includes(name)) {
      if (name === "symbols") {
        const rows = await vscode.commands.executeCommand(
          "vscode.executeDocumentSymbolProvider",
          uri(p),
        );
        return JSON.stringify(
          (rows || []).map((r) => ({
            name: r.name,
            line: 1 + (r.range || r.location.range).start.line,
          })),
        );
      }
      const rows = await vscode.commands.executeCommand(
        name === "definition"
          ? "vscode.executeDefinitionProvider"
          : "vscode.executeReferenceProvider",
        uri(p),
        new vscode.Position(a.line - 1, a.column - 1),
      );
      return JSON.stringify(
        (rows || [])
          .filter((r) => inside(root, (r.uri || r.targetUri).fsPath))
          .map((r) => ({
            file: rel((r.uri || r.targetUri).fsPath),
            line: 1 + (r.range || r.targetRange).start.line,
          })),
      );
    }
    if (name === "write") {
      must(
        await approve(name, a.filePath + "\n\n" + a.content),
        "Создание отклонено.",
      );
      check(signal);
      await local(root, a.filePath, true);
      await fs.mkdir(path.dirname(p), { recursive: true });
      await local(root, a.filePath, true);
      await fs.writeFile(p, a.content, { flag: "wx" });
      seen.set(p, digest(a.content));
      return "Created " + a.filePath;
    }
    must((await fs.stat(p)).isFile(), "Нужен файл.");
    must(!doc(p)?.isDirty, "Сначала сохраните изменения в редакторе.");
    if (name === "edit") {
      const text = await fileText(p);
      must(
        seen.get(p) === digest(text),
        "Сначала прочитайте актуальную версию файла.",
      );
      const normalized = (v) =>
        text.includes("\r\n") ? v.replace(/\r?\n/g, "\r\n") : v;
      const old = normalized(a.oldString),
        start = text.indexOf(old);
      must(
        old && start >= 0 && text.indexOf(old, start + 1) < 0,
        "Фрагмент должен совпадать ровно один раз.",
      );
      must(
        await approve(
          name,
          a.filePath + "\n\n− " + a.oldString + "\n\n+ " + a.newString,
        ),
        "Правка отклонена.",
      );
      check(signal);
      await local(root, a.filePath);
      const opened = await vscode.workspace.openTextDocument(uri(p));
      must(!opened.isDirty && opened.getText() === text, "Файл изменился.");
      const edit = new vscode.WorkspaceEdit();
      edit.replace(
        uri(p),
        new vscode.Range(
          opened.positionAt(start),
          opened.positionAt(start + old.length),
        ),
        normalized(a.newString),
      );
      must(
        (await vscode.workspace.applyEdit(edit)) && (await opened.save()),
        "Не удалось сохранить файл.",
      );
      seen.set(p, digest(opened.getText()));
      return "Edited " + a.filePath;
    }
    const dest =
      name === "move" ? await local(root, a.destination, true) : null;
    must(
      await approve(name, a.filePath + (dest ? " → " + a.destination : "")),
      "Операция отклонена.",
    );
    check(signal);
    await local(root, a.filePath);
    must(!doc(p)?.isDirty);
    if (dest) {
      await local(root, a.destination, true);
      await vscode.workspace.fs.rename(uri(p), uri(dest), { overwrite: false });
    } else {
      must(name === "trash");
      await vscode.workspace.fs.delete(uri(p), {
        recursive: false,
        useTrash: true,
      });
    }
    return "Done";
  }
  return {
    definitions,
    async invoke(name, args, signal) {
      const log = {
        name: definitions.some((t) => t.function.name === name)
          ? name
          : "unknown",
        subject: String(
          args?.filePath || args?.path || args?.command || args?.pattern || "",
        ).slice(0, 200),
      };
      if (credential.test(log.subject)) log.subject = "[скрыто]";
      report({ ...log, status: "running" });
      try {
        const output = await run(name, args, signal);
        must(
          !credential.test(typeof output === "string" ? output : ""),
          "Результат содержит ключ доступа.",
        );
        report({ ...log, status: "ok" });
        if (typeof output === "object") return output;
        return output.length > 30000
          ? output.slice(0, 30000) + "\n[Truncated]"
          : output || "(no output)";
      } catch (e) {
        signal.throwIfAborted();
        report({ ...log, status: "error" });
        return (
          "Tool failed. Do not bypass refusals. " +
          (e.code ? String(e.code) : String(e.message).slice(0, 350))
        );
      }
    },
  };
}
