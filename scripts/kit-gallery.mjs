// Writes the kit's gallery as one page: every piece of webview/app/kit, in every state, in light and dark.
// It is what the owner signs off, and what a new screen is checked against.
//
//   npm run compile-tests && npm run compile && node scripts/kit-gallery.mjs [data.json] [out.html]
//
// With no data file it is filled with a made-up project (kit/sample.ts). A project's own data is read from the
// file given and is never kept in this repository.
import { createRequire } from "node:module";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const require = createRequire(import.meta.url);
const built = path.join(root, "out", "webview-test", "webview", "app", "kit");
const { Gallery } = require(path.join(built, "Gallery.js"));
const { SAMPLE } = require(path.join(built, "sample.js"));
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");

const [dataFile, outFile = path.join(root, "out", "kit-gallery.html")] = process.argv.slice(2);
const data = dataFile ? JSON.parse(fs.readFileSync(dataFile, "utf8")) : SAMPLE;
const css = fs.readFileSync(path.join(root, "dist", "app", "app.css"), "utf8");
const font = fs.readFileSync(path.join(root, "resources", "codicons", "codicon.ttf")).toString("base64");
const icons = fs.readFileSync(path.join(root, "resources", "codicons", "codicon.css"), "utf8").replace(/@font-face\s*\{[^}]*\}/, `@font-face{font-family:"codicon";font-display:block;src:url("data:font/ttf;base64,${font}") format("truetype")}`);

// The editor's own colours, which Relay's are made from: VS Code's default light and dark themes
const LIGHT = `--vscode-foreground:#3b3b3b;--vscode-descriptionForeground:#6a6a6a;--vscode-sideBar-background:#f8f8f8;--vscode-editor-background:#ffffff;--vscode-widget-border:#e5e5e5;--vscode-errorForeground:#c72e2e;--vscode-charts-blue:#1a85ff;--vscode-charts-yellow:#9a6700;--vscode-charts-green:#2e8540;--vscode-input-background:#ffffff;--vscode-input-foreground:#3b3b3b;--vscode-textLink-foreground:#005fb8;--vscode-button-foreground:#ffffff;--kg-page:#f3f3f5;--accent:#5b5bd6;`;
const DARK = `--vscode-foreground:#cccccc;--vscode-descriptionForeground:#9d9d9d;--vscode-sideBar-background:#181818;--vscode-editor-background:#1f1f1f;--vscode-widget-border:#2b2b2b;--vscode-errorForeground:#f85149;--vscode-charts-blue:#3794ff;--vscode-charts-yellow:#cca700;--vscode-charts-green:#89d185;--vscode-input-background:#313131;--vscode-input-foreground:#cccccc;--vscode-textLink-foreground:#4daafc;--vscode-button-foreground:#ffffff;--kg-page:#181818;--accent:#8f8fff;color-scheme:dark;`;

const page = `<title>Relay kit</title>
<meta name="claude:viewport-fit-sides" content="cover">
<style>${icons}</style>
<style>${css}</style>
<style>
:root{${LIGHT}--vscode-font-family:-apple-system,"Segoe UI",system-ui,sans-serif}
@media (prefers-color-scheme: dark){:root:not([data-theme="light"]){${DARK}}}
:root[data-theme="dark"]{${DARK}}
html,body{height:auto;overflow:visible}
body{background:var(--kg-page);color:var(--vscode-foreground);font-family:var(--vscode-font-family);font-size:13px;line-height:1.45;padding-block:28px 60px;padding-left:max(16px,env(safe-area-inset-left,0px));padding-right:max(16px,env(safe-area-inset-right,0px))}
.kg{max-width:1120px;margin:0 auto;display:flex;flex-direction:column;gap:30px}
.kg-top{display:flex;flex-direction:column;gap:8px}
.kg-eyebrow{font-size:11px;font-weight:700;letter-spacing:.09em;text-transform:uppercase;color:var(--vscode-descriptionForeground)}
.kg-top h1{margin:0;font-size:26px;line-height:1.2}
.kg-top p{margin:0;max-width:70ch;color:var(--vscode-descriptionForeground);font-size:14px}
.kg-nav{display:flex;flex-wrap:wrap;gap:6px 14px;font-size:12px;padding-top:4px}
.kg-nav a{color:var(--vscode-textLink-foreground);text-decoration:none}
.kg-piece{display:grid;grid-template-columns:minmax(0,230px) minmax(0,1fr);gap:14px 28px;padding-top:22px;border-top:1px solid var(--vscode-widget-border)}
.kg-say h2{margin:0 0 6px;font-size:17px}
.kg-say p{margin:0;color:var(--vscode-descriptionForeground);font-size:13px}
.kg-show{display:flex;flex-wrap:wrap;gap:22px 28px;align-items:flex-start;min-width:0}
.kg-case{display:flex;flex-direction:column;gap:8px;flex:1 1 420px;min-width:0}
.kg-case.kg-narrow{flex:0 1 330px}
.kg-cap{font-size:11px;color:var(--vscode-descriptionForeground)}
.kg-frame{height:330px;overflow-y:auto;border:1px solid var(--vscode-widget-border);border-radius:9px;background:var(--vscode-editor-background)}
.kg-frame-short{height:auto}
.kg-frame-dialog{position:relative;transform:translateZ(0);overflow:hidden}
.kg-frame-dialog.kg-frame-short{height:80px}
.kg-frame-dialog .k-dialog-back{padding-top:28px}
.kg-scroll{display:flex;flex-direction:column;gap:12px;padding:16px}
@media (max-width:760px){.kg-piece{grid-template-columns:minmax(0,1fr)}.kg-case.kg-narrow{flex-basis:100%}}
</style>
${renderToStaticMarkup(React.createElement(Gallery, { data }))}
`;
fs.mkdirSync(path.dirname(outFile), { recursive: true });
fs.writeFileSync(outFile, page);
console.log(`${outFile} (${Math.round(page.length / 1024)} KB)`);
