import { lstat, open, readdir, realpath } from "node:fs/promises";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import { credential } from "./files.mjs";
import deps from "./vendor.cjs";

export const secret = (s) =>
  credential.test(s) ||
  /(?:\bBearer\s+[a-z0-9._~+/-]{12,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]{15,}|(?:api[_-]?key|password|access_token)["']?\s*[:=]\s*["']?[\w-]{16,})/i.test(
    s,
  );
export const safeName = (s) =>
  typeof s === "string" && /^[\p{L}\d_.-]{1,100}$/u.test(s) && !secret(s);
export const clean = (s) =>
  String(s || "")
    .replace(/[\x00-\x1f\u202a-\u202e\u2066-\u2069]/g, " ")
    .trim()
    .slice(0, 240);
export function inside(root, path) {
  const part = relative(root, path);
  return (
    !part.startsWith(".." + sep) &&
    part !== ".." &&
    resolve(root, part) === resolve(path) &&
    !/^(?:[\\/]|[a-z]:)/i.test(part)
  );
}
async function check(root, path) {
  if (
    !inside(root, path) ||
    !inside(await realpath(root), await realpath(path))
  )
    throw Error("path");
  const st = await lstat(path);
  if (st.isSymbolicLink()) throw Error("link");
  return st;
}
export async function bounded(root, path, max = 98304) {
  const st = await check(root, path);
  if (!st.isFile() || st.size > max) throw Error("file");
  const f = await open(path, "r");
  try {
    const buffer = Buffer.alloc(max + 1);
    const { bytesRead } = await f.read(buffer);
    if (bytesRead > max || bytesRead !== st.size) throw Error("size");
    return buffer
      .toString("utf8", 0, bytesRead)
      .replace(/^\uFEFF/, "")
      .replace(/\r\n/g, "\n");
  } finally {
    await f.close();
  }
}

function globs(value) {
  return [value]
    .flat()
    .filter((x) => typeof x === "string")
    .flatMap((s) => {
      let n = 0,
        part = "",
        result = [];
      for (const c of s) {
        if (c === "{" || c === "[") n++;
        if (c === "}" || c === "]") n--;
        if (c === "," && n === 0) {
          result.push(part);
          part = "";
        } else part += c;
      }
      return [...result, part]
        .map((s) => s.trim())
        .filter((x) => x && x.length <= 256);
    })
    .slice(0, 30);
}
export async function discover(
  root,
  home,
  { skills = true, rules = true } = {},
) {
  const items = new Map(),
    warnings = [];
  const warn = (p, e) => {
    if (e?.code !== "ENOENT" && warnings.length < 20)
      warnings.push(clean(basename(p)));
  };
  async function add(base, path, kind, defaults = {}) {
    try {
      const raw = await bounded(base, path);
      if (secret(raw) || raw.includes("\0")) throw Error("sensitive");
      const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*(?:\n|$)/.exec(raw);
      const data = header
        ? deps.yaml.load(
            header[1].replace(
              /^globs:[ \t]*([*!][^\n]*)$/m,
              (_, s) => "globs: " + JSON.stringify(s),
            ),
            { schema: deps.yaml.JSON_SCHEMA, maxAliasCount: 0 },
          ) || {}
        : {};
      const fallback =
        kind === "skill"
          ? basename(dirname(path))
          : basename(path).replace(/\.mdc?$/i, "");
      const name = data.name || defaults.name || fallback;
      if (!safeName(name) || !raw.trim()) throw Error("name");
      const id = (kind === "skill" ? "/" : "@") + name;
      if (items.has(id)) return;
      const body = raw.slice(header?.[0].length || 0).trim();
      const description =
        typeof data.description === "string" ? clean(data.description) : "";
      const patterns = globs(data.globs);
      const always =
        kind === "rule" && (data.alwaysApply === true || defaults.always);
      const manual =
        kind === "skill"
          ? data["disable-model-invocation"] === true
          : !always && !description && !patterns.length;
      if (body)
        items.set(id, {
          id,
          kind,
          description,
          patterns,
          manual,
          always,
          body,
          source:
            (base === home ? "~/" : "") +
            relative(base, path).split(sep).join("/"),
        });
    } catch (e) {
      warn(path, e);
    }
  }
  let remaining = 600;
  async function walk(base, path, kind, depth = 0) {
    if (depth > 5 || remaining-- <= 0 || items.size >= 250) return;
    try {
      if (!(await check(base, path)).isDirectory()) return;
      const entries = await readdir(path, { withFileTypes: true });
      if (
        kind === "skill" &&
        entries.some((e) => e.isFile() && e.name === "SKILL.md")
      )
        return add(base, join(path, "SKILL.md"), kind);
      for (const entry of entries
        .sort((a, b) => a.name.localeCompare(b.name))
        .slice(0, 300)) {
        if (
          entry.isSymbolicLink() ||
          entry.name.startsWith(".") ||
          entry.name === "node_modules"
        )
          continue;
        const p = join(path, entry.name);
        if (entry.isDirectory()) await walk(base, p, kind, depth + 1);
        else if (kind === "rule" && /\.mdc?$/i.test(entry.name))
          await add(base, p, kind);
      }
    } catch (e) {
      warn(path, e);
    }
  }
  for (const base of [root, home]) {
    if (rules) {
      await walk(base, join(base, ".cursor/rules"), "rule");
      await add(base, join(base, ".cursorrules"), "rule", {
        name: "cursorrules",
        always: true,
      });
      if (base === root)
        await add(base, join(base, "AGENTS.md"), "rule", {
          name: "AGENTS",
          always: true,
        });
    }
    if (skills)
      for (const d of [
        ".cursor/skills",
        ".agents/skills",
        ".claude/skills",
        ".codex/skills",
        ...(base === home ? [".cursor/skills-cursor"] : []),
      ])
        await walk(base, join(base, d), "skill");
  }
  return { items: [...items.values()], warnings };
}
export function applies(item, files) {
  if (item.always) return true;
  if (!item.patterns.length) return false;
  try {
    const options = { dot: true, nonegate: true, noext: true };
    const matches = (f, g) =>
      deps.match.isMatch(g.includes("/") ? f : basename(f), g, options);
    const positive = item.patterns.filter((g) => !g.startsWith("!")),
      negative = item.patterns
        .filter((g) => g.startsWith("!"))
        .map((g) => g.slice(1));
    return files.some(
      (f) =>
        positive.some((g) => matches(f, g)) &&
        !negative.some((g) => matches(f, g)),
    );
  } catch {
    return false;
  }
}
