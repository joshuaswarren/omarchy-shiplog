// Pure data logic for the Shiplog bar widget: day-boundary math, GitHub REST
// search parsing, dedup, grouping, week-strip cache, and the Markdown
// recap. Plain script, no module syntax: the same file loads as a QML
// JavaScript resource for the panel and runs under node:vm for unit tests.

var MS_PER_DAY = 86400000

// One day in ms, exported for the panel's window math (QML cannot read the
// plain var directly).
function msPerDay() {
  return MS_PER_DAY
}

// Single-letter weekday labels, index matching Date.getDay() (0 = Sunday).
var WEEKDAY_LETTERS = ["S", "M", "T", "W", "T", "F", "S"]

function pad2(value) {
  var n = Number(value)
  return (n < 10 ? "0" : "") + n
}

// "HH:MM" with 00-23 hours and 00-59 minutes; anything else is midnight.
function parseBoundary(boundary) {
  var m = /^(\d{2}):(\d{2})$/.exec(String(boundary === undefined || boundary === null ? "" : boundary))
  if (!m) return { h: 0, m: 0 }
  var h = Number(m[1]), min = Number(m[2])
  if (h > 23 || min > 59) return { h: 0, m: 0 }
  return { h: h, m: min }
}

function pollDue(lastPollMs, nowMs, intervalMs) {
  var last = Number(lastPollMs)
  if (!isFinite(last) || last <= 0) return true
  var now = Number(nowMs)
  var interval = Number(intervalMs)
  if (!isFinite(now) || !isFinite(interval) || interval <= 0) return true
  return now - last >= interval
}

function formatDayKey(date) {
  return date.getFullYear() + "-" + pad2(date.getMonth() + 1) + "-" + pad2(date.getDate())
}

// Local ISO stamp with numeric offset ("2026-12-08T00:00:00-06:00") — the form
// GitHub search accepts in qualified ranges.
function isoStamp(ms) {
  var d = new Date(Number(ms))
  if (isNaN(d.getTime())) return ""
  var off = -d.getTimezoneOffset()
  var sign = off < 0 ? "-" : "+"
  var abs = Math.abs(off)
  return formatDayKey(d) + "T" + pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds()) + sign + pad2(Math.floor(abs / 60)) + ":" + pad2(abs % 60)
}

// The boundary time one calendar day after startMs, DST-safe (a 23/25 h day
// ends at the next day's boundary wall clock, not blindly +86400000).
function dayEndMs(startMs, boundary) {
  var d = new Date(Number(startMs))
  if (isNaN(d.getTime())) return NaN
  var b = parseBoundary(boundary)
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 1, b.h, b.m, 0, 0).getTime()
}

// Qualified range for the search APIs: the local logical day [startMs,
// dayEndMs) expressed in local-offset ISO stamps, so a UTC-indexed
// `merged:`/`closed:`/`author-date:` query attributes items to the same
// logical day the panel buckets by (wAY finding on #7: unqualified D..D
// ranges are UTC days and skew every non-UTC cell).
function dayIsoRange(startMs, boundary) {
  var end = dayEndMs(startMs, boundary)
  var s = isoStamp(startMs)
  return s && isFinite(end) ? s + ".." + isoStamp(end) : ""
}

// Local calendar date of a "YYYY-MM-DD" string, or null when malformed.
function parseDayKey(key) {
  var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key === undefined || key === null ? "" : key))
  if (!m) return null
  var d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return isNaN(d.getTime()) ? null : d
}

// Start of the logical day containing nowMs. When the wall clock has not yet
// reached the boundary (night owl rolling past midnight), the logical day
// began yesterday at the boundary.
function dayStartMs(nowMs, boundary) {
  var ms = Number(nowMs)
  if (!isFinite(ms)) return NaN
  var b = parseBoundary(boundary)
  var d = new Date(ms)
  var start = new Date(d.getFullYear(), d.getMonth(), d.getDate(), b.h, b.m, 0, 0)
  if (start.getTime() > ms) {
    start = new Date(d.getFullYear(), d.getMonth(), d.getDate() - 1, b.h, b.m, 0, 0)
  }
  return start.getTime()
}

