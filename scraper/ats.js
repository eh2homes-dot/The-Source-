// ats.js — official ATS API fetchers (preferred over scraping; structured + reliable).

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Statuses worth trying again: rate limits, bot-protection blips (Esusu returns
// an intermittent 403 to GitHub's runners), and server hiccups.
export const RETRYABLE = new Set([403, 408, 425, 429, 500, 502, 503, 504]);

// Run `attempt` up to `tries` times, waiting longer between each. `attempt`
// returns { ok, status, value, retryAfter? }; network errors are retried too.
// When the server sends Retry-After (seconds), we wait at least that long, capped
// at 90s. On final failure it throws `${label} → ${status}` so run.js reports it
// and keeps existing rows.
export async function withRetry(label, attempt, { tries = 3, waits = [3000, 10000] } = {}) {
  let last = "network error";
  let made = 0;
  for (let i = 0; i < tries; i++) {
    made++;
    let retryAfter = 0;
    try {
      const r = await attempt();
      if (r.ok) return r.value;
      last = r.status;
      retryAfter = Number(r.retryAfter) || 0;
      if (!RETRYABLE.has(r.status)) break;
    } catch (err) {
      last = err.message;
    }
    if (i < tries - 1) {
      const base = waits[Math.min(i, waits.length - 1)];
      await sleep(Math.min(Math.max(base, retryAfter * 1000), 90000));
    }
  }
  throw new Error(`${label} → ${last}${made > 1 ? ` (after ${made} tries)` : ""}`);
}

export async function fetchGreenhouse(token, company) {
  const res = await fetch(`https://boards-api.greenhouse.io/v1/boards/${token}/jobs?content=true`);
  if (!res.ok) throw new Error(`Greenhouse ${token} → ${res.status}`);
  const data = await res.json();
  return (data.jobs || []).map((j) => ({
    title: j.title,
    location: j.location?.name || "Remote",
    dept: j.departments?.[0]?.name || "General",
    url: j.absolute_url,
    type: "Full-time",
  }));
}

export async function fetchLever(token, company) {
  const res = await fetch(`https://api.lever.co/v0/postings/${token}?mode=json`);
  if (!res.ok) throw new Error(`Lever ${token} → ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data.map((j) => ({
    title: j.text,
    location: j.categories?.location || "Remote",
    dept: j.categories?.team || j.categories?.department || "General",
    url: j.hostedUrl,
    type: j.categories?.commitment || "Full-time",
  }));
}

// Breezy HR exposes a public JSON board at https://{token}.breezy.hr/json.
// Used by smaller proptech vendors (e.g. Property Meld, Showdigs).
export async function fetchBreezy(token, company) {
  const res = await fetch(`https://${token}.breezy.hr/json`, {
    headers: { "User-Agent": "Mozilla/5.0 (compatible; FoundersFriendsScraper/1.0)" },
  });
  if (!res.ok) throw new Error(`Breezy ${token} → ${res.status}`);
  const data = await res.json();
  if (!Array.isArray(data)) return [];
  return data.map((j) => ({
    title: j.name,
    location: j.location?.name || "Remote",
    dept: j.department || "General",
    url: j.url,
    type: j.type?.name || "Full-time",
  }));
}

// Workable exposes a public JSON widget feed at
// https://apply.workable.com/api/v1/widget/accounts/{token} (token = the slug in
// apply.workable.com/{token}). Used by Belong (moved off Lever in 2026).
export async function fetchWorkable(token, company) {
  const res = await fetch(`https://apply.workable.com/api/v1/widget/accounts/${token}`);
  if (!res.ok) throw new Error(`Workable ${token} → ${res.status}`);
  const data = await res.json();
  return (data.jobs || []).map((j) => ({
    title: j.title,
    location: j.telecommuting
      ? "Remote"
      : [j.city, j.state, j.country].filter(Boolean).join(", ") || "Remote",
    dept: j.department || "General",
    url: j.url || j.shortlink,
    type: j.employment_type || "Full-time",
  }));
}

// Esusu moved off Greenhouse to Deel in 2026. Their careers page loads roles from
// their own public JSON endpoint; each role's apply page lives on jobs.deel.com.
export async function fetchEsusu({ listUrl, deelBoard }) {
  let data;
  try {
    data = await withRetry("Esusu careers API", async () => {
      const res = await fetch(listUrl, { headers: { Accept: "application/json" } });
      return { ok: res.ok, status: res.status, value: res.ok ? await res.json() : null };
    });
  } catch (err) {
    // Refused as a script (403 from GitHub's runners) — ask again as a browser.
    // If that fails too, report both so the run log shows what was tried.
    const { fetchJsonViaBrowser } = await import("./sites/browserJson.js");
    try {
      data = await fetchJsonViaBrowser(listUrl, "Esusu careers API");
    } catch (err2) {
      throw new Error(`${err.message}; then ${err2.message}`);
    }
  }
  return (data.data || []).map((j) => ({
    title: (j.title || "").trim(),
    location: (j.locations || []).join(" / ") || "Remote",
    dept: j.departments?.[0] || "General",
    url: `https://jobs.deel.com/${deelBoard}/job-details/${j.id}/overview`,
    type: j.employment_types?.[0] || "Full-time",
  }));
}
