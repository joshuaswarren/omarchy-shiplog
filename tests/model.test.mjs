// Shiplog Model.js unit tests. Loads the QML-style script (plain function
// declarations, no module syntax) into a fresh vm context, exactly the way a
// non-QML host has to consume it, then exercises every frozen-contract
// function against real captured fixtures plus synthetic edge cases.

import { test } from "node:test"
import assert from "node:assert/strict"
import { readFileSync, writeFileSync, mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { execFileSync } from "node:child_process"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import vm from "node:vm"

const root = join(dirname(fileURLToPath(import.meta.url)), "..")
const source = readFileSync(join(root, "Model.js"), "utf8")

const ctx = vm.createContext({})
vm.runInNewContext(
  source +
    "\nthis.M = { dayStartMs: dayStartMs, msPerDay: msPerDay, dayKey: dayKey, dayIsoRange: dayIsoRange, pollDue: pollDue, dayCountsFromTotals: dayCountsFromTotals, normalizeSearchPrs: normalizeSearchPrs," +
    " normalizeSearchIssues: normalizeSearchIssues, normalizeSearchCommits: normalizeSearchCommits," +
    " normalizeLocalCommits: normalizeLocalCommits," +
    " mergeItems: mergeItems, groupByRepo: groupByRepo, counts: counts," +
    " updateStateCache: updateStateCache, weekStrip: weekStrip, markdownRecap: markdownRecap," +
    " recapFilePath: recapFilePath }",
  ctx
)

const fixture = (name) => readFileSync(join(root, "tests", "fixtures", name), "utf8")


const pad2 = (n) => (n < 10 ? "0" : "") + n
const M = {}
for (const [name, fn] of Object.entries(ctx.M)) {
  // Objects created inside the vm belong to another realm; node's strict
  // deepEqual compares prototypes, so lift every result into this realm.
  M[name] = (...args) => structuredClone(fn(...args))
}
const keyFor = (d) => `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
const TAG = "author-scope-2:joshuaswarren"
const daysAgoKey = (n) => {
  const d = new Date()
  d.setDate(d.getDate() - n)
  return keyFor(d)
}

const REAL_PRS = fixture("search-prs.json")
const REAL_ISSUES = fixture("search-issues.json")
const REAL_COMMITS = fixture("search-commits.json")

test("Model.js stays a plain script: no module syntax, no engine references", () => {
  assert.ok(!/^\s*(import|export)\s/m.test(source), "no import/export statements")
  assert.ok(!/\bQt\b/.test(source), "no Qt references")
})

// ---- dayStartMs / dayKey -------------------------------------------------

test("dayStartMs: 02:00 local with 04:00 boundary starts yesterday at 04:00", () => {
  const now = new Date(2026, 7, 21, 2, 0, 0).getTime()
  const expected = new Date(2026, 7, 20, 4, 0, 0).getTime()
  assert.equal(M.dayStartMs(now, "04:00"), expected)
})

test("dayStartMs: 05:00 local with 04:00 boundary starts today at 04:00", () => {
  const now = new Date(2026, 7, 21, 5, 0, 0).getTime()
  const expected = new Date(2026, 7, 21, 4, 0, 0).getTime()
  assert.equal(M.dayStartMs(now, "04:00"), expected)
})

test("dayStartMs: exact boundary moment belongs to today's logical day", () => {
  const now = new Date(2026, 7, 21, 4, 0, 0).getTime()
  assert.equal(M.dayStartMs(now, "04:00"), now)
})

test("dayStartMs: invalid boundaries fall back to local midnight", () => {
  const now = new Date(2026, 7, 21, 15, 30, 0).getTime()
  const midnight = new Date(2026, 7, 21, 0, 0, 0).getTime()
  for (const bad of ["25:00", "12:60", "7:00", "0400", "ab:cd", "", null, undefined]) {
    assert.equal(M.dayStartMs(now, bad), midnight, `boundary ${JSON.stringify(bad)}`)
  }
})

test("dayStartMs: boundary crossing month end rolls back a calendar day", () => {
  const now = new Date(2023, 2, 1, 2, 0, 0).getTime() // March 1st, 02:00
  const expected = new Date(2023, 1, 28, 4, 0, 0).getTime() // Feb 28
  assert.equal(M.dayStartMs(now, "04:00"), expected)
})

test("dayKey: pre-boundary timestamp maps to the previous calendar date", () => {
  const early = new Date(2026, 7, 21, 2, 0, 0).getTime()
  const atBoundary = new Date(2026, 7, 21, 4, 0, 0).getTime()
  assert.equal(M.dayKey(early, "04:00"), "2026-08-20")
  assert.equal(M.dayKey(atBoundary, "04:00"), "2026-08-21")
  assert.equal(M.dayKey(early), "2026-08-21")
})

test("dayKey: invalid input yields empty key without throwing", () => {
  assert.equal(M.dayKey(NaN, "04:00"), "")
  assert.equal(M.dayKey(undefined), "")
})

// ---- normalizeSearchPrs / normalizeSearchIssues --------------------------

test("normalizeSearchPrs: real /search/issues fixture parses to contract items", () => {
  const raw = JSON.parse(REAL_PRS)
  const items = M.normalizeSearchPrs(REAL_PRS, "joshuaswarren")
  assert.equal(items.length, raw.items.length)
  for (const item of items) {
    assert.equal(item.type, "pr")
    assert.equal(item.sha, null)
    assert.match(item.repo, /^[\w.-]+\/[\w.-]+$/, "owner/name from repository_url tail")
    assert.match(item.url, /^https:\/\/github\.com\//)
    assert.equal(typeof item.ts, "number")
    assert.ok(Number.isFinite(item.ts))
  }
  const first = raw.items[0]
  assert.deepEqual(items[0], {
    type: "pr",
    repo: first.repository_url.slice(first.repository_url.indexOf("/repos/") + 7),
    title: first.title,
    url: first.html_url,
    ts: Date.parse(first.pull_request.merged_at || first.closed_at || first.updated_at),
    sha: null,
  })
})

test("normalizeSearchPrs: merged_at wins over closed_at/updated_at; missing pull_request block falls back", () => {
  const items = M.normalizeSearchPrs(fixture("search-prs.synthetic.json"), "joshuaswarren")
  assert.equal(items.length, 3)
  assert.equal(items[0].ts, Date.parse("2026-08-21T09:00:00Z"), "merged_at beats later closed_at/updated_at")
  assert.equal(items[0].repo, "acme/widgets")
  assert.equal(items[1].ts, Date.parse("2026-08-21T08:00:00Z"), "no pull_request block -> closed_at")
  assert.equal(items[2].ts, Date.parse("2026-08-21T07:00:00Z"), "open PR -> updated_at")
})

test("normalizeSearchPrs: empty body, malformed JSON, array body, null input all yield []", () => {
  assert.deepEqual(M.normalizeSearchPrs(fixture("search-empty.json", "joshuaswarren")), [])
  assert.deepEqual(M.normalizeSearchPrs(fixture("malformed.json", "joshuaswarren")), [])
  assert.deepEqual(M.normalizeSearchPrs("[]", "joshuaswarren"), [])
  assert.deepEqual(M.normalizeSearchPrs('{"total_count": 0}', "joshuaswarren"), [])
  assert.deepEqual(M.normalizeSearchPrs("", "joshuaswarren"), [])
  assert.deepEqual(M.normalizeSearchPrs(null, "joshuaswarren"), [])
})

test("normalizeSearchPrs: items without timestamps dropped, missing fields tolerated", () => {
  const items = M.normalizeSearchPrs(fixture("search-prs.missing.json"), "joshuaswarren")
  assert.equal(items.length, 2)
  assert.deepEqual(items[0], {
    type: "pr",
    repo: "",
    title: "No repository_url",
    url: "https://github.com/x/y/pull/2",
    ts: Date.parse("2026-08-21T08:00:00Z"),
    sha: null,
  })
  assert.equal(items[1].title, "No html_url either")
  assert.equal(items[1].url, null)
  assert.equal(items[1].repo, "x/y")
})

test("normalizeSearchIssues: real fixture parses; type is issue", () => {
  const raw = JSON.parse(REAL_ISSUES)
  const items = M.normalizeSearchIssues(REAL_ISSUES, "joshuaswarren")
  assert.equal(items.length, raw.items.length)
  for (const item of items) {
    assert.equal(item.type, "issue")
    assert.equal(item.sha, null)
    assert.match(item.repo, /^[\w.-]+\/[\w.-]+$/)
  }
})

test("normalizeSearchIssues: repository_url variants and closed_at precedence over updated_at", () => {
  const items = M.normalizeSearchIssues(fixture("search-issues.variants.json"), "joshuaswarren")
  assert.equal(items.length, 3)
  assert.equal(items[0].repo, "joshuaswarren/remnic")
  assert.equal(items[0].ts, Date.parse("2026-08-21T09:00:00Z"), "closed_at beats updated_at")
  assert.equal(items[1].repo, "", "repository_url without /repos/ yields empty repo")
  assert.equal(items[2].repo, "", "missing repository_url yields empty repo")
  assert.deepEqual(M.normalizeSearchIssues(fixture("search-empty.json", "joshuaswarren")), [])
  assert.deepEqual(M.normalizeSearchIssues(fixture("malformed.json", "joshuaswarren")), [])
})

// ---- normalizeSearchCommits ------------------------------------------------

test("normalizeSearchCommits: real /search/commits fixture parses to contract items", () => {
  const raw = JSON.parse(REAL_COMMITS)
  const items = M.normalizeSearchCommits(REAL_COMMITS, "joshuaswarren")
  assert.equal(items.length, raw.items.length)
  for (let i = 0; i < items.length; i++) {
    const item = items[i]
    const entry = raw.items[i]
    assert.equal(item.type, "commit")
    assert.equal(item.sha, entry.sha)
    assert.equal(item.url, entry.html_url)
    assert.equal(item.repo, entry.repository.full_name)
    assert.equal(item.title, entry.commit.message.split("\n")[0])
    assert.equal(typeof item.ts, "number")
    assert.ok(Number.isFinite(item.ts))
  }
})

test("normalizeSearchCommits: numeric UTC offsets in author dates parse exactly", () => {
  const items = M.normalizeSearchCommits(fixture("search-commits.synthetic.json"), "joshuaswarren")
  const offsetTs = Date.parse("2026-08-21T06:28:55.000-05:00")
  assert.ok(Number.isFinite(offsetTs), "sanity: Date.parse accepts the offset form")
  assert.equal(offsetTs, Date.parse("2026-08-21T11:28:55.000Z"), "sanity: offset equals its UTC instant")
  assert.equal(items[0].ts, offsetTs)
  assert.equal(items[0].title, "Add day-boundary math", "first message line only")
})

test("normalizeSearchCommits: sha-less and date-less items dropped; repository fallbacks", () => {
  const items = M.normalizeSearchCommits(fixture("search-commits.synthetic.json"), "joshuaswarren")
  assert.equal(items.length, 3, "missing sha and missing author date each drop an item")
  assert.equal(items[1].repo, "joshuaswarren/allward", "repository_url tail when no repository object")
  assert.equal(items[2].repo, "", "neither repository nor repository_url")
  assert.deepEqual(M.normalizeSearchCommits(fixture("search-empty.json"), "joshuaswarren"), [])
  assert.deepEqual(M.normalizeSearchCommits(fixture("malformed.json"), "joshuaswarren"), [])
  assert.deepEqual(M.normalizeSearchCommits("[]", "joshuaswarren"), [])
  assert.deepEqual(M.normalizeSearchCommits(null, "joshuaswarren"), [])
})

// ---- normalizeLocalCommits -------------------------------------------------

test("normalizeLocalCommits: TSV lines parse; junk lines skipped silently", () => {
  const tsv = [
    "aaa111\t1787000000\tFix one\t/home/user/src/acme-widgets",
    "bbb222\t1787000060\tFix two\t/home/joshuawarren/src/remnic",
    "",
    "short-line-without-tabs",
    "ccc333\tnotanumber\tBad epoch\t/x",
    "ddd444\t1787000120\tFix three\t/x/y",
  ].join("\n")
  assert.deepEqual(M.normalizeLocalCommits(tsv), [
    {
      type: "commit",
      repo: "/home/user/src/acme-widgets",
      title: "Fix one",
      url: null,
      ts: 1787000000000,
      sha: "aaa111",
    },
    {
      type: "commit",
      repo: "/home/joshuawarren/src/remnic",
      title: "Fix two",
      url: null,
      ts: 1787000060000,
      sha: "bbb222",
    },
    {
      type: "commit",
      repo: "/x/y",
      title: "Fix three",
      url: null,
      ts: 1787000120000,
      sha: "ddd444",
    },
  ])
  assert.deepEqual(M.normalizeLocalCommits(""), [])
  assert.deepEqual(M.normalizeLocalCommits(null), [])
})

// ---- mergeItems -------------------------------------------------------------

test("mergeItems: drops pre-day-start items, keeps boundary-equal ones", () => {
  const start = 1000
  const old = { type: "commit", repo: "a/b", title: "old", url: null, ts: 999, sha: "old" }
  const edge = { type: "commit", repo: "a/b", title: "edge", url: null, ts: 1000, sha: "edge" }
  const kept = M.mergeItems([[old, edge]], start)
  assert.deepEqual(kept, [edge])
})

test("mergeItems: force-push duplicate sha counts once, newest ts wins", () => {
  const dup = (ts) => ({
    type: "commit", repo: "a/b", title: "t", url: null, ts, sha: "same-sha",
  })
  const merged = M.mergeItems([[dup(2000), dup(3000)]], 0)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].ts, 3000)
})

test("mergeItems: same sha from search-commits and local scan dedups to one", () => {
  const remote = {
    type: "commit", repo: "a/b", title: "from search",
    url: "https://github.com/a/b/commit/abc", ts: 2000, sha: "abc",
  }
  const local = {
    type: "commit", repo: "/home/x/src/b", title: "from local",
    url: null, ts: 1000, sha: "abc",
  }
  const merged = M.mergeItems([[remote], [local]], 0)
  assert.equal(merged.length, 1)
  assert.equal(merged[0].title, "from search")
})

test("mergeItems: prs/issues dedup by url; result sorted newest first", () => {
  const pr = (ts, n) => ({
    type: "pr", repo: "a/b", title: `pr${n}`, url: `https://github.com/a/b/pull/${n}`, ts, sha: null,
  })
  const issue = (ts, n) => ({
    type: "issue", repo: "a/b", title: `i${n}`, url: `https://github.com/a/b/issues/${n}`, ts, sha: null,
  })
  const merged = M.mergeItems([[pr(100, 1), pr(300, 1)], [issue(200, 5)]], 0)
  assert.deepEqual(
    merged.map((i) => i.title),
    ["pr1", "i5"]
  )
})