function dayKey(tsMs, boundary) {
  var start = dayStartMs(tsMs, boundary)
  if (isNaN(start)) return ""
  return formatDayKey(new Date(start))
}

function tsFromIso(value) {
  if (value === undefined || value === null || value === "") return NaN
  var t = Date.parse(String(value))
  return isNaN(t) ? NaN : t
}

// JSON.parse that yields a REST search body's items[] or nothing; every
// consumer treats garbage as "no data" and keeps the last good state
// instead of throwing.
function safeParseSearchItems(jsonText) {
  if (typeof jsonText !== "string") return []
  try {
    var parsed = JSON.parse(jsonText)
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return []
    return Array.isArray(parsed.items) ? parsed.items : []
  } catch (e) {
    return []
  }
}

// "https://api.github.com/repos/OWNER/NAME" -> "OWNER/NAME"; anything else "".
function repoFromRepositoryUrl(url) {
  var text = String(url === undefined || url === null ? "" : url)
  var at = text.indexOf("/repos/")
  return at === -1 ? "" : text.slice(at + 7)
}

// A search item counts only when GitHub itself attributes it to `login`.
// The author: qualifier is the query's own filter, but a wrong or missing
// qualifier once counted whole orgs (the M5 widget counted 600+ PRs from
// other maintainers): the panel trusts only items whose author login the
// response names exactly. An empty login counts nothing — a misconfigured
// widget must show zero, not everyone's work. Logins compare without case:
// GitHub accounts are case-insensitive, so a config that spells
// JoshuaSWarren still matches the API's canonical joshuaswarren.
function authoredBy(items, login) {
  var want = String(login === undefined || login === null ? "" : login).toLowerCase()
  if (want === "") return []
  var out = []
  for (var i = 0; i < items.length; i++) {
    var entry = items[i]
    if (!entry || typeof entry !== "object") continue
    var who = entry.user && typeof entry.user === "object" ? String(entry.user.login || "") : ""
    if (who !== "" && who.toLowerCase() === want) out.push(entry)
  }
  return out
}

// /search/issues response body: one shared item shape for PRs and issues.
// ts falls back merged_at -> closed_at -> updated_at; an item with no
// parsable timestamp is dropped rather than shipped with NaN.
function normalizeSearchIssueItems(jsonText, type, login) {
  var list = authoredBy(safeParseSearchItems(jsonText), login)
  var out = []
  for (var i = 0; i < list.length; i++) {
    var entry = list[i]
    if (!entry || typeof entry !== "object") continue
    var ts = NaN
    if (type === "pr" && entry.pull_request && typeof entry.pull_request === "object") {
      ts = tsFromIso(entry.pull_request.merged_at)
    }
    if (isNaN(ts)) ts = tsFromIso(entry.closed_at)
    if (isNaN(ts)) ts = tsFromIso(entry.updated_at)
    if (isNaN(ts)) continue
    out.push({
      type: type,
      repo: repoFromRepositoryUrl(entry.repository_url),
      title: String(entry.title === undefined || entry.title === null ? "" : entry.title),
      url: entry.html_url ? String(entry.html_url) : null,
      ts: ts,
      sha: null
    })
  }
  return out
}

function normalizeSearchPrs(jsonText, login) {
  return normalizeSearchIssueItems(jsonText, "pr", login)
}

function normalizeSearchIssues(jsonText, login) {
  return normalizeSearchIssueItems(jsonText, "issue", login)
}

