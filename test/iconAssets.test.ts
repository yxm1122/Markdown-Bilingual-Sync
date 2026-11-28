/** Marketplace icon dimensions and portable editable source. */
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
const root = process.cwd();

describe("extension icon assets", () => {
  it("uses a valid 512px square PNG in the extension manifest", () => {
    const manifest = JSON.parse(readFileSync(path.join(root, "package.json"), "utf8"));
    expect(manifest.icon).toBe("media/icon.png");
    const bytes = readFileSync(path.join(root, manifest.icon));
    expect([...bytes.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
    expect(bytes.toString("ascii", 12, 16)).toBe("IHDR");
    expect(bytes.readUInt32BE(16)).toBe(512);
    expect(bytes.readUInt32BE(20)).toBe(512);
    expect(bytes.length).toBeLessThan(100_000);
  });
  it("keeps SVG artwork independent of installed fonts or remote resources", () => {
    const source = readFileSync(path.join(root, "media", "icon.svg"), "utf8");
    expect(source).toContain('viewBox="0 0 512 512"');
    expect(source).toContain("<title");
    expect(source).toContain("<desc");
    expect(source).not.toMatch(/<text\b|<image\b|<script\b|href\s*=/i);
  });
  it("excludes generated reference art from the VSIX", () => {
    const exclusions = readFileSync(path.join(root, ".vscodeignore"), "utf8").split(/\r?\n/);
    expect(exclusions).toContain("dsh-image-gen/**");
  });
});
