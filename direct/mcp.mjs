import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { bounded, safeName, clean, secret } from "./catalog.mjs";
import deps from "./vendor.cjs";

const object = (x) => x && typeof x === "object" && !Array.isArray(x);
const fingerprint = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
export async function servers(root, home, v) {
  const entries = new Map(),
    warnings = [];
  for (const base of [home, root]) {
    const source = (base === home ? "~/" : "") + ".cursor/mcp.json";
    try {
      const errors = [];
      const config = deps.jsonc.parse(
        await bounded(base, join(base, ".cursor/mcp.json"), 524288),
        errors,
        { allowTrailingComma: true },
      );
      if (errors.length || !object(config?.mcpServers)) throw Error();
      for (const [name, value] of Object.entries(config.mcpServers)) {
        if (!safeName(name) || !object(value)) {
          warnings.push(source);
          continue;
        }
        entries.set(name, {
          name,
          source,
          value,
          disabled: value.disabled === true || value.enabled === false,
          fingerprint: fingerprint([source, value]),
        });
      }
    } catch (e) {
      if (e.code !== "ENOENT") warnings.push(source);
    }
  }
  // Some editor builds publish tools via the language model API.
  try {
    if (v?.lm?.invokeTool && v.LanguageModelToolMCPSource) {
      const native = v.lm.tools.filter(
        (t) =>
          t.source instanceof v.LanguageModelToolMCPSource && safeName(t.name),
      );
      if (native.length)
        entries.set("Cursor (MCP)", {
          name: "Cursor (MCP)",
          source: "API Cursor",
          native,
          fingerprint: fingerprint(
            native.map((t) => [
              t.name,
              t.description,
              t.inputSchema,
              t.source.label,
            ]),
          ),
        });
    }
  } catch {}
  return { entries, warnings };
}
function options(entry, root, home) {
  const { value: c, source } = entry;
  const refs = new Set(),
    privateValues = new Set();
  const expand = (s) => {
    if (typeof s !== "string" || s.includes("\0")) throw Error();
    return s.replace(/\$\{([^}]+)\}/g, (_, key) => {
      if (key === "workspaceFolder") return root;
      if (key === "userHome") return home;
      if (!/^env:[a-z_]\w*$/i.test(key) || !process.env[key.slice(4)])
        throw Error();
      refs.add(key.slice(4));
      const val = process.env[key.slice(4)];
      privateValues.add(val);
      return val;
    });
  };
  function fields(obj) {
    if (obj == null) return {};
    if (!object(obj)) throw Error();
    return Object.fromEntries(
      Object.entries(obj).map(([k, s]) => {
        if (!/^[a-z0-9_-]+$/i.test(k)) throw Error();
        const val = expand(s);
        privateValues.add(val);
        if (/^bearer /i.test(val)) privateValues.add(val.slice(7));
        return [k, val];
      }),
    );
  }
  let detail, transport;
  if (c.command) {
    const command = expand(c.command),
      args = (c.args ?? []).map(expand),
      env = fields(c.env);
    const cwd = c.cwd ? resolve(root, expand(c.cwd)) : root;
    if (!command || c.url || c.envFile) throw Error();
    // Display original command locally, never interpolate environment secrets in UI.
    const preview = JSON.stringify([c.command, ...(c.args || [])]);
    for (const [i, arg] of args.entries()) {
      if (
        /token|secret|password|key|auth/i.test(args[i - 1] || "") ||
        secret(arg)
      )
        privateValues.add(arg);
      if (/^(?:--?)?[\w-]*(?:token|secret|password|key|auth)[\w-]*=/i.test(arg))
        privateValues.add(arg.slice(arg.indexOf("=") + 1));
    }
    if (preview.length > 1800 || /[\u202a-\u202e\u2066-\u2069]/.test(preview))
      throw Error();
    detail =
      "Запуск процесса с правами пользователя в " +
      JSON.stringify(c.cwd || root) +
      "\n" +
      preview +
      "\nПеременные процесса: " +
      (Object.keys(env).join(", ") || "—");
    transport = () =>
      new deps.StdioClientTransport({
        command,
        args,
        cwd,
        env,
        stderr: "ignore",
      });
  } else {
    const url = new URL(expand(c.url)),
      headers = fields(c.headers);
    if (
      Object.keys(headers).some((k) =>
        /^(?:host|content-length|connection|transfer-encoding)$/i.test(k),
      )
    )
      throw Error();
    if (
      url.username ||
      url.password ||
      !(
        url.protocol === "https:" ||
        (url.protocol === "http:" &&
          ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname))
      )
    )
      throw Error();
    for (const val of url.searchParams.values()) privateValues.add(val);
    const useSse =
      c.type === "sse" ||
      c.transport === "sse" ||
      (!c.type && /\/sse\/?$/.test(url.pathname));
    const guarded = (input, init) => {
      if (new URL(input.url || input).origin !== url.origin) throw Error();
      return fetch(input, { ...init, redirect: "error" });
    };
    detail =
      (useSse ? "SSE" : "HTTP") +
      " · " +
      url.origin +
      "\nЗаголовки: " +
      (Object.keys(headers).join(", ") || "—");
    transport = () =>
      new (useSse
        ? deps.SSEClientTransport
        : deps.StreamableHTTPClientTransport)(url, {
        fetch: guarded,
        requestInit: { headers },
      });
  }
  return {
    transport,
    privateValues,
    detail:
      source + "\n" + detail + "\nИз среды: " + ([...refs].join(", ") || "—"),
  };
}
export async function connect(
  entry,
  { root, home, v, approve, valid, closed },
) {
  if (entry.disabled) return;
  const { name, native, value } = entry;
  const opt = native
    ? {
        detail: "Использовать опубликованные редактором MCP-инструменты.",
        privateValues: new Set(),
      }
    : options(entry, root, home);
  if (
    !(await approve(
      "Подключить MCP · " + name + "?",
      opt.detail + "\nСписок инструментов станет доступен моделям Relay.",
      "Подключить",
    )) ||
    !valid()
  )
    return;
  const client = native
    ? null
    : new deps.Client({ name: "relay-direct", version: "1.5.0" });
  let ended = false;
  const close = async () => {
    ended = true;
    await client?.close().catch(() => {});
  };
  const guard = (s) => {
    if (
      typeof s !== "string" ||
      secret(s) ||
      [...opt.privateValues].some((val) => val.length >= 6 && s.includes(val))
    )
      throw Error();
    return s;
  };
  try {
    let list = [];
    if (native) list = native;
    else {
      client.onclose = () => {
        ended = true;
        closed();
      };
      await client.connect(opt.transport(), { timeout: 15000 });
      let cursor;
      do {
        const result = await client.listTools({ cursor }, { timeout: 10000 });
        list.push(...result.tools);
        cursor = result.nextCursor;
        if (!result.tools.length || !valid()) break;
      } while (cursor && list.length < 300);
    }
    const tools = new Map();
    for (const t of list.slice(0, 300)) {
      if (
        !safeName(t.name) ||
        value?.disabledTools?.includes(t.name) ||
        (Array.isArray(value?.enabledTools) &&
          !value.enabledTools.includes(t.name))
      )
        continue;
      try {
        const schema = {
          name: t.name,
          description: clean(t.description),
          inputSchema: t.inputSchema || { type: "object" },
        };
        if (guard(JSON.stringify(schema)).length <= 22000)
          tools.set(t.name, schema);
      } catch {}
    }
    if (!tools.size || ended || !valid()) throw Error();
    return {
      entry,
      tools,
      close,
      async call(tool, args, signal, current) {
        const encoded = guard(JSON.stringify(args));
        if (
          ended ||
          !tools.has(tool) ||
          !object(args) ||
          encoded.length > 3500 ||
          /[\u202a-\u202e\u2066-\u2069]/.test(encoded)
        )
          throw Error();
        if (
          !(await approve(
            "Вызвать MCP · " + name + " / " + tool + "?",
            encoded + "\nТекст результата будет отправлен в Relay.",
            "Вызвать",
          )) ||
          !(await current()) ||
          ended
        )
          throw Error();
        signal.throwIfAborted();
        let result;
        if (native) {
          const cancel = new v.CancellationTokenSource();
          const abort = () => cancel.cancel();
          signal.addEventListener("abort", abort, { once: true });
          try {
            const reply = await v.lm.invokeTool(
              tool,
              { input: args, toolInvocationToken: undefined },
              cancel.token,
            );
            result = reply.content
              .filter((p) => typeof p.value === "string")
              .map((p) => p.value)
              .join("\n");
          } finally {
            signal.removeEventListener("abort", abort);
            cancel.dispose();
          }
        } else {
          const reply = await client.callTool(
            { name: tool, arguments: args },
            undefined,
            { signal, timeout: 60000 },
          );
          if (reply.isError) throw Error();
          result =
            reply.content
              .filter((p) => p.type === "text")
              .map((p) => p.text)
              .join("\n") || JSON.stringify(reply.structuredContent ?? null);
        }
        return guard(result).slice(0, 20000) || "(no text)";
      },
    };
  } catch {
    await close();
    throw Error("MCP unavailable");
  }
}
