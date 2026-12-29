// Immutable, workspace-local snapshots. Never use the project's index or run Git.
import * as fs from "node:fs/promises";
import { createReadStream, constants } from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { hidden, local } from "./tools.mjs";
import deps from "./vendor.cjs";

const hash = data => createHash("sha256").update(data).digest("hex");
const same = (a, b) => a?.hash === b?.hash && a?.mode === b?.mode;
const ignored = name => hidden(name) || /^(?:\.hg|\.svn|\.gradle|\.next|\.cache|__pycache__|\.pnpm-store|\.yarn|\.venv|\.turbo|\.parcel-cache)$/i.test(name);
const stamp = s => [s.dev, s.ino, s.size, s.ctimeNs, s.mtimeNs, s.mode].join(":");
const absent = e => { if (e.code !== "ENOENT") throw e; return null; };

async function digest(file) {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(file)) h.update(chunk);
  return h.digest("hex");
}

async function pool(items, fn) {
  const queue = items.values();
  let error;
  await Promise.all(Array.from({ length: 8 }, async () => {
    for (const item of queue) {
      if (error) break;
      try { await fn(item); } catch (e) { error = e; }
    }
  }));
  if (error) throw error;
}

function safe(name) {
  return typeof name === "string" && !name.includes("\\") &&
    name.split("/").every(p => p && p !== "." && p !== ".." && !ignored(p));
}

export class Timeline {
  constructor(root, storage, scope, valid = () => true, dirty = () => false) {
    this.root = root;
    this.base = path.join(storage, "timeline", hash(scope + "\0" + root));
    this.valid = valid;
    this.dirty = dirty;
    this.cache = new Map();
    const relative = path.relative(root, this.base);
    if (!path.isAbsolute(relative) && !relative.startsWith(".." + path.sep))
      throw Error("Хранилище истории находится внутри проекта.");
  }
  check() {
    if (!this.valid()) throw Error("Рабочая папка или подключение изменились.");
  }
  blob(id) {
    if (!/^[a-f0-9]{64}$/.test(id)) throw Error("Повреждён идентификатор снимка.");
    return path.join(this.base, id);
  }
  async put(data) {
    const id = hash(data);
    const dest = this.blob(id);
    const handle = await fs.open(dest, "wx", 0o600).catch(e => {
      if (e.code !== "EEXIST") throw e;
    });
    if (!handle) return id;
    try { await handle.writeFile(data); }
    catch (e) {
      await handle.close();
      await fs.unlink(dest).catch(() => {});
      throw e;
    }
    await handle.close();
    return id;
  }
  async read(id) {
    const data = await fs.readFile(this.blob(id));
    if (hash(data) !== id) throw Error("Повреждена локальная копия.");
    return data;
  }
  async scan(signal) {
    this.check();
    await fs.mkdir(this.base, { recursive: true, mode: 0o700 });
    const files = new Map(), dirs = new Set(), paths = [];
    const walk = async dir => {
      this.check();
      signal?.throwIfAborted();
      const folder = dir ? await local(this.root, dir) : this.root;
      for (const e of await fs.readdir(folder, { withFileTypes: true })) {
        if (ignored(e.name) || e.isSymbolicLink()) continue;
        const name = dir ? dir + "/" + e.name : e.name;
        if (!safe(name)) throw Error("Неподдерживаемое имя файла.");
        if (e.isDirectory()) {
          dirs.add(name);
          await walk(name);
        } else if (e.isFile()) paths.push(name);
      }
    };
    await walk("");
    await pool(paths, async name => {
      signal?.throwIfAborted();
      this.check();
      const file = path.join(this.root, name);
      const stat = await fs.lstat(file, { bigint: true });
      if (!stat.isFile() || stat.nlink !== 1n) return;
      const previous = this.cache.get(name);
      if (previous?.stamp === stamp(stat)) {
        files.set(name, previous);
        return;
      }
      const small = stat.size <= 4194304n;
      const data = small ? await fs.readFile(file) : null;
      const id = small ? hash(data) : await digest(file);
      if (stamp(await fs.lstat(file, { bigint: true })) !== stamp(stat))
        throw Error("Файл изменился во время снимка: " + name);
      const entry = { hash: id, size: Number(stat.size), mode: Number(stat.mode & 511n),
        stamp: stamp(stat) };
      if (small) await this.put(data);
      else {
        const dest = this.blob(id);
        if (!await fs.stat(dest).catch(absent)) {
          const temp = path.join(this.base, randomUUID());
          try {
            await fs.copyFile(file, temp, constants.COPYFILE_FICLONE);
            if (await digest(temp) !== id) throw Error("Файл изменился: " + name);
            await fs.rename(temp, dest);
          } finally { await fs.unlink(temp).catch(absent); }
        }
      }
      files.set(name, entry);
    });
    this.cache = files;
    return { files, dirs };
  }

