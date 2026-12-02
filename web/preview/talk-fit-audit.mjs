// Talk's fit audit, Opus build (a-16: on a 412-wide phone its Talk pill covered the top 10px of Chat's Send): on the
// Talk preview at 320, 375 and 412 wide phones and a 1280 desktop, keyboard down and then up with three lines typed, it
// fails when the Talk pill comes within 4px of Chat's box (the message box, Send and all), overlaps Send or Back to newest,
// or leaves the visible screen. It also runs with a two-line hint under the box, and scrolled up with Back to newest showing.
// The keyboard is Android Chrome's, as typing-jump.mjs: the page keeps its height and only the visual viewport shrinks.
// Usage, from rivet/: node web/preview/talk-fit-audit.mjs [--shots <dir>]
import { mkdirSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(`${root}/package.json`);
const pw = await import(require.resolve("playwright"));
const chromium = pw.chromium ?? pw.default.chromium;
const vite = await import(require.resolve("vite"));
const createServer = vite.createServer ?? vite.default.createServer;
const at = process.argv.indexOf("--shots");
const shots = at > 0 ? resolve(process.argv[at + 1]) : null;
if (shots) mkdirSync(shots, { recursive: true });

const CLEAR_PX = 4;
// The gap opus/index.ts keeps between the pill and the box, and between the pill and Chat's head.
const PILL_GAP_PX = 8;
const LINES = "Can we tidy the banner first\nthen the app pages\nand leave the menus for later";

// The pill may step out of sight only when its own numbers show no room: placed `gap` above the box, its top would come
// within `gap` of the thread's top (Chat's head). A hidden pill with room fails.
function measure([clear, gap]) {
  const found = [];
  const rect = (sel) => document.querySelector(sel)?.getBoundingClientRect() ?? null;
  const pill = rect(".talk-open");
  const box = rect(".chat-compose-box");
  const send = rect(".chat-compose-box .chat-send");
  if (!send || !send.height) found.push("no Send: .chat-send is missing or hidden");
  if (!pill || !pill.height) found.push("no Talk pill: .talk-open is missing or hidden");
  if (!box || !box.height) found.push("no Chat box: .chat-compose-box is missing or hidden");
  if (found.length) return { found, pill: null, box: null };
  const thread = rect(".chat-scroll");
  const newest = rect(".chat-newest");
  if (getComputedStyle(document.querySelector(".talk-open")).visibility === "hidden") {
    // The pill's place: above Back to newest while it shows beside the pill, else above the box.
    const under = newest && newest.height && newest.left < pill.right && pill.left < newest.right && newest.top < box.top;
    const home = under ? newest.top : box.top;
    const room = !thread || home - gap - pill.height >= thread.top + gap;
    if (room) found.push(`Talk pill hidden with room for it: ${under ? "Back to newest" : "box"} top ${home.toFixed(1)}, thread top ${thread?.top.toFixed(1)}`);
    return { found, pill: null, box: [box.top, box.bottom], hidden: true };
  }
  if (thread && pill.top < thread.top) found.push(`pill over Chat's head: top ${pill.top.toFixed(1)} above the thread's ${thread.top.toFixed(1)}`);
  const overlaps = (a, b) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;
  const across = pill.left < box.right && box.left < pill.right;
  if (across && pill.bottom > box.top - clear && pill.top < box.bottom)
    found.push(`pill ${pill.top.toFixed(1)}..${pill.bottom.toFixed(1)} within ${clear}px of the box ${box.top.toFixed(1)}..${box.bottom.toFixed(1)}`);
  if (send && overlaps(pill, send)) found.push(`pill covers Send: ${pill.top.toFixed(1)}..${pill.bottom.toFixed(1)} over ${send.top.toFixed(1)}..${send.bottom.toFixed(1)}`);
  if (newest && newest.height && overlaps(pill, newest)) found.push(`pill covers Back to newest: ${pill.top.toFixed(1)}..${pill.bottom.toFixed(1)} over ${newest.top.toFixed(1)}..${newest.bottom.toFixed(1)}`);
  const view = window.visualViewport;
  if (view && pill.top < view.offsetTop) found.push(`pill above the screen: top ${pill.top.toFixed(1)}`);
  if (view && pill.bottom > view.offsetTop + view.height) found.push(`pill under the keyboard: bottom ${pill.bottom.toFixed(1)} past ${(view.offsetTop + view.height).toFixed(1)}`);
  return { found, pill: [pill.top, pill.bottom], box: [box.top, box.bottom] };
}

const server = await createServer({ root: `${root}/web`, configFile: `${root}/vite.config.ts`, logLevel: "error", server: { port: 0, host: "127.0.0.1" } });
await server.listen();
const { local: urls } = server.resolvedUrls;
const base = urls[0];
const browser = await chromium.launch();
let bad = 0;
try {
  // Height: the screen, then the part a phone's keyboard leaves (none on a desktop: focus only).
  for (const [name, width, height, kb, phone] of [
    ["phone-320", 320, 690, 350, true],
    ["phone-375", 375, 812, 420, true],
    ["phone-412", 412, 900, 470, true],
    ["desktop-1280", 1280, 800, null, false],
  ]) {
    const context = await browser.newContext({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: phone, hasTouch: phone });
    const page = await context.newPage();
    page.on("pageerror", (error) => console.log(`pageerror ${error.message}`));
    await page.goto(`${base}preview/talk.html?build=opus`);
    await page.waitForSelector(".talk-open", { timeout: 20000 });
    await page.waitForSelector(".chat-compose-box textarea", { timeout: 20000 });
    await page.waitForTimeout(800);
    for (const keyboard of ["down", "hint", "newest", "up"]) {
      // A two-line hint under the box lifts it with no change to its own size (chat.ts's longest hint).
      if (keyboard === "hint") {
        await page.evaluate(() => {
          document.querySelector(".chat-hint").textContent = "Cancelled. It's back in the box, too long to send as one: trim it first.";
        });
        await page.waitForTimeout(400);
      }
      // Scrolled up, Chat shows its Back to newest button just over the box.
      if (keyboard === "newest") {
        await page.evaluate(() => {
          document.querySelector(".chat-hint").textContent = "";
          document.querySelector(".chat-scroll").scrollTop = 0;
        });
        await page.waitForTimeout(600);
      }
      if (keyboard === "up") {
        await page.evaluate(() => {
          const s = document.querySelector(".chat-scroll");
          s.scrollTop = s.scrollHeight;
        });
        const text = page.locator(".chat-compose-box textarea").first();
        await text.focus();
        if (kb)
          await page.evaluate((h) => {
            Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => h });
            window.visualViewport.dispatchEvent(new Event("resize"));
          }, kb);
        for (const [i, line] of LINES.split("\n").entries()) {
          if (i) await page.keyboard.press("Shift+Enter");
          await page.keyboard.type(line);
        }
        await page.waitForTimeout(600);
      }
      const { found, pill, box, hidden } = await page.evaluate(measure, [CLEAR_PX, PILL_GAP_PX]);
      // The newest case proves nothing unless the button really showed.
      const newestShown = await page.evaluate(() => (document.querySelector(".chat-newest")?.getBoundingClientRect().height ?? 0) > 0);
      if (keyboard === "newest" && !newestShown) found.push("Back to newest did not show when scrolled up");
      if (shots) await page.screenshot({ path: `${shots}/${name}-keyboard-${keyboard}.png` });
      const where = pill
        ? ` pill ${pill.map((v) => v.toFixed(0)).join("–")} box ${box.map((v) => v.toFixed(0)).join("–")}`
        : hidden
          ? ` pill out of sight (no room) box ${box.map((v) => v.toFixed(0)).join("–")}${newestShown ? " Back to newest showing" : ""}`
          : "";
      console.log(`${found.length ? "FAIL" : "ok  "} ${name} keyboard ${keyboard}${where}${found.map((f) => `\n  ${f}`).join("")}`);
      if (found.length) bad++;
    }
    await context.close();
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(bad ? 1 : 0);
