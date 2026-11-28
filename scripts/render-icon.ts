/**
 * Export the editable icon SVG as a 512px Marketplace PNG with the local browser.
 * Run: npx tsx scripts/render-icon.ts (or use the existing local tsx binary).
 * Only media/icon.png is replaced; the temporary browser profile is removed.
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import * as path from "node:path";
import { pathToFileURL } from "node:url";

const root = process.cwd();
const source = path.join(root, "media", "icon.svg");
const output = path.join(root, "media", "icon.png");
const profile = path.join(root, "tmp", `edge-icon-${process.pid}`);

function browserPath(): string {
  const candidates = [
    process.env.EDGE_PATH,
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "C:/Program Files/Microsoft/Edge/Application/msedge.exe",
    "/usr/bin/microsoft-edge",
    "/usr/bin/chromium",
    "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  ].filter(Boolean) as string[];
  const browser = candidates.find((candidate) => existsSync(candidate));
  if (!browser) throw new Error("Set EDGE_PATH to an installed Chromium browser.");
  return browser;
}

async function main(): Promise<void> {
  const browser = browserPath();
  if (!existsSync(source)) throw new Error("media/icon.svg is missing.");
  await mkdir(path.dirname(profile), { recursive: true });
  const rendered = spawnSync(browser, [
    "--headless=new", "--disable-gpu", "--hide-scrollbars",
    "--force-device-scale-factor=1", "--window-size=512,512",
    `--user-data-dir=${profile}`,
    `--screenshot=${output}`,
    pathToFileURL(source).href,
  ], { windowsHide: true, encoding: "utf8", timeout: 60_000 });
  if (rendered.error || rendered.status !== 0) {
    throw new Error(rendered.error?.message ?? rendered.stderr ?? "Icon export failed.");
  }
  const bytes = await readFile(output);
  if (bytes.length < 24 || bytes.toString("ascii", 1, 4) !== "PNG" ||
      bytes.readUInt32BE(16) !== 512 || bytes.readUInt32BE(20) !== 512) {
    throw new Error("Expected a valid 512x512 icon PNG.");
  }
  console.log(`Exported media/icon.png: 512x512, ${bytes.length} bytes`);
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
}).finally(async () => {
  await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
    .catch(() => { /* Browser shutdown can briefly retain the temporary profile. */ });
});