test("mergeItems: empty and malformed list-of-lists yield []", () => {
  assert.deepEqual(M.mergeItems([], 0), [])
  assert.deepEqual(M.mergeItems([[], null, "nope"], 0), [])
  assert.deepEqual(M.mergeItems(null, 0), [])
})

// ---- groupByRepo --------------------------------------------------------------

test("groupByRepo: groups ordered by newest item, inner items keep order", () => {
  const mk = (repo, ts, title) => ({ type: "commit", repo, title, url: null, ts, sha: title })
  const groups = M.groupByRepo([mk("a/one", 5, "a5"), mk("b/two", 9, "b9"), mk("a/one", 1, "a1")])
  assert.deepEqual(
    groups.map((g) => g.repo),
    ["b/two", "a/one"]
  )
  assert.deepEqual(
    groups[1].items.map((i) => i.title),
    ["a5", "a1"]
  )
  assert.deepEqual(M.groupByRepo([]), [])
  assert.deepEqual(M.groupByRepo(null), [])
})

// ---- counts --------------------------------------------------------------------

test("counts: mixed types counted, unknown types ignored by total", () => {
  const items = [
    { type: "commit" }, { type: "commit" }, { type: "pr" }, { type: "issue" }, { type: "weird" }, null,
  ]
  assert.deepEqual(M.counts(items), { commits: 2, prs: 1, issues: 1, total: 4 })
  assert.deepEqual(M.counts([]), { commits: 0, prs: 0, issues: 0, total: 0 })
  assert.deepEqual(M.counts(null), { commits: 0, prs: 0, issues: 0, total: 0 })
})

