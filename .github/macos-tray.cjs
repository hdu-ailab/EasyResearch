const { app, nativeImage, screen, Tray } = require("electron");
const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const { writeFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const { setTimeout: settle } = require("node:timers/promises");

function template(path) {
  const image = nativeImage.createFromPath(resolve(path));
  assert(!image.isEmpty());
  image.setTemplateImage(true);
  return image;
}

app.whenReady().then(async () => {
  app.dock.hide();
  const display = screen.getPrimaryDisplay();
  const report = {electron: process.versions.electron, scale: display.scaleFactor, captures: {}};
  const current = template("src/desktop/assets/trayTemplate.png");
  const items = {
    Maccy: new Tray(template("Maccy.png")),
    EasyResearch: new Tray(current),
    Rectangle: new Tray(template("Rectangle.png")),
  };
  for (const [label, image] of [
    ["current", current],
    ["smaller", template(".github/test-small.png")],
    ["larger", template(".github/test-large.png")],
    ["original", nativeImage.createFromPath(resolve("src/desktop/assets/tray.png"))],
  ]) {
    items.EasyResearch.setImage(image);
    await settle(1400);
    const bounds = Object.fromEntries(Object.entries(items).map(([k,v]) => [k,v.getBounds()]));
    const x = Math.min(...Object.values(bounds).map(b => b.x));
    const width = display.bounds.width - x;
    const {height, y} = bounds.EasyResearch;
    assert(width > 80 && width <= 800 && y === 0 && height > 0 && height <= 48);
    report.captures[label] = {x, width, height, bounds};
    console.log(label, bounds);
    execFileSync("/usr/sbin/screencapture", ["-x", `-R${x},${y},${width},${height}`, resolve(`evidence/${label}.png`)], {timeout: 10000});
  }
  writeFileSync("evidence/geometry.json", JSON.stringify(report, null, 2));
  for (const item of Object.values(items)) item.destroy();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
