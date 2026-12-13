const { app, nativeImage, Tray, screen } = require("electron");
const { execFileSync } = require("node:child_process");
const { resolve } = require("node:path");
const { writeFileSync } = require("node:fs");
const assert = require("node:assert/strict");
const { setTimeout: settle } = require("node:timers/promises");

app.whenReady().then(async () => {
  app.dock.hide();
  const report = { electron: process.versions.electron, displayScale: screen.getPrimaryDisplay().scaleFactor };
  const old = nativeImage.createFromPath(resolve("src/desktop/assets/tray.png"));
  const icon = nativeImage.createFromPath(resolve("evidence/trayTemplate.png"));
  assert(!icon.isEmpty());
  icon.setTemplateImage(true);
  report.template = icon.isTemplateImage();
  report.size = icon.getSize();
  report.scales = icon.getScaleFactors();
  console.log(report);
  assert(report.template);
  assert.deepEqual(report.size, {width: 22, height: 16});
  assert(report.scales.includes(1) && report.scales.includes(2));
  const items = {before: new Tray(old), after: new Tray(icon)};
  await settle(1500);
  for (const [name, item] of Object.entries(items)) {
    const {x, y, width, height} = report[name] = item.getBounds();
    console.log(name, report[name]);
    assert(width > 0 && width < 80 && height > 0 && height < 80);
    try {
      execFileSync("/usr/sbin/screencapture", ["-x", `-R${x},${y},${width},${height}`, resolve(`evidence/${name}.png`)], {timeout: 10000});
    } catch {
      console.warn("Screen capture unavailable for", name);
    }
  }
  writeFileSync("evidence/geometry.json", JSON.stringify(report, null, 2));
  assert(report.after.width > report.before.width);
  for (const item of Object.values(items)) item.destroy();
  app.exit(0);
}).catch(error => { console.error(error); app.exit(1); });