// ---- updateStateCache -------------------------------------------------------------

test("updateStateCache: empty text starts fresh and stores normalized counts", () => {
  const today = daysAgoKey(0)
  const state = M.updateStateCache("", today, { commits: 2, prs: 1, issues: 0, total: 3 }, TAG)
  assert.deepEqual(state, { version: 2, filter: TAG, days: { [today]: { commits: 2, prs: 1, issues: 0, total: 3 } } })
})

test("updateStateCache: prior days survive, new day added", () => {
  const yesterday = daysAgoKey(1)
  const today = daysAgoKey(0)
  const seed = JSON.stringify({ version: 2, filter: TAG, days: { [yesterday]: { commits: 1, prs: 0, issues: 0, total: 1 } } })
  const state = M.updateStateCache(seed, today, { commits: 0, prs: 1, issues: 1, total: 2 }, TAG)
  assert.deepEqual(state.days[yesterday], { commits: 1, prs: 0, issues: 0, total: 1 })
  assert.deepEqual(state.days[today], { commits: 0, prs: 1, issues: 1, total: 2 })
  assert.equal(Object.keys(state.days).length, 2)
})

test("updateStateCache: prunes keys older than 14 days, keeps 13", () => {
  const old20 = daysAgoKey(20)
  const old13 = daysAgoKey(13)
  const old1 = daysAgoKey(1)
  const today = daysAgoKey(0)
  const seed = JSON.stringify({
    version: 1,
    days: {
      [old20]: { commits: 9, prs: 9, issues: 9, total: 9 },
      [old13]: { commits: 1, prs: 1, issues: 1, total: 3 },
      [old1]: { commits: 2, prs: 0, issues: 0, total: 2 },
    },
  })
  const state = M.updateStateCache(seed, today, { commits: 1, prs: 0, issues: 0, total: 1 })
  assert.equal(state.days[old20], undefined)
  assert.deepEqual(state.days[old13], { commits: 1, prs: 1, issues: 1, total: 3 })
  assert.ok(state.days[old1])
  assert.ok(state.days[today])
})

