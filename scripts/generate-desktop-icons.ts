#!/usr/bin/env bun
/** Regenerate the favicon and packaging artwork from the approved brand SVGs.
 * Development only: COMPARE_CHROMIUM_PATH=/path/to/chrome bun scripts/generate-desktop-icons.ts
 * Release builds consume the generated resources and do not need a browser.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const output = join(root, "src", "desktop", "assets");
const publicDir = join(root, "src", "webui", "public");
const svg = readFileSync(join(publicDir, "brand", "easyresearch-logo.svg"), "utf8");
const darkSvg = readFileSync(join(publicDir, "brand", "easyresearch-logo-dark.svg"), "utf8");
const browser = await chromium.launch({
  ...(process.env.COMPARE_CHROMIUM_PATH
    ? { executablePath: process.env.COMPARE_CHROMIUM_PATH }
    : { channel: "chrome" }),
  headless: true,
});
try {
  const page = await browser.newPage({ viewport: { width: 1024, height: 1024 }, deviceScaleFactor: 1, colorScheme: "light" });
  // Derive the browser-chrome palette from corresponding approved fills. External
  // SVG documents isolate their clipPath IDs; no inline duplicate enters the app.
  const darkStyle = await page.evaluate(({ light, dark }) => {
    const parse = (source: string) => new DOMParser().parseFromString(source, "image/svg+xml");
    const lightDoc = parse(light), darkDoc = parse(dark);
    const lightParts = [...lightDoc.querySelectorAll("[fill]")];
    const darkParts = [...darkDoc.querySelectorAll("[fill]")];
    if (!lightParts.length || lightParts.length !== darkParts.length) throw new Error("Brand palettes do not match.");
    const colors = new Map<string, string>();
    lightParts.forEach((part, index) => {
      const from = part.getAttribute("fill")!, to = darkParts[index]!.getAttribute("fill")!;
      if (!/^#[0-9a-f]{6}$/i.test(from) || !/^#[0-9a-f]{6}$/i.test(to) ||
          colors.has(from) && colors.get(from) !== to) throw new Error("Brand palette is not a solid-color mapping.");
      colors.set(from, to);
    });
    return `<style>@media (prefers-color-scheme: dark) {${[...colors].map(([from, to]) => `[fill="${from}"] { fill: ${to}; }`).join("")}}</style>`;
  }, { light: svg, dark: darkSvg });
  writeFileSync(join(publicDir, "favicon.svg"), svg.replace("</svg>", `  ${darkStyle}\n</svg>`));
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}svg{display:block;width:100vw;height:100vh}</style>${svg}`,
  );
  const images = new Map<number, Buffer>();
  for (const size of [16, 24, 32, 48, 64, 128, 256, 512, 1024]) {
    await page.setViewportSize({ width: size, height: size });
    images.set(size, await page.screenshot({ omitBackground: true }));
  }
  mkdirSync(output, { recursive: true });
  writeFileSync(join(output, "icon.png"), images.get(1024)!);
  writeFileSync(join(output, "tray.png"), images.get(16)!);
  writeFileSync(join(output, "tray@2x.png"), images.get(32)!);
  await page.setContent(
    `<style>html,body{margin:0;background:transparent}svg{display:block;width:100vw;height:100vh}</style>${darkSvg}`,
  );
  for (const size of [16, 32]) {
    await page.setViewportSize({ width: size, height: size });
    writeFileSync(join(output, size === 16 ? "tray-dark.png" : "tray-dark@2x.png"), await page.screenshot({ omitBackground: true }));
  }

  // AppKit uses only alpha. Keep the approved silhouette, with a larger eye
  // and a tapered belly cutout that remain legible at menu-bar size.
  await page.evaluate(() => {
    const dolphin = document.querySelector("svg")!;
    const body = dolphin.querySelector("#body path")!.getAttribute("d");
    const eye = dolphin.querySelector("circle")!;
    dolphin.setAttribute("viewBox", "34 96 451 328");
    dolphin.innerHTML = `
      <mask id="detail">
        <rect width="512" height="512" fill="white"/>
        <circle cx="${eye.getAttribute("cx")}" cy="${eye.getAttribute("cy")}" r="17" fill="black"/>
        <path d="M118 302 C156 227 272 229 364 270 C265 252 179 250 118 302Z" fill="black"/>
      </mask>
      <path d="${body}" fill="black" mask="url(#detail)"/>`;
  });
  for (const scale of [1, 2]) {
    await page.setViewportSize({ width: 22 * scale, height: 16 * scale });
    const file = scale === 1 ? "trayTemplate.png" : "trayTemplate@2x.png";
    writeFileSync(join(output, file), await page.screenshot({ omitBackground: true }));
  }

  const sizes = [16, 24, 32, 48, 64, 128, 256];
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);
  let offset = header.length;
  sizes.forEach((size, index) => {
    const image = images.get(size)!;
    const entry = 6 + index * 16;
    header[entry] = size === 256 ? 0 : size;
    header[entry + 1] = size === 256 ? 0 : size;
    header.writeUInt16LE(1, entry + 4);
    header.writeUInt16LE(32, entry + 6);
    header.writeUInt32LE(image.length, entry + 8);
    header.writeUInt32LE(offset, entry + 12);
    offset += image.length;
  });
  writeFileSync(join(output, "icon.ico"), Buffer.concat([header, ...sizes.map((size) => images.get(size)!)]));

  const chunks = (
    [
      [16, "icp4"],
      [32, "icp5"],
      [64, "icp6"],
      [128, "ic07"],
      [256, "ic08"],
      [512, "ic09"],
      [1024, "ic10"],
    ] as const
  ).map(([size, type]) => {
    const image = images.get(size)!;
    const header = Buffer.alloc(8);
    header.write(type);
    header.writeUInt32BE(image.length + 8, 4);
    return Buffer.concat([header, image]);
  });
  const icns = Buffer.alloc(8);
  icns.write("icns");
  icns.writeUInt32BE(8 + chunks.reduce((size, chunk) => size + chunk.length, 0), 4);
  writeFileSync(join(output, "icon.icns"), Buffer.concat([icns, ...chunks]));
  console.log(`Approved brand favicon and Desktop artwork generated in ${output}`);
} finally {
  await browser.close();
}