// /search/commits response body. Commit search indexes default branches
// only; any-branch and non-GitHub coverage comes from the local source.
// The same author rule as the issue searches: GitHub must attribute the
// commit to `login` (entry.author.login, the GitHub user — not the git
// author name inside entry.commit.author) before it counts.
function normalizeSearchCommits(jsonText, login) {
  var want = String(login === undefined || login === null ? "" : login).toLowerCase()
  var list = safeParseSearchItems(jsonText)
  if (want === "") return []
  var kept = []
  for (var i = 0; i < list.length; i++) {
    var entry = list[i]
    if (!entry || typeof entry !== "object") continue
    var who = entry.author && typeof entry.author === "object" ? String(entry.author.login || "") : ""
    if (who !== "" && who.toLowerCase() === want) kept.push(entry)
  }
  list = kept
  var out = []
  for (var i = 0; i < list.length; i++) {
    var entry = list[i]
    if (!entry || typeof entry !== "object") continue
    var sha = String(entry.sha || "")
    if (!sha) continue
    var commit = entry.commit && typeof entry.commit === "object" ? entry.commit : null
    var ts = NaN
    if (commit && commit.author && typeof commit.author === "object") {
      ts = tsFromIso(commit.author.date)
    }
    if (isNaN(ts)) continue
    var message = commit ? String(commit.message === undefined || commit.message === null ? "" : commit.message) : ""
    var repo = ""
    if (entry.repository && typeof entry.repository === "object" && entry.repository.full_name) {
      repo = String(entry.repository.full_name)
    } else {
      repo = repoFromRepositoryUrl(entry.repository_url)
    }
    out.push({
      type: "commit",
      repo: repo,
      title: message.split("\n")[0],
      url: entry.html_url ? String(entry.html_url) : null,
      ts: ts,
      sha: sha
    })
  }
  return out
}

// local-commits.sh output: one line per commit, tab-separated
// sha, epoch seconds, subject, absolute repo path. The subject itself may
// contain tabs, so the repo path is the LAST field and the subject is
// everything between the epoch and it.
function normalizeLocalCommits(tsvText) {
  var lines = String(tsvText === undefined || tsvText === null ? "" : tsvText).split("\n")
  var out = []
  for (var i = 0; i < lines.length; i++) {
    if (lines[i] === "") continue
    var parts = lines[i].split("\t")
    if (parts.length < 4) continue
    var epoch = Number(parts[1])
    if (!parts[0] || !isFinite(epoch)) continue
    out.push({
      type: "commit",
      repo: parts[parts.length - 1],
      title: parts.slice(2, parts.length - 1).join("\t"),
      url: null,
      ts: epoch * 1000,
      sha: parts[0]
    })
  }
  return out
}

function stableSortByTsDesc(items) {
  var indexed = []
  for (var i = 0; i < items.length; i++) indexed.push({ item: items[i], i: i })
  indexed.sort(function (a, b) { return b.item.ts - a.item.ts || a.i - b.i })
  var out = []
  for (var k = 0; k < indexed.length; k++) out.push(indexed[k].item)
  return out
}

// Flatten, keep only items at or after the logical day start, dedup commits
// by sha and prs/issues by url (first occurrence wins), newest first.
function mergeItems(listOfLists, dayStartMs2) {
  var lists = listOfLists || []
  var flat = []
  for (var i = 0; i < lists.length; i++) {
    var list = lists[i]
    if (!list || typeof list.length !== "number") continue
    for (var k = 0; k < list.length; k++) {
      var item = list[k]
      if (!item || typeof item.ts !== "number" || !isFinite(item.ts)) continue
      if (item.ts < dayStartMs2) continue
      flat.push(item)
    }
  }
  var sorted = stableSortByTsDesc(flat)
  var out = []
  var seenSha = {}, seenUrl = {}
  for (var s = 0; s < sorted.length; s++) {
    var it = sorted[s]
    if (it.type === "commit" && it.sha) {
      if (seenSha[it.sha]) continue
      seenSha[it.sha] = true
    } else if (it.url) {
      if (seenUrl[it.url]) continue
      seenUrl[it.url] = true
    }
    out.push(it)
  }
  return out
}

// Groups keyed by repo, ordered by each group's newest item; items keep their
// incoming (newest-first) order.
function groupByRepo(items) {
  var list = items || []
  var order = [], byRepo = {}
  for (var i = 0; i < list.length; i++) {
    var item = list[i]
    if (!item) continue
    var repo = String(item.repo === undefined || item.repo === null ? "" : item.repo)
    if (!Object.prototype.hasOwnProperty.call(byRepo, repo)) {
      byRepo[repo] = []
      order.push(repo)
    }
    byRepo[repo].push(item)
  }
  var groups = []
  for (var g = 0; g < order.length; g++) {
    groups.push({ repo: order[g], items: byRepo[order[g]] })
  }
  groups.sort(function (a, b) {
    return newestTs(b.items) - newestTs(a.items) || order.indexOf(a.repo) - order.indexOf(b.repo)
  })
  return groups
}

