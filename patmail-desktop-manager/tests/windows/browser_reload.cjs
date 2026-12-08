// Validate a directory switch and runtime.reload in an isolated Chromium user-data directory.
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const playwrightEntry = process.env.PATMAIL_PLAYWRIGHT_ENTRY
  || path.resolve(__dirname, "../../../patmail-extension/node_modules/playwright");
const { chromium } = require(playwrightEntry);

async function fixture(directory, version) {
  await fs.mkdir(directory);
  await fs.writeFile(path.join(directory, "manifest.json"), JSON.stringify({
    manifest_version: 3, name: "Patmail OTA test fixture", version,
    background: {service_worker: "worker.js"}, permissions: ["storage"],
  }));
  await fs.writeFile(path.join(directory, "worker.js"), `
    void chrome.storage.local.set({runtimeVersion: chrome.runtime.getManifest().version});
    chrome.runtime.onMessage.addListener((request, _sender, answer) => {
      if (request === "reload") {
        answer({version: chrome.runtime.getManifest().version});
        setTimeout(() => chrome.runtime.reload(), 50);
        return;
      }
      if (request === "health") answer({version: chrome.runtime.getManifest().version, ready: true});
    });
  `);
  await fs.writeFile(path.join(directory, "test.html"), "<!doctype html><title>Health fixture</title>");
}

async function waitForHealth(context, extensionId, version) {
  let page = await context.newPage();
  let detail = "no response";
  const deadline = Date.now() + 9000;
  try {
    while (Date.now() < deadline) {
      try {
        if (page.isClosed()) page = await context.newPage();
        await page.goto(`chrome-extension://${extensionId}/test.html`, {timeout: 2000});
        const health = await page.evaluate(() => chrome.runtime.sendMessage("health"));
        detail = JSON.stringify(health);
        if (health?.ready === true && health.version === version) return;
      } catch (error) {
        detail = error.message.split("\n")[0];
        // The runtime briefly disconnects while Chromium reloads an unpacked extension.
      }
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    throw new Error(`The worker did not return healthy version ${version}: ${detail}`);
  } finally {
    await page.close();
  }
}

async function main() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "patmail-isolated-browser-"));
  const live = path.join(root, "extension");
  const staging = path.join(root, "staged");
  const backup = path.join(root, "previous");
  let context;
  const startBrowser = () => chromium.launchPersistentContext(path.join(root, "profile"), {
    channel: "chromium", headless: true, ignoreDefaultArgs: ["--disable-extensions"],
    args: [`--disable-extensions-except=${live}`, `--load-extension=${live}`],
  });
  try {
    await fixture(live, "1.0.0");
    await fixture(staging, "1.0.1");
    context = await startBrowser();
    const initialWorker = context.serviceWorkers()[0] || await context.waitForEvent("serviceworker");
    const extensionId = new URL(initialWorker.url()).hostname;
    await waitForHealth(context, extensionId, "1.0.0");

    if (process.argv.includes("--same-version-reload")) {
      const control = await context.newPage();
      await control.goto(`chrome-extension://${extensionId}/test.html`);
      const reply = await control.evaluate(() => chrome.runtime.sendMessage("reload"));
      assert.equal(reply.version, "1.0.0");
      try {
        await waitForHealth(context, extensionId, "1.0.0");
        console.log("Windows Chromium fixture: same-directory same-version runtime.reload recovered healthy 1.0.0.");
      } catch (error) {
        const extensions = await context.newPage();
        let state = "unavailable";
        try {
          await extensions.goto("chrome://extensions", {waitUntil: "domcontentloaded"});
          state = (await extensions.locator("body").innerText()).slice(0, 3000);
        } finally { await extensions.close(); }
        throw new Error(`${error.message}\nchrome://extensions state: ${state}`);
      } finally { await control.close(); }
      return;
    }

    async function switchAndReload(source, destination, before, after) {
      if (process.argv.includes("--restart")) {
        await context.close();
        context = undefined;
        await fs.rename(live, destination);
        await fs.rename(source, live);
        context = await startBrowser();
        await waitForHealth(context, extensionId, after);
        return;
      }
      const control = await context.newPage();
      await control.goto(`chrome-extension://${extensionId}/test.html`);
      try {
        await fs.rename(live, destination);
        await fs.rename(source, live);
        const reply = await control.evaluate(() => chrome.runtime.sendMessage("reload"));
        assert.equal(reply.version, before);
        await waitForHealth(context, extensionId, after);
      } finally {
        await control.close();
      }
    }

    await switchAndReload(staging, backup, "1.0.0", "1.0.1");
    await switchAndReload(backup, path.join(root, "rejected"), "1.0.1", "1.0.0");
    const method = process.argv.includes("--restart") ? "browser restart" : "runtime.reload";
    console.log(`Windows Chromium fixture: ${method}, 1.0.0 -> 1.0.1 -> 1.0.0, same ID, health confirmed.`);
  } finally {
    if (context) await context.close();
    await fs.rm(root, {recursive: true, force: true, maxRetries: 4});
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
