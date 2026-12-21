// run.js — the scraper entrypoint.
//
//   node run.js                 # scrape every company in config.js
//   node run.js --hub=opco      # only OpCo companies
//   node run.js --hub=proptech  # only Proptech companies
//   ONLY="Esusu,Tricon Residential" node run.js   # only these companies (used by the workflow's retries)
//   node run.js --defer         # sources that fail are handed to a retry instead of failing the run
//
// Requires env vars SUPABASE_URL and SUPABASE_SERVICE_KEY (see .env.example).
// Schedule it with cron (see README.md) to keep listings fresh.

import { COMPANIES } from "./config.js";
import { fetchGreenhouse, fetchLever, fetchBreezy, fetchWorkable, fetchEsusu } from "./ats.js";
import { scrapeWorkday, scrapeGenericDOM } from "./sites/workday.js";
import { scrapeJsonLd } from "./sites/jsonld.js";
import { scrapeReffie } from "./sites/reffie.js";
import { syncCompanyJobs, countCompanyJobs, lastSyncedAt } from "./supabase.js";
import { appendFileSync } from "node:fs";

const hubArg = process.argv.find((a) => a.startsWith("--hub="));
const hubFilter = hubArg ? hubArg.split("=")[1] : null;

// The GitHub workflow scrapes in up to three attempts, each on a fresh runner
// (= a different address). Attempts one and two run with --defer: a source that
// fails is written to the `retry` output and the next attempt tries just those
// (ONLY=…). Only the last attempt fails the run over a failed source.
const onlyFilter = (process.env.ONLY || "").split(",").map((x) => x.trim()).filter(Boolean);
const defer = process.argv.includes("--defer");

// Workday and Esusu regularly refuse GitHub's shared runner addresses (429 / 403)
// for a run or two, then work again from the next runner. So the workflow runs
// several times a day, and a source that fails only fails the run (= GitHub emails
// you) once the roles we're still showing for it are older than this many hours.
const STALE_HOURS = Number(process.env.STALE_HOURS) || 48;

// A source failed but we kept its existing rows. Decide whether that's worth an
// alert yet: { stale: true } fails the run, { stale: false } is only a warning.
async function failedSource(c, detail) {
  const last = await lastSyncedAt(c.company, c.hub);
  const hours = last ? Math.round((Date.now() - last.getTime()) / 3600000) : null;
  // `alert: false` in config.js: a known, standing block (see Esusu). Keep it
  // visible as a warning on every run, but never fail the run over it.
  if (c.alert === false) {
    const age = hours === null ? "no roles on the board" : `still showing roles from ${hours}h ago`;
    return { company: c.company, kind: "blocked", source: true, detail: `${detail} — ${age} (alerts off in config.js)` };
  }
  if (!last) return { company: c.company, kind: "error", source: true, detail }; // nothing on the board to fall back on — alert now
  if (hours >= STALE_HOURS) {
    return { company: c.company, kind: "error", source: true, detail: `${detail} — no successful refresh for ${hours}h` };
  }
  return { company: c.company, kind: "blocked", source: true, detail: `${detail} — still showing roles from ${hours}h ago` };
}

async function getJobsFor(c) {
  let jobs;
  switch (c.method) {
    case "greenhouse": jobs = await fetchGreenhouse(c.token, c.company); break;
    case "lever":      jobs = await fetchLever(c.token, c.company); break;
    case "breezy":     jobs = await fetchBreezy(c.token, c.company); break;
    case "workable":   jobs = await fetchWorkable(c.token, c.company); break;
    case "esusu":      jobs = await fetchEsusu(c); break;
    case "workday":    jobs = await scrapeWorkday(c); break;
    case "jsonld":     jobs = await scrapeJsonLd(c); break;
    case "reffie":     jobs = await scrapeReffie(c); break;
    case "dom":        jobs = await scrapeGenericDOM(c); break;
    default:           throw new Error(`Unknown method "${c.method}" for ${c.company}`);
  }
  // Some companies keep their public ATS pages disabled and embed listings on
  // their own careers site (e.g. Belong). When a careersUrl override is set,
  // point every job link there so visitors reach a working page, not a dead URL.
  if (c.careersUrl) jobs = jobs.map((j) => ({ ...j, url: c.careersUrl }));
  // A posting with no title can't be shown and makes the whole company's insert
  // fail (Tricon, Nov 2026: "null value in column title"). Drop just that posting.
  const titled = jobs.filter((j) => typeof j.title === "string" && j.title.trim());
  if (titled.length < jobs.length) console.log(`    (${c.company}: skipped ${jobs.length - titled.length} posting(s) with no title)`);
  return titled;
}