test("updateStateCache: corrupt text and null degrade to a fresh state", () => {
  const today = daysAgoKey(0)
  for (const bad of ["{not json", "[1,2,3]", '"a string"', null]) {
    const state = M.updateStateCache(bad, today, { commits: 1, prs: 1, issues: 1, total: 3 }, TAG)
    assert.deepEqual(Object.keys(state.days), [today])
    assert.equal(state.version, 2)
    assert.equal(state.filter, TAG)
  }
})

// ---- weekStrip ----------------------------------------------------------------------

test("weekStrip: seven logical days oldest first, missing days count 0, today flagged", () => {
  const today = daysAgoKey(0)
  const state = M.updateStateCache("", today, { commits: 3, prs: 2, issues: 0, total: 5 })
  const strip = M.weekStrip(state, today, "00:00")
  assert.equal(strip.length, 7)
  assert.deepEqual(
    strip.map((d) => d.key),
    [6, 5, 4, 3, 2, 1, 0].map(daysAgoKey)
  )
  assert.deepEqual(
    strip.map((d) => d.count),
    [0, 0, 0, 0, 0, 0, 5]
  )
  assert.deepEqual(
    strip.map((d) => d.isToday),
    [false, false, false, false, false, false, true]
  )
})

test("weekStrip: labels are locale-independent single letters", () => {
  const today = daysAgoKey(0)
  const strip = M.weekStrip({ days: {} }, today, "00:00")
  const letters = ["S", "M", "T", "W", "T", "F", "S"]
  const expected = []
  for (let back = 6; back >= 0; back--) {
    const d = new Date()
    d.setDate(d.getDate() - back)
    expected.push(letters[d.getDay()])
  }
  assert.deepEqual(strip.map((d) => d.label), expected)
})

test("weekStrip: non-midnight boundary keeps the same day keys", () => {
  const today = daysAgoKey(0)
  const strip = M.weekStrip({ days: {} }, today, "04:00")
  assert.deepEqual(
    strip.map((d) => d.key),
    [6, 5, 4, 3, 2, 1, 0].map(daysAgoKey)
  )
})

test("weekStrip: corrupt state object and bad todayKey degrade safely", () => {
  const today = daysAgoKey(0)
  assert.equal(M.weekStrip({}, today, "00:00").length, 7)
  assert.equal(M.weekStrip(null, today, "00:00").length, 7)
  assert.deepEqual(M.weekStrip({ days: {} }, "garbage", "00:00"), [])
})


// ---- recapFilePath ---------------------------------------------------------------------

test("recapFilePath: valid absolute dir and day key", () => {
  assert.equal(M.recapFilePath("/recaps", "2026-08-21"), "/recaps/2026-08-21.md")
})

test("recapFilePath: strips trailing slash on dir", () => {
  assert.equal(M.recapFilePath("/a/b/", "2026-08-21"), "/a/b/2026-08-21.md")
})

test("recapFilePath: dots in segment names are allowed", () => {
  assert.equal(M.recapFilePath("/a/b.c/d", "2026-08-21"), "/a/b.c/d/2026-08-21.md")
})

test("recapFilePath: rejects relative dir", () => {
  assert.equal(M.recapFilePath("recaps/out", "2026-08-21"), "")
})

test("recapFilePath: rejects empty or whitespace-only dir", () => {
  assert.equal(M.recapFilePath("", "2026-08-21"), "")
  assert.equal(M.recapFilePath("   ", "2026-08-21"), "")
  assert.equal(M.recapFilePath("\t", "2026-08-21"), "")
})

test("recapFilePath: rejects dot and dot-dot path segments", () => {
  assert.equal(M.recapFilePath("/a/../b", "2026-08-21"), "")
  assert.equal(M.recapFilePath("/a/./b", "2026-08-21"), "")
  assert.equal(M.recapFilePath("/safe/..", "2026-08-21"), "")
})

test("recapFilePath: rejects malformed or empty day keys", () => {
  assert.equal(M.recapFilePath("/recaps", "2026-8-21"), "")
  assert.equal(M.recapFilePath("/recaps", "garbage"), "")
  assert.equal(M.recapFilePath("/recaps", ""), "")
})

test("recapFilePath: null and undefined inputs yield empty string", () => {
  assert.equal(M.recapFilePath(null, "2026-08-21"), "")
  assert.equal(M.recapFilePath("/recaps", null), "")
  assert.equal(M.recapFilePath(undefined, "2026-08-21"), "")
  assert.equal(M.recapFilePath("/recaps", undefined), "")
})

