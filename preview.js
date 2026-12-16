const { Atem } = require('atem-connection')
const fs = require('fs')
const path = require('path')
const { spawn, spawnSync } = require('child_process')
const express = require('express')
const WebSocket = require('ws')

const VERSION = require('./package.json').version
const PORT = 3001
const SERVICE = "ccu-preview"

const app = express()
app.use(express.json())

const CONFIG_FILE = path.join(__dirname, "config.json")

// =====================================================
// SHARED STATE
// Declared first so logging/broadcasting is safe at any point during startup.
// =====================================================
let wss = null
let atemConnected = false
let gpioStatus = "Starting"        // shown in the web UI
let pressed = {}                    // panel index -> true while the contact is closed
let lastTrigger = {}                // panel index -> time of last accepted press
let lastAction = null               // text of the last press, for the web UI

// GPIO pins that are safe to use as inputs on a Raspberry Pi 4
// (no I2C, SPI, UART or boot-strap pins)
const SAFE_GPIO = [4, 5, 6, 16, 17, 22, 23, 24, 25, 26, 27]
// Physical 40-pin header position of each of those GPIOs
const HEADER_PIN = { 4: 7, 5: 29, 6: 31, 16: 36, 17: 11, 22: 15, 23: 16, 24: 18, 25: 22, 26: 37, 27: 13 }
const MAX_PANELS = SAFE_GPIO.length
const LOG_SIZES = [200, 500, 1000, 2000]
const DEFAULT_LOG_SIZE = 500
const PRESS_LOCKOUT_MS = 300        // ignore repeat presses on the same panel within this time

// =====================================================
// CONFIG
// =====================================================
let config = {
    atemIP: "192.168.1.100",
    gpioChip: "gpiochip0",
    target: { type: "me", me: 0, aux: 0 },
    panels: [
        { name: "Panel 1", gpio: 17, input: 1, enabled: true },
        { name: "Panel 2", gpio: 27, input: 2, enabled: true },
        { name: "Panel 3", gpio: 22, input: 3, enabled: true },
        { name: "Panel 4", gpio: 23, input: 4, enabled: true },
        { name: "Panel 5", gpio: 24, input: 5, enabled: true },
        { name: "Panel 6", gpio: 25, input: 6, enabled: true }
    ]
}

function logLimit() {
    return LOG_SIZES.includes(config.logLines) ? config.logLines : DEFAULT_LOG_SIZE
}

function saveConfig() {
    fs.writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2))
    log("Config saved")
}

// =====================================================
// LOGGING
// =====================================================
let logs = []

function log(msg) {
    const line = `[${new Date().toLocaleTimeString()}] ${msg}`
    console.log(line)
    logs.push(line)
    while (logs.length > logLimit()) logs.shift()
    send({ type: "log", line })
}

// =====================================================
// ATEM
// =====================================================
const atem = new Atem()

function connectAtem() {
    log(`Connecting to ATEM at ${config.atemIP}...`)
    atem.connect(config.atemIP)
}

atem.on('connected', () => {
    atemConnected = true
    const info = atem.state && atem.state.info
    const model = info && info.productIdentifier ? ` (${info.productIdentifier})` : ""
    log(`Connected to ATEM${model}`)
    sendState()
})

atem.on('disconnected', () => {
    atemConnected = false
    log("ATEM disconnected")
    sendState()
    // atem-connection reconnects on its own
})

// Keep the web UI's "currently on target" display fresh
let lastTargetSource = null
atem.on('stateChanged', () => {
    const s = currentTargetSource()
    if (s !== lastTargetSource) {
        lastTargetSource = s
        sendState()
    }
})

function caps() {
    const c = atem.state && atem.state.info && atem.state.info.capabilities
    return {
        mixEffects: c ? c.mixEffects : 0,
        auxes: c ? c.auxilliaries : 0
    }
}

function inputList() {
    const inputs = (atem.state && atem.state.inputs) || {}
    return Object.values(inputs)
        .filter(Boolean)
        .sort((a, b) => a.inputId - b.inputId)
        .map(i => ({
            id: i.inputId,
            name: i.longName || i.shortName || String(i.inputId),
            short: i.shortName || "",
            // bit 0 = Auxiliary (SourceAvailability), bit n = M/E n+1 (MeAvailability)
            aux: (i.sourceAvailability & 1) === 1,
            me: i.meAvailability || 0
        }))
}