async function main() {
  const targets = COMPANIES.filter((c) => (!hubFilter || c.hub === hubFilter) && (!onlyFilter.length || onlyFilter.includes(c.company)));
  if (targets.length === 0) {
    console.log("No companies configured for this run. Add entries to config.js.");
    return;
  }

  console.log(`Scraping ${targets.length} companies${hubFilter ? ` (${hubFilter})` : ""}…\n`);
  let total = 0;
  const problems = []; // fail the run: { company, kind: "error" | "dropped", detail }
  const blocked = [];  // failed this run but refreshed recently — warn only
  const note = (p) => (p.kind === "blocked" ? blocked : problems).push(p);

  const empty = []; // companies showing no roles after this run (listed every run, not just the first day)

  for (const c of targets) {
    try {
      const before = await countCompanyJobs(c.company, c.hub);
      let jobs = await getJobsFor(c);

      // Had roles yesterday, none today: usually a glitch, sometimes a moved careers
      // page (e.g. Reffie, Nov 2026). Ask once more before believing it.
      if (before > 0 && jobs.length === 0) {
        await new Promise((r) => setTimeout(r, 10000));
        jobs = await getJobsFor(c);
      }

      if (before > 0 && jobs.length === 0 && c.method === "workday") {
        // Workday has returned empty lists for companies that clearly still have
        // openings (Progress Residential: 40 → 0 → 40 → 0 in Dec 2026). Don't wipe
        // the board on that — keep the existing rows and flag it. Because the rows
        // stay, this is flagged again on every run until it's resolved. If the
        // company really has no openings, delete its rows in Supabase to clear it.
        console.error(`  ✗ ${c.company.padEnd(28)} returned 0 roles (had ${before}) — kept existing roles`);
        note(await failedSource(c, `Workday returned 0 roles (had ${before}); kept the existing ${before}`));
        total += before;
        continue;
      }

      const n = await syncCompanyJobs(c.company, c.hub, jobs);
      total += n;
      console.log(`  ✓ ${c.company.padEnd(28)} ${n} live roles`);
      if (before > 0 && n === 0) {
        problems.push({ company: c.company, kind: "dropped", detail: `had ${before} roles, now 0 — check whether their careers page moved` });
      } else if (n === 0) {
        empty.push(c.company);
      }
    } catch (err) {
      // A failed source must NOT inject fake data — we keep its existing rows and move on.
      console.error(`  ✗ ${c.company.padEnd(28)} ${err.message}`);
      note(await failedSource(c, err.message.split("\n")[0]));
    }
  }

  console.log(`\nDone. ${total} total roles synced to Supabase.`);

  // Hand every source that failed to the next attempt (a fresh runner).
  const retry = [...problems, ...blocked].filter((p) => p.source).map((p) => p.company);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `retry=${retry.join(",")}\n`);
  if (defer) {
    for (let i = problems.length - 1; i >= 0; i--) {
      if (problems[i].source) blocked.unshift(...problems.splice(i, 1));
    }
    if (retry.length) console.log(`\nWill retry on a fresh runner: ${retry.join(", ")}`);
  }

  if (problems.length) {
    console.log(`\n${problems.length} source(s) need attention:`);
    for (const p of problems) {
      const title = p.kind === "error" ? `${p.company}: scrape failed` : `${p.company}: dropped to 0 roles`;
      // GitHub Actions annotation — shows on the run page (plain text when run locally).
      console.log(`::error title=${title}::${p.detail}`);
    }
  }

  if (blocked.length) {
    console.log(`\n${blocked.length} source(s) failed this attempt without failing the run (${defer ? "being retried" : `refreshed in the last ${STALE_HOURS}h, or alerts off`}):`);
    // While a retry is still coming, keep these out of the run page's warnings.
    for (const p of blocked) console.log(defer ? `  - ${p.company}: ${p.detail}` : `::warning title=${p.company}: skipped this run::${p.detail}`);
  }

  // A drop to zero fails the run only on the first day. After that, keep it in
  // view (without failing the run) so a source can't quietly sit at 0 for weeks.
  if (empty.length) {
    console.log(`::warning title=Showing no roles::${empty.join(", ")} — fine if they truly aren't hiring; otherwise check their careers pages`);
  }

  // Run summary on the GitHub Actions run page.
  if (process.env.GITHUB_STEP_SUMMARY) {
    const lines = [`### Job scrape: ${total} roles synced`, ""];
    if (problems.length || blocked.length) {
      lines.push("| Company | Problem |", "|---|---|");
      for (const p of problems) lines.push(`| ${p.company} | ${p.kind === "error" ? "Failed: " : ""}${p.detail.replace(/\|/g, "/")} |`);
      for (const p of blocked) lines.push(`| ${p.company} | ${defer ? "Retrying" : "Skipped this run"}: ${p.detail.replace(/\|/g, "/")} |`);
    } else {
      lines.push("All sources scraped cleanly.");
    }
    if (empty.length) lines.push("", `**Showing no roles:** ${empty.join(", ")}`);
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, lines.join("\n") + "\n");
  }

  // Mark the run failed so GitHub emails you. Every working source has already
  // synced by this point — this only makes the problem visible.
  if (problems.length) process.exitCode = 1;
}

main();