  async diff({ before, after, name }) {
    if (Math.max(before?.size || 0, after?.size || 0) > 4 * 1024 * 1024)
      return { reason: "Большой файл" };
    const [a, b] = await Promise.all([before, after].map(v => v ? this.read(v.hash) : Buffer.alloc(0)));
    if ([a, b].some(v => v.includes(0) || !isUtf8(v))) return { reason: "Двоичный файл" };
    const patch = deps.structuredPatch(name, name, a.toString(), b.toString(), "", "",
      { context: 3, timeout: 350 });
    if (!patch) return { reason: "Слишком много различий для предпросмотра" };
    let plus = 0, minus = 0;
    for (const hunk of patch.hunks) for (const line of hunk.lines) {
      if (line[0] === "+") plus++;
      if (line[0] === "-") minus++;
    }
    return { plus, minus, hunks: patch.hunks };
  }
  async finish(start, turn) {
    const end = await this.scan(), files = [];
    const names = new Set([...start.files.keys(), ...end.files.keys()]);
    const version = v => v ? { hash: v.hash, mode: v.mode, size: v.size } : null;
    let plus = 0, minus = 0;
    for (const name of [...names].sort()) {
      const before = version(start.files.get(name)), after = version(end.files.get(name));
      if (same(before, after)) continue;
      const file = { name, before, after };
      const { plus: added, minus: removed, reason } = await this.diff(file);
      plus += added || 0;
      minus += removed || 0;
      files.push({ ...file, kind: !before ? "A" : !after ? "D" : "M", plus: added, minus: removed, reason });
    }
    const created = [...end.dirs].filter(d => !start.dirs.has(d));
    const removed = [...start.dirs].filter(d => !end.dirs.has(d));
    const id = await this.put(JSON.stringify({ turn, files, created, removed }));
    return { id, plus, minus, count: files.length, rows: files.slice(0, 3).map(row) };
  }
  async record(turn) {
    this.check();
    const data = JSON.parse(await this.read(turn.changes.id));
    if (data.turn !== turn.turn) throw Error("Снимок не относится к этому запросу.");
    return data;
  }
  // Keep the latest scan for fast incremental comparisons and objects referenced by retained chats.
  async prune(chats) {
    const keep = new Set([...this.cache.values()].map(v => v.hash));
    for (const c of chats) for (const t of c.turns) {
      if (!t.changes?.id) continue;
      keep.add(t.changes.id);
      for (const f of (await this.record(t)).files) {
        if (f.before) keep.add(f.before.hash);
        if (f.after) keep.add(f.after.hash);
      }
    }
    const stale = (await fs.readdir(this.base)).filter(id => /^[a-f0-9]{64}$/.test(id) && !keep.has(id));
    await pool(stale, id => fs.unlink(this.blob(id)));
  }

