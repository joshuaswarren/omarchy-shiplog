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

function lastPollMs() { return _lastPollMs }

function claimPoll(nowMs) { _lastPollMs = nowMs }

function publish(results) { _results = results }

function results() { return _results }

function publishLogin(login) { _login = login }

function login() { return _login }
