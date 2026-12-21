// sites/browserJson.js — read a public JSON endpoint through a real browser.
//
// Some APIs sit behind bot protection that refuses plain scripted requests from
// GitHub's runners (Esusu's careers API: 403 on every run from Dec 16, 2026) but
// answers a browser. This opens the URL in headless Chromium with an ordinary
// Chrome user agent and returns the parsed JSON. Throws `${label} → ${status}` on
// a refusal so run.js reports it and keeps the existing rows.

import { chromium } from "playwright";

export async function fetchJsonViaBrowser(url, label) {
  const browser = await chromium.launch({ headless: true });
  try {
    // Headless Chromium announces itself as "HeadlessChrome"; send the normal name.
    const ua = (await (await browser.newPage()).evaluate(() => navigator.userAgent)).replace("HeadlessChrome", "Chrome");
    const context = await browser.newContext({ userAgent: ua, locale: "en-US" });
    const page = await context.newPage();
    const resp = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    if (!resp || !resp.ok()) throw new Error(`${label} → ${resp ? resp.status() : "no response"} (browser)`);
    try {
      return JSON.parse(await resp.text());
    } catch {
      throw new Error(`${label} → not JSON (browser)`);
    }
  } finally {
    await browser.close();
  }
}