// ---- markdownRecap ---------------------------------------------------------------------

test("markdownRecap: grouped sections, linked rows, bare rows for null urls", () => {
  const items = [
    {
      type: "commit", repo: "a/one", title: "newest commit",
      url: "https://github.com/a/one/commit/abc", ts: 300, sha: "abc",
    },
    {
      type: "commit", repo: "/home/x/src/local", title: "local only commit",
      url: null, ts: 200, sha: "def",
    },
    {
      type: "pr", repo: "a/one", title: "older pr",
      url: "https://github.com/a/one/pull/9", ts: 100, sha: null,
    },
  ]
  assert.equal(
    M.markdownRecap(items, "2026-08-21"),
    [
      "# Shipped 2026-08-21",
      "",
      "## a/one",
      "- [newest commit](https://github.com/a/one/commit/abc)",
      "- [older pr](https://github.com/a/one/pull/9)",
      "",
      "## /home/x/src/local",
      "- local only commit",
      "",
    ].join("\n")
  )
})

test("markdownRecap: escapes titles and repo names, drops non-http urls", () => {
  const items = [
    {
      type: "pr", repo: "evil/one", title: "fix](https://evil.com) ![beacon](https://evil.com/x.gif)",
      url: "https://github.com/evil/one/pull/1", ts: 100, sha: null,
    },
    {
      type: "commit", repo: "a/one", title: "javascript:alert(1)",
      url: "javascript:alert(1)", ts: 90, sha: "abc",
    },
  ]
  const recap = M.markdownRecap(items, "2026-08-21")
  // The title's brackets are escaped, so the whole thing is one link whose
  // target is the github.com url; no image syntax and no evil.com link form.
  assert.ok(recap.includes("\\](https://evil.com)"))
  assert.ok(!recap.includes("![beacon]"))
  assert.ok(!recap.includes("](javascript:"))
  assert.ok(recap.includes("- javascript:alert(1)"))
})

test("markdownRecap: empty day renders the zero state", () => {
  assert.equal(M.markdownRecap([], "2026-08-21"), "# Shipped 2026-08-21\nNothing shipped.\n")
  assert.equal(M.markdownRecap(null, "2026-08-21"), "# Shipped 2026-08-21\nNothing shipped.\n")
})

// ---- cross-function smoke ------------------------------------------------------------------

test("full pipeline: fixtures through merge, group, counts, recap without throwing", () => {
  const start = M.dayStartMs(Date.now(), "00:00")
  const prs = M.normalizeSearchPrs(REAL_PRS, "joshuaswarren")
  const issues = M.normalizeSearchIssues(REAL_ISSUES, "joshuaswarren")
  const commits = M.normalizeSearchCommits(REAL_COMMITS, "joshuaswarren")
  const local = M.normalizeLocalCommits("eef999\t1787350000\tlocal scan commit\t/home/joshuawarren/src/remnic")
  const merged = M.mergeItems([prs, issues, commits, local], 0)
  const groups = M.groupByRepo(merged)
  const c = M.counts(merged)
  assert.equal(c.total, merged.length)
  assert.equal(c.total, groups.reduce((n, g) => n + g.items.length, 0))
  assert.ok(M.markdownRecap(merged, "today").startsWith("# Shipped today"))
})

// ---- author scoping (#10332) ----------------------------------------------
// The M5 widget once counted whole orgs: with the author qualifier wrong or
// missing, 400 of 401 merged PRs "shipped yesterday" were other maintainers'.
// The response is now filtered by the login GitHub itself names on each item.

test("normalizeSearchPrs keeps only items GitHub attributes to the configured author", () => {
  const body = JSON.stringify({
    total_count: 3,
    items: [
      { user: { login: "joshuaswarren" }, title: "mine", repository_url: "https://api.github.com/repos/joshuaswarren/omarchy-shiplog",
        html_url: "https://github.com/joshuaswarren/omarchy-shiplog/pull/1",
        pull_request: { merged_at: "2026-08-21T09:00:00Z" } },
      { user: { login: "some-maintainer" }, title: "theirs a", repository_url: "https://api.github.com/repos/aurora-silicon/linux",
        html_url: "https://github.com/aurora-silicon/linux/pull/401",
        pull_request: { merged_at: "2026-08-21T09:05:00Z" } },
      { user: { login: "another-maintainer" }, title: "theirs b", repository_url: "https://api.github.com/repos/aurora-silicon/mesa",
        html_url: "https://github.com/aurora-silicon/mesa/pull/400",
        pull_request: { merged_at: "2026-08-21T09:10:00Z" } },
    ],
  })
  const items = M.normalizeSearchPrs(body, "joshuaswarren")
  assert.equal(items.length, 1)
  assert.equal(items[0].title, "mine")
})

test("normalizeSearchPrs with an empty login counts nothing", () => {
  const raw = JSON.stringify({ total_count: 1, items: [
    { user: { login: "joshuaswarren" }, title: "mine", repository_url: "https://api.github.com/repos/a/b",
      html_url: "https://github.com/a/b/pull/1", pull_request: { merged_at: "2026-08-21T09:00:00Z" } }] })
  assert.deepEqual(M.normalizeSearchPrs(raw, ""), [])
  assert.deepEqual(M.normalizeSearchPrs(raw, undefined), [])
  assert.deepEqual(M.normalizeSearchPrs(raw, null), [])
})

