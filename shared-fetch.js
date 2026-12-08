.pragma library
// One fetch lease per Quickshell process: Quickshell builds one Panel root per
// monitor/workspace, so four Panel instances each ran their own poll burst and
// four separate gh api search bursts fired per interval (w7C, live on the M5
// Max: 24 of 30 searches/min). The first refresh to claim the lease runs the
// real fetches and publishes its outputs here; the other instances adopt the
// published blob instead of fetching. A .pragma library file is one shared
// object for every importer in the process, so this is the whole coordination.

var _lastPollMs = 0
var _results = null
var _login = ""
var _listeners = []

function lastPollMs() { return _lastPollMs }

function claimPoll(nowMs) { _lastPollMs = nowMs }

function subscribe(fn) {
  if (fn && _listeners.indexOf(fn) === -1) _listeners.push(fn)
}

function unsubscribe(fn) {
  var i = _listeners.indexOf(fn)
  if (i !== -1) _listeners.splice(i, 1)
}

function publish(results) {
  _results = results
  // notify the boot-order siblings: panels 2..4 come up before the poller's
  // first async fetch lands, so adoption must also happen on publish, not
  // only on their own poll ticks (Main P2 on #9)
  var listeners = _listeners.slice()
  for (var i = 0; i < listeners.length; i++) {
    try { listeners[i](results) } catch (e) { /* one bad listener never blocks the rest */ }
  }
}

function results() { return _results }

function publishLogin(login) { _login = login }

function login() { return _login }
