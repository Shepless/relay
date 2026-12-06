// The stylesheets that make up Relay's one app.css, in the order they ship.
// Screens' styles: app.css, then every other .css under webview/app outside kit/ (theme.css is shipped first, on its own).
// The kit's styles: kit/kit.css (its tokens), then its parts under kit/styles/ by name (the cascade keeps their
// order: kit/styles/01-…, 02-…), then every other .css under kit/ by name.
const fs = require("fs");
const path = require("path");

/** Every .css file under `dir`, skipping the folders in `skip`. Callers sort the result. */
function cssFiles(dir, skip) {
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (!skip.includes(full)) {
        found.push(...cssFiles(full, skip));
      }
    } else if (entry.name.endsWith(".css")) {
      found.push(full);
    }
  }
  return found;
}

const byPath = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

/** @param {string} root the project folder @returns {{ theme: string, screens: string[], kit: string[] }} */
function styleFiles(root) {
  const app = path.join(root, "webview", "app");
  const kitDir = path.join(app, "kit");
  const theme = path.join(app, "theme.css");
  const first = path.join(app, "app.css");
  const kitFirst = path.join(kitDir, "kit.css");
  const screens = cssFiles(app, [kitDir]).filter((file) => file !== theme && file !== first).sort(byPath);
  const partsDir = path.join(kitDir, "styles");
  const parts = fs.existsSync(partsDir) ? cssFiles(partsDir, []).sort(byPath) : [];
  const kit = cssFiles(kitDir, [partsDir]).filter((file) => file !== kitFirst).sort(byPath);
  return { theme, screens: [first, ...screens], kit: [kitFirst, ...parts, ...kit] };
}

module.exports = { styleFiles };
