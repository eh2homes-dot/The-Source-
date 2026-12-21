// sites/workday.js — example custom scraper for Workday-hosted career sites.
//
// Workday powers the big public REITs (Invitation Homes, AMH, etc.). It has no
// free public API, so we drive a headless browser, let the JS render, and read
// the listings. Workday DOES expose an internal JSON endpoint per tenant that's
// far more stable than scraping the DOM — we use that when we can find it.
//
// Each Workday tenant has a URL shaped like:
//   https://{tenant}.wd{N}.myworkdayjobs.com/{site}
// and an internal POST endpoint:
//   https://{tenant}.wd{N}.myworkdayjobs.com/wday/cxs/{tenant}/{site}/jobs
//
// You find {tenant}, {N}, and {site} by opening the company's careers page and
// copying the URL. Fill those into config.js.

import { chromium } from "playwright";
import { withRetry } from "../ats.js";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function scrapeWorkday({ tenant, wd, site }) {
  const origin = `https://${tenant}.${wd}.myworkdayjobs.com`;
  const careersPage = `${origin}/${site}`;
  const endpoint = `${origin}/wday/cxs/${tenant}/${site}/jobs`;
  const label = `Workday ${tenant}/${site}`;
  const limit = 20;
  const jobs = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();

    // Open the careers page first. Calling the jobs endpoint cold (no page visit,
    // no Workday session cookies) is what got 429 "too many requests" from GitHub's
    // runners in Dec 2026. Loading the page sets those cookies, and the page itself
    // asks for the first batch of jobs — we capture that response if it's good.
    const firstBatch = page
      .waitForResponse((r) => r.url().startsWith(endpoint) && r.request().method() === "POST", { timeout: 45000 })
      .catch(() => null);
    await page.goto(careersPage, { waitUntil: "domcontentloaded", timeout: 45000 }).catch(() => {});
    const first = await firstBatch;
    let firstBody = first && first.ok() ? await first.json().catch(() => null) : null;

    // Later pages (and the first, if the page's own request didn't come through)
    // reuse the page's cookies. A refused page throws after retries — never a silent
    // empty list, which used to wipe the company's rows (Progress Residential
    // flipping 40 → 0 in Dec 2026). run.js then keeps the existing rows.
    const fetchBatch = (offset) =>
      withRetry(label, async () => {
        const resp = await page.request.post(endpoint, {
          headers: { "Content-Type": "application/json", Accept: "application/json", Origin: origin, Referer: careersPage },
          data: { appliedFacets: {}, limit, offset, searchText: "" },
        });
        return { ok: resp.ok(), status: resp.status(), retryAfter: resp.headers()["retry-after"], value: resp.ok() ? await resp.json() : null };
      }, { tries: 2, waits: [5000] }); // a refused runner stays refused for minutes — the workflow retries on a fresh one instead

    let offset = 0;
    let total = 0;
    // Workday returns paginated JSON via POST; loop until we've pulled everything.
    while (true) {
      // The page's own request may use a different page size, so only reuse it for offset 0
      // and keep paging from however many postings it actually returned.
      const body = offset === 0 && firstBody ? firstBody : await fetchBatch(offset);
      firstBody = null;
      const postings = body.jobPostings || [];
      for (const p of postings) {
        jobs.push({
          title: p.title,
          location: p.locationsText || "See listing",
          dept: "General",
          url: `https://${tenant}.${wd}.myworkdayjobs.com/${site}${p.externalPath}`,
          type: p.timeType || "Full-time",
        });
      }
      // Workday often reports `total` only on the first page, so remember it.
      if (offset === 0) total = body.total || 0;
      offset += postings.length;
      if (offset >= total || postings.length === 0) break;
      await sleep(1500); // pace the paging so we don't trip the rate limit ourselves
    }
  } finally {
    await browser.close();
  }
  return jobs;
}

// sites/generic.js pattern — for non-Workday pages, scrape the rendered DOM.
// Provide CSS selectors per site in config.js. Kept here as a reference template.
export async function scrapeGenericDOM({ url, selectors }) {
  const jobs = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    // "domcontentloaded" + waitForSelector, not "networkidle": marketing sites with
    // analytics/video (e.g. Lineage) never go network-idle, so networkidle times out.
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
    await page.waitForSelector(selectors.row, { timeout: 15000 }).catch(() => {});
    const rows = await page.$$(selectors.row);
    for (const row of rows) {
      const title = await row.$eval(selectors.title, (el) => el.textContent.trim()).catch(() => null);
      if (!title) continue;
      const location = selectors.location
        ? await row.$eval(selectors.location, (el) => el.textContent.trim()).catch(() => "See listing")
        : "See listing";
      // No link selector → the row itself may be the <a> (e.g. Lineage's a.job-listing cards).
      const url = selectors.link
        ? await row.$eval(selectors.link, (el) => el.href).catch(() => null)
        : await row.evaluate((el) => el.href || null).catch(() => null);
      jobs.push({ title, location, dept: "General", url, type: "Full-time" });
    }
  } finally {
    await browser.close();
  }
  return jobs;
}
