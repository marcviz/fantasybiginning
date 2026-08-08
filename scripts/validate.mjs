import { access, readFile } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const requiredFiles = [
  "manifest.json",
  "background.js",
  "dashboard.html",
  "dashboard.css",
  "dashboard.js",
  "lib/mlb.js",
  "lib/engine.js",
  "README.md"
];

for (const relativePath of requiredFiles) {
  await access(path.join(root, relativePath), constants.R_OK);
}

const manifest = JSON.parse(await readFile(path.join(root, "manifest.json"), "utf8"));
const background = await readFile(path.join(root, "background.js"), "utf8");

if (manifest.manifest_version !== 3) {
  throw new Error("The extension must use Manifest V3.");
}

if (manifest.side_panel?.default_path !== "dashboard.html") {
  throw new Error("The side panel must point to dashboard.html.");
}

if (!manifest.host_permissions?.includes("https://statsapi.mlb.com/*")) {
  throw new Error("The MLB Stats API host permission is missing.");
}

if (!background.includes("NAVIGATE_PLAYER_TAB") || !background.includes('url: "about:blank"')) {
  throw new Error("The single-player navigation controller is missing.");
}

if (background.includes("FOCUS_VIDEO_TAB")) {
  throw new Error("Legacy multi-tab switching is still present.");
}

console.log(`Validated ${requiredFiles.length} extension files and manifest v${manifest.version}.`);