function newestTs(items) {
  var newest = -Infinity
  for (var i = 0; i < items.length; i++) {
    if (typeof items[i].ts === "number" && items[i].ts > newest) newest = items[i].ts
  }
  return newest
}

function counts(items) {
  var list = items || []
  var c = { commits: 0, prs: 0, issues: 0, total: 0 }
  for (var i = 0; i < list.length; i++) {
    var item = list[i]
    if (!item) continue
    if (item.type === "commit") c.commits++
    else if (item.type === "pr") c.prs++
    else if (item.type === "issue") c.issues++
    else continue
    c.total++
  }
  return c
}

function cacheNumber(value) {
  var n = Number(value)
  return isFinite(n) ? n : 0
}

// Tolerant StateFile update: empty or corrupt text starts fresh, the day's
// counts are written, and anything older than 14 days is dropped.
//
// `filterTag` names the counting rules the numbers were produced under (the
// author login plus a scope revision). Days counted under a different tag are
// not comparable — the M5 widget once cached 600+ merged PRs counted across
// whole orgs — so a tag change invalidates every stored day. `backfill`
// carries the live merged counts for days the search window still covers
// (today and yesterday), so the corrected numbers land in the same write
// instead of the strip showing zeros for days it could have recomputed.
function updateStateCache(stateText, key, cnts, filterTag, backfill) {
  var state = null
  if (typeof stateText === "string" && stateText !== "") {
    var parsed = safeParseState(stateText)
    if (parsed) state = parsed
  }
  if (!state) state = { version: 2, days: {}, filter: "" }
  state.version = 2
  var tag = String(filterTag === undefined || filterTag === null ? "" : filterTag)
  if (state.filter !== tag) {
    state.days = {}
    state.filter = tag
  }
  // Backfill first, today's row last: the backfill's today entry is the
  // GitHub-only total_count row, while `cnts` adds local commits on top —
  // writing today after the backfill keeps the bar's number and the week
  // strip's today cell the same (Kilo, PRRT_kwDOT-yik87BWymT). Yesterday has
  // no local additions, so the totals row stands as written.
  if (backfill && typeof backfill === "object") {
    for (var day in backfill) {
      if (Object.prototype.hasOwnProperty.call(backfill, day) && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
        state.days[day] = {
          commits: cacheNumber(backfill[day].commits),
          prs: cacheNumber(backfill[day].prs),
          issues: cacheNumber(backfill[day].issues),
          total: cacheNumber(backfill[day].total)
        }
      }
    }
  }
  if (typeof key === "string" && /^\d{4}-\d{2}-\d{2}$/.test(key)) {
    state.days[key] = {
      commits: cacheNumber(cnts && cnts.commits),
      prs: cacheNumber(cnts && cnts.prs),
      issues: cacheNumber(cnts && cnts.issues),
      total: cacheNumber(cnts && cnts.total)
    }
  }
  var cutoff = parseDayKey(key)
  if (cutoff) {
    cutoff.setDate(cutoff.getDate() - 14)
    var cutoffKey = formatDayKey(cutoff)
    for (var old in state.days) {
      if (Object.prototype.hasOwnProperty.call(state.days, old) && old < cutoffKey) delete state.days[old]
    }
  }
  return state
}

function safeParseState(stateText) {
  try {
    var parsed = JSON.parse(stateText)
    if (parsed && typeof parsed === "object" &&
        parsed.days && typeof parsed.days === "object") {
      return { version: 2, days: parsed.days, filter: typeof parsed.filter === "string" ? parsed.filter : "" }
    }
  } catch (e) {}
  return null
}