test("normalizeSearchIssues drops items whose author is someone else", () => {
  const body = JSON.stringify({ total_count: 2, items: [
    { user: { login: "joshuaswarren" }, title: "my issue", repository_url: "https://api.github.com/repos/a/b",
      html_url: "https://github.com/a/b/issues/1", closed_at: "2026-08-21T09:00:00Z" },
    { user: { login: "not-me" }, title: "their issue", repository_url: "https://api.github.com/repos/a/b",
      html_url: "https://github.com/a/b/issues/2", closed_at: "2026-08-21T09:01:00Z" }] })
  const items = M.normalizeSearchIssues(body, "joshuaswarren")
  assert.equal(items.length, 1)
  assert.equal(items[0].title, "my issue")
})

test("normalizeSearchCommits keeps only commits GitHub attributes to the configured author", () => {
  const body = JSON.stringify({ total_count: 2, items: [
    { sha: "a".repeat(40), author: { login: "joshuaswarren" },
      commit: { author: { date: "2026-08-21T09:00:00Z" }, message: "my commit" },
      html_url: "https://github.com/a/b/commit/a", repository: { full_name: "a/b" } },
    { sha: "b".repeat(40), author: { login: "someone-else" },
      commit: { author: { date: "2026-08-21T09:01:00Z" }, message: "their commit" },
      html_url: "https://github.com/a/b/commit/b", repository: { full_name: "a/b" } },
    { sha: "c".repeat(40),
      commit: { author: { date: "2026-08-21T09:02:00Z" }, message: "no github author at all" },
      html_url: "https://github.com/a/b/commit/c", repository: { full_name: "a/b" } }] })
  const items = M.normalizeSearchCommits(body, "joshuaswarren")
  assert.equal(items.length, 1)
  assert.equal(items[0].sha, "a".repeat(40))
  assert.equal(items[0].title, "my commit")
})

test("author logins compare without case: a JoshuaSWarren config matches canonical joshuaswarren items", () => {
  const raw = JSON.stringify({ total_count: 2, items: [
    { user: { login: "joshuaswarren" }, title: "canonical", repository_url: "https://api.github.com/repos/a/b",
      html_url: "https://github.com/a/b/pull/1", pull_request: { merged_at: "2026-08-21T09:00:00Z" } },
    { user: { login: "not-me" }, title: "other", repository_url: "https://api.github.com/repos/a/b",
      html_url: "https://github.com/a/b/pull/2", pull_request: { merged_at: "2026-08-21T09:05:00Z" } }] })
  const items = M.normalizeSearchPrs(raw, "JoshuaSWarren")
  assert.equal(items.length, 1)
  assert.equal(items[0].title, "canonical")
  const commits = JSON.stringify({ total_count: 1, items: [
    { sha: "d".repeat(40), author: { login: "JoshuaSWarren" },
      commit: { author: { date: "2026-08-21T09:00:00Z" }, message: "mixed case commit" },
      html_url: "https://github.com/a/b/commit/d", repository: { full_name: "a/b" } }] })
  const got = M.normalizeSearchCommits(commits, "joshuaswarren")
  assert.equal(got.length, 1)
  assert.equal(got[0].title, "mixed case commit")
})

// ---- cache filter tag (#10332 / #10408) ------------------------------------
// Days counted under a different filter (the pre-fix org-wide scope, or a
// different githubLogin) are not comparable with author-scoped counts: a tag
// change invalidates the stored days, and the live merge backfills the days
// the search window still covers.

test("updateStateCache: a filter tag change drops every stored day and stamps the new tag", () => {
  const stale = JSON.stringify({
    version: 1,
    days: { "2026-12-07": { commits: 200, prs: 400, issues: 3, total: 603 },
            "2026-12-06": { commits: 1, prs: 1, issues: 0, total: 2 } },
  })
  const state = M.updateStateCache(stale, "2026-12-08",
    { commits: 2, prs: 1, issues: 0, total: 3 }, "author-scope-2:joshuaswarren", null)
  assert.deepEqual(state.days, {
    "2026-12-08": { commits: 2, prs: 1, issues: 0, total: 3 },
  })
  assert.equal(state.filter, "author-scope-2:joshuaswarren")
  assert.equal(state.version, 2)
})

test("updateStateCache: an untagged legacy cache invalidates too", () => {
  const legacy = JSON.stringify({ version: 1, days: { "2026-12-07": { commits: 9, prs: 600, issues: 0, total: 609 } } })
  const state = M.updateStateCache(legacy, "2026-12-08",
    { commits: 0, prs: 0, issues: 0, total: 0 }, "author-scope-2:joshuaswarren", null)
  assert.equal(state.days["2026-12-07"], undefined)
  assert.equal(state.filter, "author-scope-2:joshuaswarren")
})

test("updateStateCache: the same tag keeps earlier days", () => {
  const same = JSON.stringify({ version: 2, filter: "author-scope-2:joshuaswarren",
    days: { "2026-12-06": { commits: 1, prs: 2, issues: 0, total: 3 } } })
  const state = M.updateStateCache(same, "2026-12-08",
    { commits: 1, prs: 0, issues: 0, total: 1 }, "author-scope-2:joshuaswarren", null)
  assert.deepEqual(state.days["2026-12-06"], { commits: 1, prs: 2, issues: 0, total: 3 })
  assert.equal(state.days["2026-12-08"].total, 1)
})

test("updateStateCache: the backfill writes the recomputed days beside today", () => {
  const state = M.updateStateCache("{}", "2026-12-08",
    { commits: 1, prs: 0, issues: 0, total: 1 }, "author-scope-2:joshuaswarren",
    { "2026-12-07": { commits: 12, prs: 272, issues: 0, total: 284 } })
  assert.deepEqual(state.days["2026-12-07"], { commits: 12, prs: 272, issues: 0, total: 284 })
  assert.equal(state.days["2026-12-08"].total, 1)
})

