// Smoke check for actions/setup-playwright: the cached shell must launch and render.
import { chromium } from "@playwright/test";

const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent("<h1>ok</h1>");
const text = await page.textContent("h1");
const version = browser.version();
await browser.close();
if (text !== "ok") throw new Error(`unexpected page text: ${text}`);
console.log(`Chromium ${version} rendered the page`);