// Per-day exact counts from the search APIs' total_count (author-scope-3):
// one closed-dated range query per source per day, so a day with more than
// 100 items still counts exactly — items[] truncates at 100, total_count
// does not. Maps are {dayKey: count}; days absent from every map are left
// out, and only todayKey and the day before it may appear (the fetch window).
function dayCountsFromTotals(prs, issues, commits, todayKey, boundary) {
  var today = parseDayKey(todayKey)
  if (!today) return {}
  var b = parseBoundary(boundary)
  var yesterday = new Date(today.getFullYear(), today.getMonth(), today.getDate() - 1, b.h, b.m, 0, 0)
  var out = {}
  var sources = [prs, issues, commits]
  var fields = ["prs", "issues", "commits"]
  for (var s = 0; s < sources.length; s++) {
    var map = sources[s]
    if (!map || typeof map !== "object") continue
    for (var key in map) {
      if (!Object.prototype.hasOwnProperty.call(map, key)) continue
      if (key !== todayKey && key !== formatDayKey(yesterday)) continue
      var n = Number(map[key])
      if (!isFinite(n) || n < 0) continue
      var row = out[key] || (out[key] = { commits: 0, prs: 0, issues: 0, total: 0 })
      row[fields[s]] = n
      row.total += n
    }
  }
  return out
}

// The seven logical days ending at todayKey, oldest first. Day keys step back
// from todayKey's boundary instant so a non-midnight boundary stays aligned.
function weekStrip(stateObj, todayKey, boundary) {
  var days = {}
  if (stateObj && typeof stateObj === "object" &&
      stateObj.days && typeof stateObj.days === "object") {
    days = stateObj.days
  }
  var base = parseDayKey(todayKey)
  if (!base) return []
  var b = parseBoundary(boundary)
  var out = []
  for (var back = 6; back >= 0; back--) {
    var d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - back, b.h, b.m, 0, 0)
    var key = formatDayKey(d)
    var day = days[key]
    var count = (day && typeof day.total === "number" && isFinite(day.total)) ? day.total : 0
    out.push({ key: key, label: WEEKDAY_LETTERS[d.getDay()], count: count, isToday: key === todayKey })
  }
  return out
}

// Absolute recap directory + logical day key -> "<dir>/<key>.md", or "" when
// either input is unsafe. dir must be absolute with no "." or ".." segments;
// key must parse as a calendar day via parseDayKey.
function recapFilePath(dir, key) {
  if (dir === undefined || dir === null || key === undefined || key === null) return ""
  var dirStr = String(dir)
  var keyStr = String(key)
  if (dirStr.length === 0 || /^\s+$/.test(dirStr)) return ""
  if (dirStr.charAt(0) !== "/") return ""
  if (!parseDayKey(keyStr)) return ""
  while (dirStr.length > 1 && dirStr.charAt(dirStr.length - 1) === "/") {
    dirStr = dirStr.slice(0, -1)
  }
  var parts = dirStr.split("/")
  for (var i = 1; i < parts.length; i++) {
    if (parts[i] === "" || parts[i] === "." || parts[i] === "..") return ""
  }
  return dirStr + "/" + keyStr + ".md"
}

// "Copy day as Markdown" recap: header, one section per repo, linked rows
// (bare rows for local-only commits, whose url is null). Titles and repo
// names are third-party data, so markdown metacharacters are escaped and only
// http(s) urls are emitted as links; anything else degrades to a bare row.
function escapeMarkdown(value) {
  return String(value === undefined || value === null ? "" : value)
    .replace(/\\/g, "\\\\")
    .replace(/\[/g, "\\[")
    .replace(/\]/g, "\\]")
}

function markdownRecap(items, dateLabel) {
  var lines = ["# Shipped " + String(dateLabel === undefined || dateLabel === null ? "" : dateLabel)]
  var groups = groupByRepo(items)
  if (groups.length === 0) {
    lines.push("Nothing shipped.")
    return lines.join("\n") + "\n"
  }
  for (var g = 0; g < groups.length; g++) {
    lines.push("")
    lines.push("## " + escapeMarkdown(groups[g].repo))
    for (var i = 0; i < groups[g].items.length; i++) {
      var item = groups[g].items[i]
      var title = escapeMarkdown(item.title)
      if (item.url && /^https?:\/\//i.test(String(item.url))) {
        lines.push("- [" + title + "](" + String(item.url) + ")")
      } else {
        lines.push("- " + title)
      }
    }
  }
  return lines.join("\n") + "\n"
}