test("updateStateCache: the backfill never clobbers today's locally-augmented row (bar == strip)", () => {
  // Kilo PRRT_kwDOT-yik87BWymT: the backfill's today entry is the GitHub-only
  // total_count row; cnts adds local commits. Today must keep the augmented
  // row so the bar's number equals the week strip's today cell.
  const cnts = { commits: 3, prs: 174, issues: 1, total: 178 } // 2 local commits on top of 173+1
  const backfill = { "2026-12-08": { commits: 1, prs: 174, issues: 1, total: 176 },
                     "2026-12-07": { commits: 0, prs: 283, issues: 0, total: 283 } }
  const state = M.updateStateCache("{}", "2026-12-08", cnts, "author-scope-3:joshuaswarren", backfill)
  assert.deepEqual(state.days["2026-12-08"], cnts, "today keeps the locally-augmented row")
  assert.deepEqual(state.days["2026-12-07"], backfill["2026-12-07"], "yesterday keeps the totals row")
  // the equality the bar and the strip both read:
  assert.equal(state.days["2026-12-08"].total, cnts.total)
})

test("the search window spans yesterday: items before today's boundary are still delivered", () => {
  // Panel.qml:242 history — mergeItems over today's dayStart drops yesterday's
  // items, which is why the backfill merge must window against yesterday's
  // boundary. The totals model made item bucketing obsolete, but the window
  // fact this test pins still holds.
  const todayStart = M.dayStartMs(Date.parse(new Date(2026, 11, 8, 1, 0, 0).toISOString()), "00:00")
  const yesterdayItem = { type: "pr", ts: Date.parse(new Date(2026, 11, 7, 23, 30, 0).toISOString()), url: "https://github.com/a/b/pull/1" }
  const todayItem = { type: "pr", ts: Date.parse(new Date(2026, 11, 8, 2, 0, 0).toISOString()), url: "https://github.com/a/b/pull/2" }
  const clipped = M.mergeItems([[yesterdayItem, todayItem]], todayStart)
  assert.deepEqual(clipped, [todayItem])
  const full = M.mergeItems([[yesterdayItem, todayItem]], todayStart - M.msPerDay())
  assert.equal(full.length, 2)
  assert.deepEqual(full.map(i => i.url), [todayItem.url, yesterdayItem.url])
})

test("dayCountsFromTotals: exact counts past 100 items per day, multi-day", () => {
  // #10408 page-2 regression: items[] truncates at 100, total_count does not.
  // Dec 7 = 283 PRs, Dec 8 = 174 PRs so far — the numbers Joshua actually saw.
  const counts = M.dayCountsFromTotals(
    { "2026-12-07": 283, "2026-12-08": 174 },
    { "2026-12-08": 2 },
    {},
    keyFor(new Date(2026, 11, 8)), "00:00")
  assert.deepEqual(counts["2026-12-07"], { commits: 0, prs: 283, issues: 0, total: 283 })
  assert.deepEqual(counts["2026-12-08"], { commits: 0, prs: 174, issues: 2, total: 176 })
})

test("dayCountsFromTotals: refuses days outside the fetch window and negative counts", () => {
  const counts = M.dayCountsFromTotals(
    { "2026-12-07": 283, "2026-12-05": 50, "2026-12-08": -5 },
    { "2026-12-09": 3, "2026-12-07": 2 },
    null,
    keyFor(new Date(2026, 11, 8)), "00:00")
  assert.equal(Object.keys(counts).sort().join(","), "2026-12-07", "a day with only a negative count is absent")
  assert.deepEqual(counts["2026-12-07"], { commits: 0, prs: 283, issues: 2, total: 285 })
  assert.equal(counts["2026-12-05"], undefined, "two days back is outside the window")
  assert.equal(counts["2026-12-09"], undefined, "tomorrow is outside the window")
})



test("dayIsoRange bounds a local logical day, not a UTC day", () => {
  // wAY finding on #7: bare D..D search ranges are UTC days; evening items
  // must attribute to the local logical day the cells bucket by. An 18:00
  // boundary day runs 18:00 -> next-day 18:00 local wall clock.
  const start = M.dayStartMs(Date.parse(new Date(2026, 11, 8, 19, 0, 0).toISOString()), "18:00")
  const range = M.dayIsoRange(start, "18:00")
  assert.ok(range.includes(".."), "start..end shape")
  const [s, e] = range.split("..")
  assert.ok(s.includes("T18:00:00"), "range starts at the boundary: " + s)
  assert.ok(e.includes("T18:00:00"), "range ends at the next boundary: " + e)
  const off = new Date(start).getTimezoneOffset()
  const sign = off <= 0 ? "+" : "-"
  const abs = Math.abs(off)
  const hh = String(Math.floor(abs / 60)).padStart(2, "0")
  const mm = String(abs % 60).padStart(2, "0")
  assert.ok(s.includes(sign + hh + ":" + mm), "local offset present: " + s)
  const spanHours = (Date.parse(e) - Date.parse(s)) / 3600000
  assert.ok(spanHours === 23 || spanHours === 24 || spanHours === 25, "DST-safe 24 h day, got " + spanHours)
})

