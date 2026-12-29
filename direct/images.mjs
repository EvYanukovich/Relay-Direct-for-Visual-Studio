import fs from "node:fs/promises";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { mime, credential } from "./files.mjs";
import { local } from "./tools.mjs";
import { ensure, request, connection, scope } from "../relay/relay.mjs";

const max = 10 * 1024 * 1024,
  quality = ["auto", "low", "medium", "high"];
const hash = (b) => createHash("sha256").update(b).digest("hex");
const png = (b) =>
  mime(b) === "image/png" &&
  b.subarray(-12).toString("hex") === "0000000049454e44ae426082";
const names = ["relay_image_generate", "relay_image_edit"];
const imageTools = names.map((name, i) => ({
  type: "function",
  function: {
    name,
    description:
      (i ? "Edit 1–4 source images" : "Generate one image") +
      " via Codex subscription only when explicitly requested. Save to a NEW project PNG. Never substitute shell, another API, or retry on refusal.",
    parameters: {
      type: "object",
      properties: {
        prompt: {
          type: "string",
          description: "Image description or changes and what to preserve",
        },
        output: {
          type: "string",
          description: "New relative PNG path, e.g. images/hero.png",
        },
        quality: { type: "string", enum: quality },
        ...(i
          ? {
              sources: {
                type: "array",
                items: { type: "string" },
                minItems: 1,
                maxItems: 4,
                description:
                  "Workspace paths or attachment:1 to attachment:4 of the current message (images only).",
              },
            }
          : {}),
      },
      required: i ? ["prompt", "output", "sources"] : ["prompt", "output"],
      additionalProperties: false,
    },
  },
}));
async function safePath(root, file, create) {
  try {
    return await local(root, file, create);
  } catch {
    ensure(
      false,
      "Проверьте относительный путь в проекте. Ссылки и защищённые пути запрещены.",
    );
  }
}
async function destination(root, file) {
  ensure(
    typeof file === "string" && file.length < 512 && /\.png$/i.test(file),
    "Для результата нужен новый файл .png в проекте.",
  );
  const dest = await safePath(root, file, true);
  try {
    await fs.lstat(dest);
    ensure(false, "Файл уже существует. Выберите новое имя PNG.");
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  return dest;
}
async function readSource(root, ref, files, left) {
  let raw;
  if (/^attachment:[1-4]$/.test(ref)) {
    const file = files[Number(ref.at(-1)) - 1];
    ensure(file?.url, "Нет такого изображения среди вложений этого сообщения.");
    raw = Buffer.from(file.url.split(",")[1], "base64");
  } else {
    const p = await safePath(root, ref, false);
    const st = await fs.stat(p).catch(() => null);
    ensure(
      st?.isFile() && st.size <= left,
      "Проверьте исходники. Суммарно допускается до 10 МиБ.",
    );
    raw = await fs.readFile(p);
  }
  const type = mime(raw);
  ensure(
    raw.length <= left &&
      ["image/png", "image/jpeg", "image/webp"].includes(type) &&
      (type !== "image/png" || png(raw)),
    "Нужны PNG, JPEG или WebP суммарно до 10 МиБ.",
  );
  return {
    url: "data:" + type + ";base64," + raw.toString("base64"),
    bytes: raw.length,
  };
}
export async function inspectImage(root, result) {
  const file = await safePath(root, result.path, false),
    st = await fs.stat(file);
  ensure(
    st.isFile() && st.size === result.size && st.size <= 24 * 1024 * 1024,
    "Файл изменился.",
  );
  const raw = await fs.readFile(file);
  ensure(png(raw) && hash(raw) === result.hash, "Изображение изменилось.");
  return { file, url: "data:image/png;base64," + raw.toString("base64") };
}
export function imageAgent(
  agent,
  { root, valid, approve, report, link, chat, files, getConnection = connection },
) {
  const used = new Set();
  async function run(edit, args, signal) {
    const name = names[+edit];
    ensure(valid(), "Откройте доверенную папку проекта.");
    ensure(
      args &&
        typeof args.prompt === "string" &&
        args.prompt.trim() &&
        Buffer.byteLength(args.prompt) <= 24000 &&
        !credential.test(args.prompt),
      "Для Codex нужно описание до 24 000 байт без ключей.",
    );
    const output = args.output,
      refs = edit ? args.sources : [];
    ensure(
      quality.includes(args.quality ?? "auto"),
      "Неизвестный уровень качества.",
    );
    ensure(
      Array.isArray(refs) &&
        (!edit ||
          (refs.length >= 1 &&
            refs.length <= 4 &&
            refs.every((s) => typeof s === "string" && s.trim()))),
      "Нужно от одного до четырёх исходников.",
    );
    const dest = await destination(root, output);
    const fingerprint = hash(JSON.stringify([edit, args.prompt, refs]));
    ensure(
      !used.has(fingerprint),
      "Повторная генерация с тем же описанием остановлена.",
    );
    used.add(fingerprint);
    const body = { prompt: args.prompt, quality: args.quality ?? "auto" };
    if (edit) {
      body.images = [];
      let left = max;
      for (const ref of refs) {
        const src = await readSource(root, ref, files, left);
        left -= src.bytes;
        body.images.push(src.url);
      }
    }
    signal.throwIfAborted();
    const action = { name, subject: output };
    report({ ...action, status: "running" });
    ensure(
      await approve(
        name,
        [
          "Будет использована квота подписки Codex.",
          "Новый PNG · " + output,
          "Качество · " + body.quality,
          edit ? "Исходники · " + refs.join(", ") : "",
          args.prompt,
        ]
          .filter(Boolean)
          .join("\n\n"),
      ),
      "Операция отменена. Запрос изображения не отправлен.",
    );
    signal.throwIfAborted();
    ensure(
      valid() && scope(await getConnection()) === scope(link),
      "Папка или подключение изменились.",
    );
    await destination(root, output);
    const result = await request(
      link,
      edit ? "/images/edits" : "/images/generations",
      signal,
      body,
      chat,
    );
    const encoded = result?.data?.[0]?.b64_json;
    ensure(
      typeof encoded === "string" &&
        encoded.length <= 32 * 1024 * 1024 &&
        /^[\w+/]+={0,2}$/.test(encoded),
      "Не получено готовое изображение.",
    );
    const data = Buffer.from(encoded, "base64");
    ensure(
      png(data) && data.toString("base64") === encoded,
      "Некорректный PNG. Файл не создан.",
    );
    signal.throwIfAborted();
    ensure(valid(), "Рабочая папка изменилась.");
    await destination(root, output);
    try {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      await destination(root, output);
      signal.throwIfAborted();
      await fs.writeFile(dest, data, { flag: "wx" });
    } catch {
      ensure(
        false,
        "Codex ответил, но новый файл не удалось записать. Проверьте путь и права перед повтором.",
      );
    }
    const image = {
      path: output,
      hash: hash(data),
      size: data.length,
      id: randomUUID(),
    };
    report({ ...action, image, status: "ok" });
    return "PNG сохранён в " + output + " (" + data.length + " байт).";
  }
  return {
    definitions: [...agent.definitions, ...imageTools],
    invoke(name, args, signal) {
      return names.includes(name)
        ? run(name === names[1], args, signal)
        : agent.invoke(name, args, signal);
    },
    async direct(prompt, options, signal) {
      const sources = files.map((_, i) => "attachment:" + (i + 1));
      if (options.source?.trim()) sources.unshift(options.source.trim());
      const output =
        options.output?.trim() ||
        "images/relay-" + randomUUID().slice(0, 12) + ".png";
      const text = await run(
        !!sources.length,
        { prompt, output, sources, quality: options.quality },
        signal,
      );
      return (
        "Codex · " +
        (sources.length ? "Редактирование" : "Генерация") +
        "\n\n" +
        text
      );
    },
  };
}