  async plan(turns) {
    const changes = new Map(), created = new Set(), removed = new Set();
    for (const turn of turns) {
      if (!turn.changes?.id) throw Error("Нет полного снимка одного из запросов. Откат не выполнен.");
      const record = await this.record(turn);
      for (const { name, before, after } of record.files) {
        if (!safe(name)) throw Error("Недопустимый путь.");
        const prev = changes.get(name);
        if (prev && !same(prev.after, before))
          throw Error("Между запросами файл менялся отдельно: " + name);
        changes.set(name, { name, before: prev ? prev.before : before, after });
      }
      for (const dir of record.created) if (!removed.delete(dir)) created.add(dir);
      for (const dir of record.removed) if (!created.delete(dir)) removed.add(dir);
    }
    const files = [...changes.values()].filter(f => !same(f.before, f.after));
    return { files, created: [...created], removed: [...removed] };
  }
  async inspect(name, expected) {
    this.check();
    if (!safe(name)) throw Error("Недопустимый путь.");
    const file = await local(this.root, name, true);
    if (this.dirty(file)) throw Error("Сохраните изменения перед откатом: " + name);
    const stat = await fs.lstat(file).catch(absent);
    if (stat && (!stat.isFile() || stat.nlink !== 1)) throw Error("Путь занят: " + name);
    const current = stat && { hash: await digest(file), mode: stat.mode & 511 };
    if (!same(current, expected)) throw Error("Файл изменён после запроса: " + name);
    return file;
  }
  async restore({ files, created, removed }, commit) {
    const applied = [], dirs = [], deletedDirs = [];
    // Check the entire chain before touching any workspace path.
    for (const f of files) {
      await this.inspect(f.name, f.after);
      for (const v of [f.before, f.after]) {
        if (v && await digest(this.blob(v.hash)) !== v.hash)
          throw Error("Повреждена локальная копия: " + f.name);
      }
    }
    for (const dir of [...created, ...removed]) {
      if (!safe(dir)) throw Error("Недопустимый путь.");
      const p = await local(this.root, dir, true);
      const s = await fs.lstat(p).catch(absent);
      if (s && !s.isDirectory()) throw Error("Путь занят: " + dir);
    }
    const set = async (name, from, to) => {
      const file = await this.inspect(name, from);
      if (!to) return fs.unlink(file);
      await fs.mkdir(path.dirname(file), { recursive: true });
      await local(this.root, name, true);
      const temp = path.join(path.dirname(file), ".relay-" + randomUUID());
      try {
        await fs.copyFile(this.blob(to.hash), temp, constants.COPYFILE_EXCL);
        await fs.chmod(temp, to.mode);
        await this.inspect(name, from);
        if (from) await fs.rename(temp, file);
        else await fs.copyFile(temp, file, constants.COPYFILE_EXCL);
      } finally { await fs.unlink(temp).catch(absent); }
    };
    try {
      for (const dir of removed.sort((a,b) => a.length - b.length)) {
        const p = await local(this.root, dir, true);
        if (await fs.mkdir(p, { recursive: true })) dirs.push(p);
      }
      for (const f of files) {
        await set(f.name, f.after, f.before);
        applied.push(f);
      }
      for (const dir of created.sort((a,b) => b.length - a.length)) {
        const p = await local(this.root, dir, true);
        await fs.rmdir(p).then(() => deletedDirs.push(dir)).catch(e => {
          if (!["ENOENT", "ENOTEMPTY", "EEXIST"].includes(e.code)) throw e;
        });
      }
      this.check();
      await commit();
      for (const f of files) this.cache.delete(f.name);
    } catch (e) {
      const failed = [];
      for (const dir of deletedDirs.reverse()) {
        try { await fs.mkdir(await local(this.root, dir, true), { recursive: true }); }
        catch { failed.push(dir); }
      }
      for (const f of applied.reverse()) {
        try { await set(f.name, f.before, f.after); }
        catch { failed.push(f.name); }
      }
      for (const p of dirs.reverse()) await fs.rmdir(p).catch(() => {});
      if (failed.length) throw Error("Не удалось вернуть файлы после ошибки: " + failed.join(", "));
      throw e;
    }
  }
}

export function row({ name, kind, plus, minus, reason }) {
  return { name, kind, plus, minus, reason };
}
