// npm install --prefix <tools> --ignore-scripts @vscode/vsce@3.9.2 markdown-it@14.4.0
// node build-direct.mjs <tools> <output-directory>
import {
  mkdtempSync,
  readFileSync,
  writeFileSync,
  cpSync,
  mkdirSync,
  copyFileSync,
} from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
const dir = dirname(fileURLToPath(import.meta.url));
const lib = resolve(process.argv[2], "node_modules"),
  out = resolve(process.argv[3]);
const stage = mkdtempSync(join(tmpdir(), "relay-direct-build-"));
mkdirSync(out, { recursive: true });
cpSync(join(dir, "direct"), stage, { recursive: true });
copyFileSync(join(dir, "relay/relay.mjs"), join(stage, "relay.mjs"));
for (const name of [
  "integrations.mjs",
  "chat.mjs",
  "images.mjs",
  "auth.mjs",
  "extension.cjs",
]) {
  const file = join(stage, name);
  writeFileSync(
    file,
    readFileSync(file, "utf8").replace("../relay/relay.mjs", "./relay.mjs"),
  );
}
copyFileSync(
  join(lib, "markdown-it/dist/markdown-it.min.js"),
  join(stage, "media/markdown-it.min.js"),
);
copyFileSync(
  join(lib, "markdown-it/LICENSE"),
  join(stage, "markdown-it-LICENSE.txt"),
);
const vendor = join(stage, "vendor");
mkdirSync(vendor);
copyFileSync(join(lib, "fflate/esm/browser.js"), join(vendor, "zip.mjs"));
copyFileSync(join(lib, "unpdf/dist/pdfjs.mjs"), join(vendor, "pdfjs.mjs"));
writeFileSync(
  join(vendor, "index.mjs"),
  readFileSync(join(lib, "unpdf/dist/index.mjs"), "utf8").replaceAll(
    '"unpdf/pdfjs"',
    '"./pdfjs.mjs"',
  ),
);
for (const pkg of ["unpdf", "fflate"])
  copyFileSync(join(lib, pkg, "LICENSE"), join(vendor, pkg + "-LICENSE.txt"));
const { buildSync } = await import("esbuild");
const result = buildSync({
  absWorkingDir: dir,
  entryPoints: ["direct/vendor.cjs"],
  outfile: join(stage, "vendor.cjs"),
  platform: "node",
  target: "node20",
  bundle: true,
  alias: { "jsonc-parser": "jsonc-parser/lib/esm/main.js" },
  format: "cjs",
  metafile: true,
});
const { existsSync, readdirSync } = await import("node:fs");
const notices = new Map();
for (const file of Object.keys(result.metafile.inputs)) {
  let path = dirname(resolve(dir, file));
  while (path !== dir && path !== dirname(path)) {
    if (existsSync(join(path, "package.json"))) {
      const license = readdirSync(path).find((n) =>
        /^licen[sc]e(\.txt|\.md)?$/i.test(n),
      );
      if (license) {
        notices.set(path, readFileSync(join(path, license), "utf8"));
        break;
      }
    }
    path = dirname(path);
  }
}
writeFileSync(
  join(stage, "third-party.txt"),
  [...notices]
    .map(
      ([p, l]) =>
        JSON.parse(readFileSync(join(p, "package.json"))).name + "\n" + l,
    )
    .join("\n\n"),
);
// Load the staged extension without development node_modules before packaging.
const { pathToFileURL } = await import("node:url");
await import(pathToFileURL(join(stage,"workspace.mjs")).href);
const vsix = join(
  out,
  "Relay-Direct-" +
    JSON.parse(readFileSync(join(stage, "package.json"))).version +
    ".vsix",
);
const run = spawnSync(
  process.execPath,
  [
    join(lib, "@vscode/vsce/vsce"),
    "package",
    "--no-dependencies",
    "--allow-missing-repository",
    "--skip-license",
    "--out",
    vsix,
  ],
  { cwd: stage, stdio: "inherit" },
);
if (run.error) throw run.error;
process.exitCode = run.status ?? 1;