function inputName(id) {
    const i = atem.state && atem.state.inputs && atem.state.inputs[id]
    return i ? (i.longName || i.shortName || String(id)) : String(id)
}

function targetLabel(t = config.target) {
    return t.type === "aux" ? `Aux ${t.aux + 1}` : `M/E ${t.me + 1} Preview`
}

function currentTargetSource() {
    if (!atemConnected || !atem.state || !atem.state.video) return null
    const t = config.target
    if (t.type === "aux") {
        const v = atem.state.video.auxilliaries
        return v && v[t.aux] !== undefined ? v[t.aux] : null
    }
    const me = atem.state.video.mixEffects && atem.state.video.mixEffects[t.me]
    return me ? me.previewInput : null
}

// =====================================================
// PANEL PRESS -> SWITCHER
// =====================================================
async function trigger(index, how) {
    const p = config.panels[index]
    if (!p) return
    if (!p.enabled) {
        log(`${p.name} pressed (${how}) but is disabled`)
        return
    }

    const now = Date.now()
    if (lastTrigger[index] && now - lastTrigger[index] < PRESS_LOCKOUT_MS) return
    lastTrigger[index] = now

    const t = config.target
    const what = `${p.name} -> input ${p.input} (${inputName(p.input)}) on ${targetLabel(t)}`

    if (!atemConnected) {
        log(`${what}: not sent, ATEM not connected`)
        return
    }

    try {
        if (t.type === "aux") await atem.setAuxSource(p.input, t.aux)
        else await atem.changePreviewInput(p.input, t.me)
        lastAction = `${new Date().toLocaleTimeString()}  ${what}`
        log(`${what}${how === "test" ? " (test button)" : ""}`)
    } catch (err) {
        log(`${what}: FAILED (${err.message})`)
    }
    sendState()
}

// =====================================================
// GPIO (libgpiod's gpiomon)
// =====================================================
let gpioProc = null
let gpioRestartTimer = null
let gpioStopping = false

function gpiomonVersion() {
    try {
        const r = spawnSync("gpiomon", ["--version"], { encoding: "utf8" })
        const m = ((r.stdout || "") + (r.stderr || "")).match(/v(\d+)\.(\d+)/)
        return m ? parseInt(m[1]) : null
    } catch {
        return null
    }
}

function startGpio() {
    clearTimeout(gpioRestartTimer)
    const pins = config.panels.map(p => p.gpio)
    const major = gpiomonVersion()

    if (major === null) {
        gpioStatus = "gpiomon not found (install the 'gpiod' package)"
        log(`GPIO: ${gpioStatus}. Test buttons still work.`)
        sendState()
        return
    }

    // v2: gpiomon -c CHIP -b pull-up -e both -p 10ms -F "%o %e" PINS   (%e: 1 = rising, 2 = falling)
    // v1: gpiomon -B pull-up -b -F "%o %e" CHIP PINS                   (%e: 1 = rising, 0 = falling; -b = line buffered)
    const args = major >= 2
        ? ["-c", config.gpioChip, "-b", "pull-up", "-e", "both", "-p", "10ms", "-F", "%o %e", ...pins.map(String)]
        : ["-B", "pull-up", "-b", "-F", "%o %e", config.gpioChip, ...pins.map(String)]
    const fallingCode = major >= 2 ? "2" : "0"

    gpioStopping = false
    gpioProc = spawn("stdbuf", ["-oL", "gpiomon", ...args])
    gpioStatus = `Watching GPIO ${pins.join(", ")}`
    log(`GPIO: ${gpioStatus} on ${config.gpioChip} (libgpiod v${major})`)
    sendState()

    let buf = ""
    gpioProc.stdout.on("data", (d) => {
        buf += d.toString()
        let nl
        while ((nl = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, nl).trim()
            buf = buf.slice(nl + 1)
            const m = line.match(/^(\d+)\s+(\d+)$/)
            if (!m) continue
            const pin = parseInt(m[1])
            const falling = m[2] === fallingCode
            const index = config.panels.findIndex(p => p.gpio === pin)
            if (index < 0) continue
            pressed[index] = falling
            if (falling) trigger(index, "panel")
            else sendState()
        }
    })

    let errText = ""
    gpioProc.stderr.on("data", (d) => { errText += d.toString() })

    gpioProc.on("error", (err) => {
        gpioStatus = `GPIO error: ${err.message}`
        log(gpioStatus)
    })

    gpioProc.on("close", (code) => {
        gpioProc = null
        if (gpioStopping) return
        gpioStatus = `GPIO monitor stopped${errText.trim() ? ": " + errText.trim().split("\n").pop() : ""}. Retrying in 5 s`
        log(gpioStatus)
        sendState()
        gpioRestartTimer = setTimeout(startGpio, 5000)
    })
}