test("local-commits.sh counts only commits GitHub's search cannot see (origin/HEAD delta)", () => {
  // wAY finding on #7: 'git log --all' includes pushed commits that the
  // commit-search total_count already counts, so the bar double-counted a
  // pushed commit. The script must exclude everything reachable from
  // origin/HEAD (GitHub indexes the default branch) and keep commits of
  // origin-less repos (GitHub cannot see them at all).
  const g = (...args) => execFileSync("git", args, { stdio: ["ignore", "pipe", "pipe"] })
  const base = mkdtempSync(join(tmpdir(), "shiplog-lc-"))
  const work = join(base, "w")
  g("init", "-b", "main", work)
  g("-C", work, "config", "user.email", "josh@example.test")
  g("-C", work, "config", "user.name", "Josh")
  g("-C", work, "config", "commit.gpgsign", "false") // a host-global gpgsign must not fail scratch commits
  g("-C", work, "config", "core.hooksPath", join(base, "no-hooks")) // the host identity-guard hook is for real commits; scratch repos are exempt
  const commit = (msg) => {
    writeFileSync(join(work, msg + ".txt"), msg)
    g("-C", work, "add", "-A")
    g("-C", work, "commit", "-q", "-m", msg)
    return g("-C", work, "rev-parse", "HEAD").toString().trim()
  }
  const pushed = commit("pushed")
  g("clone", "--quiet", "--bare", work, join(base, "o.git"))
  g("-C", work, "remote", "add", "origin", join(base, "o.git"))
  g("-C", work, "fetch", "-q", "origin")
  g("-C", work, "remote", "set-head", "origin", "-a")
  // the refs are in place; point the URL at a GitHub one so the mirror phase
  // exercises the remote-host gate (the exclusion applies to GitHub origins only)
  g("-C", work, "remote", "set-url", "origin", "https://github.com/josh/example.git")
  const unpushed = commit("unpushed")
  const lone = join(base, "lone")
  g("init", "-b", "main", lone)
  g("-C", lone, "config", "user.email", "josh@example.test")
  g("-C", lone, "config", "user.name", "Josh")
  g("-C", lone, "config", "commit.gpgsign", "false")
  g("-C", lone, "config", "core.hooksPath", join(base, "no-hooks"))
  writeFileSync(join(lone, "x.txt"), "x")
  g("-C", lone, "add", "-A")
  g("-C", lone, "commit", "-q", "-m", "lonely")
  const out = execFileSync("bash", [join(root, "scripts", "local-commits.sh"), "--github-mirror", "0", base],
    { stdio: ["ignore", "pipe", "pipe"] }).toString()
  const shas = out.split("\n").filter(Boolean).map((l) => l.split("\t")[0])
  assert.ok(!shas.includes(pushed), "a commit reachable from origin/HEAD is GitHub-visible: excluded")
  assert.ok(shas.includes(unpushed), "an unpushed commit is the local delta: kept")
  assert.equal(shas.filter((s) => s === g("-C", lone, "rev-parse", "HEAD").toString().trim()).length, 1,
    "an origin-less repo's commit is kept")
  // Codex P2 on #9: without the mirror flag (a local-only source) the script
  // must keep every local commit - nothing else counts them
  const localOnly = execFileSync("bash", [join(root, "scripts", "local-commits.sh"), "0", base],
    { stdio: ["ignore", "pipe", "pipe"] }).toString()
  const localShas = localOnly.split("\n").filter(Boolean).map((l) => l.split("\t")[0])
  assert.ok(localShas.includes(pushed), "a local-only source keeps origin-tracked commits")
  assert.ok(localShas.includes(unpushed), "a local-only source keeps unpushed commits")
  // and a non-GitHub origin has no search to replace it: kept even with the flag.
  // Same refs as the mirror phase - only the origin URL stops being a GitHub one.
  g("-C", work, "remote", "set-url", "origin", "/tmp/not-github.git")
  const flagged = execFileSync("bash", [join(root, "scripts", "local-commits.sh"), "--github-mirror", "0", base],
    { stdio: ["ignore", "pipe", "pipe"] }).toString()
  const flaggedShas = flagged.split("\n").filter(Boolean).map((l) => l.split("\t")[0])
  assert.ok(flaggedShas.includes(unpushed), "a non-GitHub origin keeps the unpushed delta")
  assert.ok(flaggedShas.includes(pushed), "a non-GitHub origin keeps origin-tracked commits too")
  g("-C", work, "remote", "set-url", "origin", join(base, "o.git"))
})

test("pollDue: one poll per interval across panel instances", () => {
  // w7C on the M5 Max: 4 Quickshell Panel roots each polled, 4x the searches.
  // The lease decision is pure so every instance agrees on who polls.
  const interval = 5 * 60000
  assert.equal(M.pollDue(0, 1000, interval), true, "never polled: poll")
  assert.equal(M.pollDue(1000, 1000 + interval - 1, interval), false, "inside the interval: adopt")
  assert.equal(M.pollDue(1000, 1000 + interval, interval), true, "interval reached: poll")
  assert.equal(M.pollDue("junk", 1000, interval), true, "a corrupt stamp polls")
  assert.equal(M.pollDue(1000, 1000, 0), true, "a zero interval polls (misconfig never wedges)")
})

test("shared-fetch: publish notifies subscribers once and unsubscribe stops them", () => {
  // Main P2 on #9: panels 2..4 boot before the poller's first fetch lands, so
  // adoption must happen on publish, not only on their own poll ticks.
  const source = readFileSync(join(root, "shared-fetch.js"), "utf8").replace(/\.pragma library\n/, "")
  const sandbox = {}
  vm.runInNewContext(source + "\nthis.Shared = { claimPoll, lastPollMs, subscribe, unsubscribe, publish, results, publishLogin, login }", sandbox)
  const S = sandbox.Shared
  const seen = []
  const listener = (r) => seen.push(r)
  S.subscribe(listener)
  S.publish({ prCounts: null, prItems: [] })
  assert.deepEqual(seen, [{ prCounts: null, prItems: [] }], "the subscriber got the published blob")
  assert.equal(S.results(), seen[0])
  S.unsubscribe(listener)
  S.publish({ prCounts: {} })
  assert.equal(seen.length, 1, "an unsubscribed listener is not called")
  const throwing = () => { throw new Error("bad sibling") }
  S.subscribe(throwing)
  S.subscribe(listener)
  S.publish({ prCounts: {} })
  assert.equal(seen.length, 2, "one throwing sibling never blocks the others")
  assert.equal(S.login(), "")
  S.publishLogin("joshuaswarren")
  assert.equal(S.login(), "joshuaswarren")
})