function restartGpio() {
    clearTimeout(gpioRestartTimer)
    pressed = {}
    if (gpioProc) {
        gpioStopping = true
        gpioProc.once("close", () => startGpio())
        gpioProc.kill()
    } else {
        startGpio()
    }
}

// =====================================================
// WEB UI
// =====================================================
function escapeHtml(v) {
    return String(v).replace(/[&<>"']/g, ch => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]))
}

app.get('/', (req, res) => {
    res.send(`
<html>
<head>
<title>CCU Preview</title>
<style>
body { background:#111; color:#eee; font-family:Arial; padding:20px; }
.box { background:#1b1b1b; border:1px solid #333; border-radius:8px; padding:15px; margin-bottom:15px; }
input,button,select,.btn { background:#222; color:#fff; border:1px solid #444; padding:6px; font-size:13px; }
.btn { text-decoration:none; border-radius:3px; }
.btn:hover, button:hover { background:#2c2c2c; }
.ok { color:#0f0; }
.bad { color:#f33; }
.warn { color:#fc3; }
.layout { display:grid; grid-template-columns:minmax(0, 1fr) 540px; gap:15px; align-items:start; }
.layout .box { margin-bottom:0; }
.side { display:flex; flex-direction:column; gap:15px; }
.logs-box { display:flex; flex-direction:column; height:calc(100vh - 140px); min-height:300px; box-sizing:border-box; }
.box h3 { margin-top:0; }
.logs-head { display:flex; justify-content:space-between; align-items:center; margin-bottom:10px; }
.logs-head h3 { margin:0; }
.logs-box pre { flex:1; margin:0; font-size:13px; overflow:auto; white-space:pre-wrap; overflow-wrap:anywhere; }
.hint { color:#888; font-size:0.9em; margin:6px 0 0 0; }
.version { color:#666; font-size:0.8em; font-weight:normal; margin-left:8px; }
.row { margin:8px 0; }
table { border-collapse:collapse; width:100%; }
td, th { padding:4px 3px; text-align:left; font-size:13px; }
th { color:#999; font-weight:normal; }
td input[type=text] { width:90px; }
td select { max-width:150px; }
.rm { padding:4px 7px; color:#aaa; }
button:disabled { color:#666; cursor:default; }
.dot { display:inline-block; width:12px; height:12px; border-radius:50%; background:#333; border:1px solid #555; }
.dot.on { background:#0f0; box-shadow:0 0 6px #0f0; }
.savebar { margin-top:10px; display:flex; gap:10px; align-items:center; }
#saved { color:#888; font-size:0.9em; }
@media (max-width: 900px) {
    .layout { grid-template-columns:1fr; }
    .side { order:-1; }
    .logs-box { height:60vh; }
}
</style>
</head>
<body>

<h1>CCU Preview<span class="version">v${VERSION}</span></h1>

<div class="layout">

<div class="box logs-box">
<div class="logs-head">
<h3>Logs</h3>
<a class="btn" href="/logs/download">Download log</a>
</div>
<pre id="logs"></pre>
</div>

<div class="side">

<div class="box">
<h3>Switcher</h3>
IP:
<input id="ip" value="${escapeHtml(config.atemIP)}">
<button onclick="saveIP()">Save</button>
<p>Status: <span id="atem">...</span></p>
</div>

<div class="box">
<h3>Target</h3>
<div class="row"><label><input type="radio" name="ttype" value="me" onchange="markDirty(); refreshInputs()"> Preview on</label>
<select id="tme" onchange="markDirty(); refreshInputs()"></select></div>
<div class="row"><label><input type="radio" name="ttype" value="aux" onchange="markDirty(); refreshInputs()"> Aux output</label>
<select id="taux" onchange="markDirty(); refreshInputs()"></select></div>
<p class="hint">Where a panel press sends its camera. Currently on target: <b id="current">-</b></p>
</div>

<div class="box">
<h3>Panels</h3>
<table>
<tr><th></th><th>On</th><th>Name</th><th>GPIO (header pin)</th><th>Switcher input</th><th></th><th></th></tr>
<tbody id="panels"></tbody>
</table>
<div class="savebar"><button id="addPanel" onclick="addPanel()">+ Add panel</button><span id="pinCount" class="hint" style="margin:0"></span></div>
<div class="savebar"><button onclick="saveConfig()">Save panels and target</button><span id="saved"></span></div>
<p class="hint">The light shows a panel's contact is closed. Test sends that panel's camera as if pressed.</p>
</div>

<div class="box">
<h3>Status</h3>
<p>GPIO: <span id="gpio">...</span></p>
<p>Last press: <span id="last">-</span></p>
<p>Web log size:
<select id="logLines" onchange="saveLogSize(parseInt(this.value))">
${LOG_SIZES.map(n => `<option value="${n}">${n} lines</option>`).join("")}
</select></p>
</div>

</div>
</div>

<script>
const SAFE_GPIO = ${JSON.stringify(SAFE_GPIO)}
const HEADER_PIN = ${JSON.stringify(HEADER_PIN)}
const MAX_PANELS = ${MAX_PANELS}
let listChanged = false   // panels added/removed but not saved yet
let logLines = []
let logLimit = 500
let dirty = false
let state = null

function esc(v) { const d = document.createElement("div"); d.textContent = String(v); return d.innerHTML }

function renderLogs() {
    const el = document.getElementById("logs")
    const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 30
    el.textContent = logLines.join("\\n")
    if (atBottom) el.scrollTop = el.scrollHeight
}

function markDirty() {
    dirty = true
    document.getElementById("saved").textContent = "Unsaved changes"
}

function options(list, selected, label) {
    return list.map(v => '<option value="' + v + '"' + (v === selected ? " selected" : "") + '>' + esc(label(v)) + '</option>').join("")
}

function inputOptions(s, selected) {
    const t = currentTargetType()
    let found = false
    let html = s.inputs.map(i => {
        const okHere = t === "aux" ? i.aux : ((i.me >> selectedMe()) & 1) === 1
        if (i.id === selected) found = true
        return '<option value="' + i.id + '"' + (i.id === selected ? " selected" : "") + '>' +
            esc(i.id + " - " + i.name) + (okHere ? "" : " (not available)") + '</option>'
    }).join("")
    if (!found) html = '<option value="' + selected + '" selected>' + esc("Input " + selected + (s.inputs.length ? "" : " (switcher offline)")) + '</option>' + html
    return html
}

function currentTargetType() {
    const r = document.querySelector('input[name=ttype]:checked')
    return r ? r.value : "me"
}
function selectedMe() { return parseInt(document.getElementById("tme").value || "0") }

function renderConfig(s) {
    // Target
    const meCount = Math.max(s.caps.mixEffects, s.config.target.me + 1)
    const auxCount = Math.max(s.caps.auxes, s.config.target.aux + 1)
    document.getElementById("tme").innerHTML = options([...Array(meCount).keys()], s.config.target.me, v => "M/E " + (v + 1) + (s.caps.mixEffects && v >= s.caps.mixEffects ? " (not on this switcher)" : ""))
    document.getElementById("taux").innerHTML = options([...Array(auxCount).keys()], s.config.target.aux, v => "Aux " + (v + 1) + (s.caps.auxes && v >= s.caps.auxes ? " (not on this switcher)" : ""))
    document.querySelectorAll('input[name=ttype]').forEach(r => r.checked = (r.value === s.config.target.type))

    // Panels
    listChanged = false
    renderPanels(s, s.config.panels)
}

function renderPanels(s, rows) {
    document.getElementById("panels").innerHTML = rows.map((p, i) =>
        '<tr>' +
        '<td><span class="dot" id="dot' + i + '"></span></td>' +
        '<td><input type="checkbox" id="en' + i + '"' + (p.enabled ? " checked" : "") + ' onchange="markDirty()"></td>' +
        '<td><input type="text" id="nm' + i + '" value="' + esc(p.name) + '" oninput="markDirty()"></td>' +
        '<td><select id="gp' + i + '" onchange="markDirty()">' + options(SAFE_GPIO, p.gpio, v => v + " (pin " + HEADER_PIN[v] + ")") + '</select></td>' +
        '<td><select id="in' + i + '" onchange="markDirty()">' + inputOptions(s, p.input) + '</select></td>' +
        '<td><button onclick="test(' + i + ')"' + (listChanged ? ' disabled title="Save first"' : '') + '>Test</button></td>' +
        '<td><button class="rm" onclick="removePanel(' + i + ')" title="Remove panel"' + (rows.length <= 1 ? " disabled" : "") + '>&#x2715;</button></td>' +
        '</tr>').join("")
    const add = document.getElementById("addPanel")
    add.disabled = rows.length >= MAX_PANELS
    document.getElementById("pinCount").textContent = rows.length + " of " + MAX_PANELS + " free GPIO pins used"
}

// Current rows as edited in the page
function readRows() {
    const rows = []
    for (let i = 0; document.getElementById("nm" + i); i++) {
        rows.push({
            name: document.getElementById("nm" + i).value,
            enabled: document.getElementById("en" + i).checked,
            gpio: parseInt(document.getElementById("gp" + i).value),
            input: parseInt(document.getElementById("in" + i).value)
        })
    }
    return rows
}

function addPanel() {
    const rows = readRows()
    if (rows.length >= MAX_PANELS) return
    const used = rows.map(r => r.gpio)
    const gpio = SAFE_GPIO.find(g => !used.includes(g))
    const input = rows.length ? Math.max(...rows.map(r => r.input)) + 1 : 1
    rows.push({ name: "Panel " + (rows.length + 1), enabled: true, gpio, input })
    listChanged = true
    renderPanels(state, rows)
    markDirty()
}

function removePanel(i) {
    const rows = readRows()
    if (rows.length <= 1) return
    rows.splice(i, 1)
    listChanged = true
    renderPanels(state, rows)
    markDirty()
}

// Re-mark which inputs are available for the chosen target, keeping the selections
function refreshInputs() {
    if (!state) return
    for (let i = 0; document.getElementById("in" + i); i++) {
        const sel = document.getElementById("in" + i)
        const v = parseInt(sel.value); sel.innerHTML = inputOptions(state, v)
    }
}

function renderLive(s) {
    document.getElementById("atem").innerHTML = s.atemConnected
        ? "<span class='ok'>Connected</span>" + (s.model ? " (" + esc(s.model) + ")" : "")
        : "<span class='bad'>Disconnected</span>"
    document.getElementById("gpio").innerHTML = /^Watching/.test(s.gpioStatus)
        ? "<span class='ok'>" + esc(s.gpioStatus) + "</span>"
        : "<span class='warn'>" + esc(s.gpioStatus) + "</span>"
    document.getElementById("last").textContent = s.lastAction || "-"
    document.getElementById("current").textContent = s.currentSource === null ? "-" : (s.currentSource + " - " + (s.currentName || ""))
    if (!listChanged) s.config.panels.forEach((p, i) => {
        const d = document.getElementById("dot" + i)
        if (d) d.className = "dot" + (s.pressed[i] ? " on" : "")
    })
    document.getElementById("logLines").value = String(s.config.logLines)
    logLimit = s.config.logLines
}

function applyState(s, force) {
    const first = !state
    const capsChanged = state && (state.caps.mixEffects !== s.caps.mixEffects || state.caps.auxes !== s.caps.auxes || state.inputs.length !== s.inputs.length)
    state = s
    if (first || force || (!dirty && (capsChanged || s.configVersion !== applyState.configVersion))) {
        renderConfig(s)
        applyState.configVersion = s.configVersion
        if (force || first) { dirty = false; document.getElementById("saved").textContent = "" }
    }
    renderLive(s)
}

function connect() {
    const ws = new WebSocket("ws://" + location.host)
    ws.onmessage = (msg) => {
        const data = JSON.parse(msg.data)
        if (data.type === "init") { logLines = data.logs; applyState(data.state, true); renderLogs() }
        else if (data.type === "state") applyState(data.state)
        else if (data.type === "log") { logLines.push(data.line); while (logLines.length > logLimit) logLines.shift(); renderLogs() }
        else if (data.type === "logs") { logLines = data.logs; renderLogs() }
    }
    ws.onclose = () => {
        document.getElementById("atem").innerHTML = "<span class='bad'>No connection to CCU Preview server</span>"
        setTimeout(connect, 2000)
    }
}
connect()

function post(url, body) {
    return fetch(url, { method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify(body) })
}

function saveIP() { post('/set-ip', { ip: document.getElementById('ip').value }) }

function saveLogSize(n) { post('/set-log-size', { logLines: n }) }

function test(i) { post('/test/' + i, {}) }

async function saveConfig() {
    const panels = readRows()
    const target = {
        type: currentTargetType(),
        me: parseInt(document.getElementById("tme").value),
        aux: parseInt(document.getElementById("taux").value)
    }
    const r = await post('/config', { panels, target })
    const msg = document.getElementById("saved")
    if (r.ok) { dirty = false; msg.textContent = "Saved" }
    else msg.textContent = "Not saved: " + await r.text()
}
</script>

</body>
</html>
`)
})

// =====================================================
// WEB API
// =====================================================
app.post('/set-ip', (req, res) => {
    const newIP = String((req.body && req.body.ip) || "").trim()
    if (!newIP) return res.sendStatus(400)

    if (newIP === config.atemIP) {
        log("Switcher IP unchanged")
        return res.sendStatus(200)
    }

    config.atemIP = newIP
    saveConfig()
    connectAtem()   // connect() restarts the session on the new IP
    res.sendStatus(200)
})

app.post('/set-log-size', (req, res) => {
    const n = req.body && req.body.logLines
    if (!LOG_SIZES.includes(n)) return res.sendStatus(400)
    config.logLines = n
    saveConfig()
    log(`Web log size: ${n} lines`)
    while (logs.length > logLimit()) logs.shift()
    send({ type: "logs", logs })
    sendState()
    res.sendStatus(200)
})

let configVersion = 1

app.post('/config', (req, res) => {
    const b = req.body || {}
    const panels = b.panels
    const t = b.target

    if (!Array.isArray(panels) || panels.length < 1 || panels.length > MAX_PANELS) return res.status(400).send(`1 to ${MAX_PANELS} panels`)
    const clean = []
    for (const p of panels) {
        const name = String(p.name || "").trim().slice(0, 30)
        if (!name) return res.status(400).send("every panel needs a name")
        if (!SAFE_GPIO.includes(p.gpio)) return res.status(400).send(`GPIO ${p.gpio} is not allowed`)
        if (!Number.isInteger(p.input) || p.input < 0 || p.input > 65535) return res.status(400).send("switcher input")
        clean.push({ name, gpio: p.gpio, input: p.input, enabled: p.enabled === true })
    }
    const pins = clean.map(p => p.gpio)
    if (new Set(pins).size !== pins.length) return res.status(400).send("two panels use the same GPIO pin")

    if (!t || !["me", "aux"].includes(t.type)) return res.status(400).send("target")
    if (!Number.isInteger(t.me) || t.me < 0 || t.me > 7) return res.status(400).send("M/E")
    if (!Number.isInteger(t.aux) || t.aux < 0 || t.aux > 23) return res.status(400).send("aux")

    const pinsChanged = config.panels.map(p => p.gpio).join(",") !== pins.join(",")
    const countChange = clean.length - config.panels.length
    const oldTarget = targetLabel()

    config.panels = clean
    config.target = { type: t.type, me: t.me, aux: t.aux }
    configVersion++
    saveConfig()

    if (countChange) log(`Panels: ${clean.length} (${countChange > 0 ? "+" : ""}${countChange})`)
    const newTarget = targetLabel()
    if (newTarget !== oldTarget) log(`Target: ${newTarget}`)
    log("Panels: " + clean.map(p => `${p.name}=GPIO${p.gpio}->${p.input}${p.enabled ? "" : " (off)"}`).join(", "))
    if (pinsChanged) restartGpio()

    lastTargetSource = currentTargetSource()
    sendState()
    res.sendStatus(200)
})

app.post('/test/:i', (req, res) => {
    const i = parseInt(req.params.i)
    if (!(i >= 0 && i < config.panels.length)) return res.sendStatus(400)
    lastTrigger[i] = 0
    trigger(i, "test")
    res.sendStatus(200)
})

// Full history from the systemd journal; falls back to the in-memory log.
app.get('/logs/download', (req, res) => {
    const now = new Date()
    const pad = (n) => String(n).padStart(2, "0")
    const stamp = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}`

    res.setHeader("Content-Type", "text/plain; charset=utf-8")
    res.setHeader("Content-Disposition", `attachment; filename="ccu-preview-log-${stamp}.txt"`)
    res.write(`ATEM CCU Preview v${VERSION} log, downloaded ${now.toString()}\n`)
    res.write(`Source: systemd journal (journalctl -u ${SERVICE}), full history\n\n`)

    let bytes = 0
    let finished = false
    const finish = (problem) => {
        if (finished) return
        finished = true
        if (problem || bytes === 0) {
            res.write(`\n[Journal not available${problem ? ": " + problem : ""}. Showing the web log instead.]\n\n`)
            res.write(logs.join("\n") + "\n")
        }
        res.end()
    }

    let j
    try {
        j = spawn("journalctl", ["-u", SERVICE, "--no-pager", "-o", "short-iso"])
    } catch (err) {
        return finish(err.message)
    }
    j.stdout.on("data", (d) => { bytes += d.length; res.write(d) })
    j.on("error", (err) => finish(err.message))
    j.on("close", (code) => finish(code === 0 ? null : `journalctl exited with code ${code}`))
    req.on("close", () => { if (!finished) j.kill() })
})

// =====================================================
// SERVER + WEBSOCKET
// =====================================================
const server = app.listen(PORT, () => {
    log(`Web UI running on port ${PORT} (v${VERSION})`)
})

wss = new WebSocket.Server({ server })

function statePayload() {
    const src = currentTargetSource()
    const info = atem.state && atem.state.info
    return {
        atemConnected,
        model: atemConnected && info ? info.productIdentifier || "" : "",
        caps: caps(),
        inputs: atemConnected ? inputList() : [],
        currentSource: src,
        currentName: src === null ? "" : inputName(src),
        gpioStatus,
        pressed,
        lastAction,
        configVersion,
        config: {
            target: config.target,
            panels: config.panels,
            logLines: logLimit()
        }
    }
}

function send(obj) {
    if (!wss) return
    const data = JSON.stringify(obj)
    wss.clients.forEach(client => {
        if (client.readyState === WebSocket.OPEN) client.send(data)
    })
}

function sendState() {
    send({ type: "state", state: statePayload() })
}

wss.on('connection', (client) => {
    client.send(JSON.stringify({ type: "init", logs, state: statePayload() }))
})

// =====================================================
// START
// =====================================================
if (fs.existsSync(CONFIG_FILE)) {
    try {
        const saved = JSON.parse(fs.readFileSync(CONFIG_FILE))
        config = { ...config, ...saved, target: { ...config.target, ...(saved.target || {}) } }
        log("Loaded config file")
    } catch {
        log("Failed to load config file")
    }
}

connectAtem()
startGpio()

process.on('SIGTERM', () => {
    gpioStopping = true
    if (gpioProc) gpioProc.kill()
    process.exit(0)
})
