const http = require('http')
const net = require('net')
const dgram = require('dgram')
const fs = require('fs')
const path = require('path')
const { fork, spawn } = require('child_process')
const { loadConfig, saveConfig } = require('./granny-bot')

const DEFAULT_NAMES = [
  'GrannyDestroyer',
  'GrannyDigger',
  'GrannyKisser',
  'GrannyHugger'
]

const MAX_LOGS = 400
const logs = []
const sseClients = new Set()
const claimedBlocks = new Map() // key -> botIdx (1-based)
let shuttingDown = false

const config = loadConfig()

const serverMeta = {
  host: process.env.GMINE_SERVER_HOST || config.lastServerHost || '127.0.0.1',
  port: String(process.env.GMINE_SERVER_PORT || config.lastServerPort || '25565'),
  proxyPort: String(process.env.GMINE_PROXY_PORT || '25568'),
  proxyStatus: 'stopped' // 'stopped' | 'starting' | 'ready' | 'external' | 'error'
}

const manageProxy = process.env.GMINE_MANAGE_PROXY !== '0'
let proxyChild = null
let proxyStartPromise = null
const lanWorlds = new Map() // key "host:port" -> { host, port, motd, seenAt }

const botNames = Array.isArray(config.botNames) && config.botNames.length > 0
  ? config.botNames
  : DEFAULT_NAMES

function makeEmptyStatus () {
  return {
    connected: false,
    starting: false,
    working: false,
    task: '',
    sleepOnly: false,
    sleeping: false,
    pos: '-',
    food: 0,
    health: 0,
    picks: 0,
    shovels: 0,
    axes: 0,
    freeSlots: 0,
    polygonLen: (config.polygon || []).length,
    chestsLen: (config.chests || []).length,
    hasTable: Boolean(config.craftingTable)
  }
}

// Fixed slots corresponding to config.botNames (1-based index = slotIdx + 1)
const slots = botNames.map((name, i) => ({
  idx: i + 1,
  name,
  label: `${i + 1}:${name}`,
  child: null,
  status: makeEmptyStatus()
}))

const CONNECT_COOLDOWN_MS = 6000
const CONNECT_WAIT_TIMEOUT_MS = 12000
let startQueueRunning = false
let lastConnectAttemptAt = 0
let lastLaunchedSlot = null
const startQueue = []

function stripAnsi (str) {
  return String(str).replace(/\x1b\[[0-9;]*m/g, '')
}

function broadcastEvent (event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
  for (const res of sseClients) {
    try {
      res.write(payload)
    } catch (_) {
      sseClients.delete(res)
    }
  }
}

let stateBroadcastTimer = null
function scheduleStateBroadcast () {
  if (stateBroadcastTimer || shuttingDown) return
  stateBroadcastTimer = setTimeout(() => {
    stateBroadcastTimer = null
    broadcastEvent('state', getStatePayload())
  }, 80)
}

function pushLog (text, meta = {}) {
  const clean = stripAnsi(text).replace(/\r?\n/g, ' ').trim()
  if (!clean) return
  const entry = {
    id: Date.now() + '-' + Math.random().toString(36).slice(2, 7),
    ts: new Date().toTimeString().slice(0, 8),
    text: clean,
    botIdx: meta.botIdx ?? null,
    kind: meta.kind || (clean.startsWith('[CHAT]') ? 'chat' : (clean.includes('[ERR]') || clean.includes('[ERROR]') || clean.includes('[KICKED]') ? 'error' : 'info'))
  }
  logs.push(entry)
  if (logs.length > MAX_LOGS) logs.shift()
  broadcastEvent('log', entry)
}

function getActiveLanWorlds () {
  const now = Date.now()
  const list = []
  for (const [k, v] of lanWorlds.entries()) {
    if (now - v.seenAt > 9000) {
      lanWorlds.delete(k)
    } else {
      list.push({ host: v.host, port: v.port, motd: v.motd })
    }
  }
  return list
}

function getStatePayload () {
  return {
    server: serverMeta,
    lanWorlds: getActiveLanWorlds(),
    claimedCount: claimedBlocks.size,
    bots: slots.map(s => ({
      idx: s.idx,
      name: s.name,
      running: Boolean(s.child && s.child.connected),
      status: s.status
    })),
    config: {
      polygon: config.polygon || [],
      chests: config.chests || [],
      craftingTable: config.craftingTable || null,
      furnaces: config.furnaces || [],
      hives: config.hives || [],
      bed: config.bed || null,
      version: config.version || '26.1'
    }
  }
}

function checkTcpPortOpen (port, host = '127.0.0.1') {
  return new Promise(resolve => {
    const sock = net.createConnection({ port: Number(port), host })
    sock.setTimeout(600)
    sock.once('connect', () => {
      sock.destroy()
      resolve(true)
    })
    sock.once('timeout', () => {
      sock.destroy()
      resolve(false)
    })
    sock.once('error', () => {
      sock.destroy()
      resolve(false)
    })
  })
}

async function stopViaProxy () {
  if (!proxyChild) return
  const proc = proxyChild
  proxyChild = null
  await new Promise(resolve => {
    const killTimer = setTimeout(() => {
      try { proc.kill('SIGKILL') } catch (_) {}
      resolve()
    }, 2000)
    proc.once('exit', () => {
      clearTimeout(killTimer)
      resolve()
    })
    try { proc.kill('SIGTERM') } catch (_) {
      clearTimeout(killTimer)
      resolve()
    }
  })
  serverMeta.proxyStatus = 'stopped'
  scheduleStateBroadcast()
}

async function startOrRestartViaProxy (targetHost, targetPort) {
  serverMeta.host = String(targetHost || '127.0.0.1').trim()
  serverMeta.port = String(targetPort || '25565').trim()
  config.lastServerHost = serverMeta.host
  config.lastServerPort = serverMeta.port
  saveConfig(config)

  if (!manageProxy) {
    serverMeta.proxyStatus = 'external'
    scheduleStateBroadcast()
    return true
  }

  const jarPath = path.join(__dirname, 'viaproxy', 'ViaProxy-3.5.0.jar')
  if (!fs.existsSync(jarPath)) {
    serverMeta.proxyStatus = 'error'
    pushLog(`[PROXY] [ERR] No se encontro ${jarPath}`, { kind: 'error' })
    scheduleStateBroadcast()
    return false
  }

  await stopViaProxy()

  // Check if an external ViaProxy is already occupying proxyPort
  if (await checkTcpPortOpen(serverMeta.proxyPort)) {
    // Wait briefly in case previous socket is in cleanup
    await new Promise(r => setTimeout(r, 400))
  }

  serverMeta.proxyStatus = 'starting'
  scheduleStateBroadcast()
  pushLog(`[PROXY] Iniciando ViaProxy -> ${serverMeta.host}:${serverMeta.port}...`)

  const child = spawn('java', [
    '-jar', 'ViaProxy-3.5.0.jar', 'cli',
    '--bind-address', `127.0.0.1:${serverMeta.proxyPort}`,
    '--backend-address', `${serverMeta.host}:${serverMeta.port}`,
    '--auth-method', 'NONE',
    '--chat-signing', 'false'
  ], {
    cwd: path.join(__dirname, 'viaproxy'),
    stdio: ['ignore', 'pipe', 'pipe']
  })
  proxyChild = child

  let lineBuf = ''
  const onChunk = chunk => {
    lineBuf += chunk.toString()
    const lines = lineBuf.split(/\r?\n/)
    lineBuf = lines.pop() || ''
    for (const rawLine of lines) {
      const clean = stripAnsi(rawLine).trim()
      if (!clean) continue
      try { fs.appendFileSync('/tmp/viaproxy-mc-bot.log', clean + '\n') } catch (_) {}
      if (clean.includes('[CONNECT]')) {
        lastConnectAttemptAt = Date.now()
      }
      if (clean.includes('[SERVER DISCONNECT]') || clean.includes('ERROR') || clean.includes('Exception')) {
        pushLog(`[PROXY] ${clean}`, { kind: 'error' })
      } else if (clean.includes('Binding proxy server')) {
        serverMeta.proxyStatus = 'ready'
        scheduleStateBroadcast()
      }
    }
  }
  child.stdout.on('data', onChunk)
  child.stderr.on('data', onChunk)

  child.on('exit', code => {
    if (proxyChild === child) {
      proxyChild = null
      serverMeta.proxyStatus = shuttingDown ? 'stopped' : 'error'
      if (!shuttingDown) {
        pushLog(`[PROXY] ViaProxy se cerro (code=${code})`, { kind: 'error' })
      }
      scheduleStateBroadcast()
    }
  })

  for (let i = 0; i < 36; i++) {
    if (shuttingDown || proxyChild !== child) return false
    if (await checkTcpPortOpen(serverMeta.proxyPort)) {
      serverMeta.proxyStatus = 'ready'
      pushLog(`[PROXY] Listo! Conectado a ${serverMeta.host}:${serverMeta.port} (local :${serverMeta.proxyPort})`)
      scheduleStateBroadcast()
      return true
    }
    await new Promise(r => setTimeout(r, 400))
  }

  serverMeta.proxyStatus = 'error'
  pushLog('[PROXY] [ERR] ViaProxy tardo demasiado en abrir el puerto ' + serverMeta.proxyPort, { kind: 'error' })
  scheduleStateBroadcast()
  return false
}

function ensureProxyReady () {
  if (!manageProxy) return Promise.resolve(true)
  if (proxyChild && serverMeta.proxyStatus === 'ready') return Promise.resolve(true)
  if (!proxyStartPromise) {
    proxyStartPromise = startOrRestartViaProxy(serverMeta.host, serverMeta.port)
      .finally(() => { proxyStartPromise = null })
  }
  return proxyStartPromise
}

function startLanDiscovery () {
  try {
    const sock = dgram.createSocket({ type: 'udp4', reuseAddr: true })
    sock.on('error', () => {
      try { sock.close() } catch (_) {}
    })
    sock.on('message', (msg, rinfo) => {
      const text = msg.toString('utf8')
      const motdMatch = text.match(/\[MOTD\](.*?)\[\/MOTD\]/)
      const portMatch = text.match(/\[AD\](\d+)\[\/AD\]/)
      if (!portMatch) return
      const port = portMatch[1]
      const motd = motdMatch ? motdMatch[1].replace(/§[0-9a-fk-or]/gi, '') : 'Mundo LAN'
      // Prefer 127.0.0.1 when hosted on this same machine
      const host = (!rinfo.address || rinfo.address.startsWith('127.')) ? '127.0.0.1' : '127.0.0.1'
      const remoteHost = rinfo.address
      const key = `${remoteHost}:${port}`
      const isNew = !lanWorlds.has(key)
      lanWorlds.set(key, {
        host: '127.0.0.1',
        lanIp: remoteHost,
        port,
        motd,
        seenAt: Date.now()
      })
      if (isNew) {
        pushLog(`[LAN] Mundo detectado: "${motd}" en puerto ${port} (127.0.0.1:${port})`)
        scheduleStateBroadcast()
      }
    })
    sock.bind(4445, () => {
      try { sock.addMembership('224.0.2.60') } catch (_) {}
    })
    sock.unref()
  } catch (_) {}
}

function releaseClaimsForBot (botIdx) {
  for (const [k, owner] of claimedBlocks.entries()) {
    if (owner === botIdx) claimedBlocks.delete(k)
  }
}

function hasChatLogger () {
  return slots.some(s => s.child && s.child.connected && s.isChatLogger)
}

function launchSingleSlot (slot) {
  if (slot.child && slot.child.connected) return
  const workerPath = path.join(__dirname, 'granny-worker.js')
  const logChat = !hasChatLogger()
  slot.isChatLogger = logChat
  slot.status = { ...makeEmptyStatus(), starting: true }

  const activeTotal = Math.max(1, slots.filter(s => s.child || s.status.starting).length)
  const child = fork(workerPath, [slot.name, slot.label, logChat ? '1' : '0', String(slot.idx), String(activeTotal)], {
    stdio: ['ignore', 'ignore', 'pipe', 'ipc']
  })
  slot.child = child
  lastLaunchedSlot = slot
  lastConnectAttemptAt = Date.now()

  pushLog(`[SWARM] Iniciando [${slot.idx}] ${slot.name}...`, { botIdx: slot.idx })
  scheduleStateBroadcast()

  child.stderr.on('data', chunk => {
    const text = chunk.toString().trim()
    if (text) pushLog(`[${slot.label}] [ERR] ${text}`, { botIdx: slot.idx, kind: 'error' })
  })

  child.on('message', msg => {
    if (!msg || typeof msg !== 'object') return

    if (msg.type === 'log') {
      pushLog(msg.text, { botIdx: msg.text.startsWith('[CHAT]') ? null : slot.idx })
    } else if (msg.type === 'status' && msg.data) {
      const wasConnected = Boolean(slot.status.connected)
      slot.status = { ...msg.data, starting: !msg.data.connected && Boolean(slot.child) }
      if (!wasConnected && msg.data.connected) {
        lastConnectAttemptAt = Date.now()
      }
      scheduleStateBroadcast()
    } else if (msg.type === 'claim') {
      const currentOwner = claimedBlocks.get(msg.key)
      const granted = currentOwner === undefined || currentOwner === slot.idx
      if (granted) claimedBlocks.set(msg.key, slot.idx)
      if (child.connected) {
        child.send({ type: 'claim_ack', reqId: msg.reqId, granted })
      }
      scheduleStateBroadcast()
    } else if (msg.type === 'release') {
      if (claimedBlocks.get(msg.key) === slot.idx) {
        claimedBlocks.delete(msg.key)
        scheduleStateBroadcast()
      }
    }
  })

  child.on('exit', code => {
    if (slot.child === child) {
      slot.child = null
      slot.isChatLogger = false
    }
    slot.status = makeEmptyStatus()
    releaseClaimsForBot(slot.idx)
    pushLog(`[${slot.label}] Proceso terminado (code=${code})`, { botIdx: slot.idx })
    scheduleStateBroadcast()
  })
}

async function waitForConnectionSlot () {
  // Wait for the previously launched bot to finish connecting (or exit)
  if (lastLaunchedSlot) {
    const deadline = Date.now() + CONNECT_WAIT_TIMEOUT_MS
    while (!shuttingDown && startQueue.length > 0 && lastLaunchedSlot.child && !lastLaunchedSlot.status.connected && Date.now() < deadline) {
      await new Promise(r => setTimeout(r, 200))
    }
  }
  // Enforce global cooldown since last connection attempt (prevents server connection-throttle)
  while (!shuttingDown && startQueue.length > 0) {
    const elapsed = Date.now() - lastConnectAttemptAt
    const remaining = CONNECT_COOLDOWN_MS - elapsed
    if (remaining <= 0) break
    await new Promise(r => setTimeout(r, Math.min(remaining, 250)))
  }
}

async function processStartQueue () {
  if (startQueueRunning) return
  startQueueRunning = true
  try {
    const ok = await ensureProxyReady()
    if (!ok) {
      startQueue.length = 0
      slots.forEach(s => { if (!s.child) s.status = makeEmptyStatus() })
      scheduleStateBroadcast()
      return
    }
    while (startQueue.length > 0 && !shuttingDown) {
      if (lastConnectAttemptAt > 0) {
        const elapsed = Date.now() - lastConnectAttemptAt
        const stillConnecting = lastLaunchedSlot && lastLaunchedSlot.child && !lastLaunchedSlot.status.connected
        if (stillConnecting || elapsed < CONNECT_COOLDOWN_MS) {
          const waitSec = Math.max(1, Math.ceil((CONNECT_COOLDOWN_MS - elapsed) / 1000))
          const nextSlot = slots[startQueue[0] - 1]
          if (nextSlot && !stillConnecting) {
            pushLog(`[SWARM] Esperando ${waitSec}s antes de conectar [${nextSlot.idx}] ${nextSlot.name} (evitar throttle)...`, { botIdx: nextSlot.idx })
          }
          await waitForConnectionSlot()
          if (startQueue.length === 0 || shuttingDown) break
        }
      }
      const idx = startQueue.shift()
      const slot = slots[idx - 1]
      if (!slot || (slot.child && slot.child.connected)) continue
      launchSingleSlot(slot)
    }
  } finally {
    startQueueRunning = false
  }
}

function enqueueStartBots (indices) {
  let added = 0
  for (const rawIdx of indices) {
    const idx = Number.parseInt(rawIdx, 10)
    const slot = slots[idx - 1]
    if (!slot) continue
    if (slot.child && slot.child.connected) continue
    if (startQueue.includes(idx)) continue
    slot.status.starting = true
    startQueue.push(idx)
    added++
  }
  if (added > 0) {
    scheduleStateBroadcast()
    processStartQueue()
  }
  return added
}

function stopBot (idx) {
  const qPos = startQueue.indexOf(idx)
  if (qPos !== -1) startQueue.splice(qPos, 1)
  const slot = slots[idx - 1]
  if (!slot) return false
  if (slot.child && slot.child.connected) {
    try {
      slot.child.send({ type: 'stop' })
    } catch (_) {}
    pushLog(`[SWARM] Deteniendo [${slot.idx}] ${slot.name}...`, { botIdx: slot.idx })
  } else {
    slot.status = makeEmptyStatus()
  }
  scheduleStateBroadcast()
  return true
}

function updateSharedConfig (cmdName, parts) {
  let changed = false
  if (cmdName === 'limpiar') {
    config.polygon = []
    changed = true
  } else if (cmdName === 'punto' && parts.length >= 3) {
    const x = Number.parseFloat(parts[1])
    const z = Number.parseFloat(parts[2])
    if (!Number.isNaN(x) && !Number.isNaN(z)) {
      if (!config.polygon) config.polygon = []
      config.polygon.push({ x: Math.floor(x), z: Math.floor(z) })
      changed = true
    }
  } else if (cmdName === 'limpiarcofres') {
    config.chests = []
    changed = true
  } else if (cmdName === 'cofre' && parts.length >= 4) {
    const x = Number.parseFloat(parts[1])
    const y = Number.parseFloat(parts[2])
    const z = Number.parseFloat(parts[3])
    if (!Number.isNaN(x) && !Number.isNaN(y) && !Number.isNaN(z)) {
      if (!config.chests) config.chests = []
      const p = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      if (!config.chests.some(c => c.x === p.x && c.y === p.y && c.z === p.z)) {
        config.chests.push(p)
        changed = true
      }
    }
  } else if (cmdName === 'limpiarmesa') {
    config.craftingTable = null
    changed = true
  } else if ((cmdName === 'mesa' || cmdName === 'crafttable') && parts.length >= 4) {
    const x = Number.parseFloat(parts[1])
    const y = Number.parseFloat(parts[2])
    const z = Number.parseFloat(parts[3])
    if (!Number.isNaN(x) && !Number.isNaN(y) && !Number.isNaN(z)) {
      config.craftingTable = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      changed = true
    }
  } else if ((cmdName === 'dormir' || cmdName === 'sleep' || cmdName === 'autodormir' || cmdName === 'cama') && parts.length >= 4) {
    const x = Number.parseFloat(parts[1])
    const y = Number.parseFloat(parts[2])
    const z = Number.parseFloat(parts[3])
    if (!Number.isNaN(x) && !Number.isNaN(y) && !Number.isNaN(z)) {
      config.bed = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      changed = true
    }
  } else if (cmdName === 'limpiarhornos') {
    config.furnaces = []
    changed = true
  } else if (cmdName === 'horno' && parts.length >= 4) {
    const x = Number.parseFloat(parts[1])
    const y = Number.parseFloat(parts[2])
    const z = Number.parseFloat(parts[3])
    if (!Number.isNaN(x) && !Number.isNaN(y) && !Number.isNaN(z)) {
      if (!config.furnaces) config.furnaces = []
      const p = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      if (!config.furnaces.some(f => f.x === p.x && f.y === p.y && f.z === p.z)) {
        config.furnaces.push(p)
        changed = true
      }
    }
  } else if (cmdName === 'limpiarpanales') {
    config.hives = []
    changed = true
  } else if (cmdName === 'panal' && parts.length >= 4) {
    const x = Number.parseFloat(parts[1])
    const y = Number.parseFloat(parts[2])
    const z = Number.parseFloat(parts[3])
    if (!Number.isNaN(x) && !Number.isNaN(y) && !Number.isNaN(z)) {
      if (!config.hives) config.hives = []
      const p = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      if (!config.hives.some(h => h.x === p.x && h.y === p.y && h.z === p.z)) {
        config.hives.push(p)
        changed = true
      }
    }
  }
  if (changed) {
    saveConfig(config)
    for (const s of slots) {
      if (!s.child) {
        s.status.polygonLen = (config.polygon || []).length
        s.status.chestsLen = (config.chests || []).length
        s.status.hasTable = Boolean(config.craftingTable)
      }
    }
    scheduleStateBroadcast()
  }
}

function parseCommandTarget (raw) {
  const trimmed = raw.trim()
  const parts = trimmed.split(/\s+/)
  const first = parts[0].toLowerCase()

  if (/^\d+$/.test(first)) {
    const targetIdx = Number.parseInt(first, 10)
    return { targetIdx, cmdText: parts.slice(1).join(' ') }
  }

  const m = first.match(/^!?([a-záéíóú]+)(\d+)$/i)
  if (m) {
    const targetIdx = Number.parseInt(m[2], 10)
    const cmdName = m[1]
    const rest = parts.slice(1).join(' ')
    return { targetIdx, cmdText: rest ? `${cmdName} ${rest}` : cmdName }
  }

  if (first === 'todos' || first === 'all') {
    return { targetIdx: null, cmdText: parts.slice(1).join(' ') }
  }

  return { targetIdx: null, cmdText: trimmed }
}

const pendingStaggerTimers = []

function clearPendingStaggerTimers () {
  while (pendingStaggerTimers.length > 0) {
    clearTimeout(pendingStaggerTimers.pop())
  }
}

function sendToSlot (slot, cmdText) {
  if (slot.child && slot.child.connected) {
    slot.child.send({ type: 'command', text: cmdText })
    return true
  }
  return false
}

function executeCommand (raw, explicitTarget = null) {
  const trimmed = String(raw || '').trim()
  if (!trimmed) return { ok: false, error: 'Comando vacio' }

  if (trimmed === 'exit' || trimmed === 'quit' || trimmed === 'salir') {
    cleanupAndExit()
    return { ok: true }
  }

  let targetIdx = null
  let cmdText = trimmed

  if (explicitTarget !== null && explicitTarget !== undefined && explicitTarget !== 'all') {
    targetIdx = Number.parseInt(explicitTarget, 10)
  } else {
    const parsed = parseCommandTarget(trimmed)
    targetIdx = parsed.targetIdx
    cmdText = parsed.cmdText
  }

  if (!cmdText) return { ok: false, error: 'Comando vacio' }

  if (targetIdx !== null && !Number.isNaN(targetIdx)) {
    const slot = slots[targetIdx - 1]
    if (!slot) {
      pushLog(`[SWARM] No existe el bot #${targetIdx}.`)
      return { ok: false, error: `No existe el bot #${targetIdx}` }
    }
    if (!slot.child || !slot.child.connected) {
      pushLog(`[SWARM] El bot [${targetIdx}] ${slot.name} esta apagado.`)
      return { ok: false, error: `Bot #${targetIdx} apagado` }
    }
    const singleCmd = cmdText.split(/\s+/)[0].toLowerCase().replace(/^!/, '')
    if (singleCmd === 'pausa' || singleCmd === 'stop') {
      releaseClaimsForBot(targetIdx)
      scheduleStateBroadcast()
    }
    pushLog(`→ [${targetIdx}] ${slot.name}: ${cmdText}`, { botIdx: targetIdx })
    sendToSlot(slot, cmdText)
    return { ok: true }
  }

  const parts = cmdText.split(/\s+/)
  const cmdName = parts[0].toLowerCase().replace(/^!/, '')
  if (cmdName === 'pausa' || cmdName === 'stop') {
    clearPendingStaggerTimers()
    claimedBlocks.clear()
    scheduleStateBroadcast()
  }
  updateSharedConfig(cmdName, parts)

  const activeSlots = slots.filter(s => s.child && s.child.connected)
  if (['escanear', 'ayuda', 'help', 'cofres', 'hornos', 'panales'].includes(cmdName)) {
    const firstReady = activeSlots.find(s => s.status.connected) || activeSlots[0]
    if (firstReady) {
      pushLog(`→ [${firstReady.idx}] ${firstReady.name}: ${cmdText}`, { botIdx: firstReady.idx })
      sendToSlot(firstReady, cmdText)
    } else {
      pushLog('[SWARM] No hay bots activos para ejecutar el comando.')
    }
    return { ok: true }
  }

  if (activeSlots.length === 0) {
    pushLog(`[SWARM] Config actualizada (${cmdName}), pero no hay bots activos conectados.`)
    return { ok: true }
  }

  pushLog(`→ [TODOS]: ${cmdText}`)
  clearPendingStaggerTimers()
  activeSlots.forEach((slot, i) => {
    const delay = cmdName === 'aplanar' ? i * 350 : 0
    if (delay > 0) {
      pendingStaggerTimers.push(setTimeout(() => sendToSlot(slot, cmdText), delay))
    } else {
      sendToSlot(slot, cmdText)
    }
  })
  return { ok: true }
}

function readJsonBody (req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => {
      data += chunk
      if (data.length > 1e6) req.destroy()
    })
    req.on('end', () => {
      if (!data) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch (err) {
        reject(err)
      }
    })
    req.on('error', reject)
  })
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.json': 'application/json; charset=utf-8'
}

const guiDir = path.join(__dirname, 'gui')

function sendJson (res, code, obj) {
  res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(obj))
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')

  if (req.method === 'GET' && url.pathname === '/api/events') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive'
    })
    res.write(`event: init\ndata: ${JSON.stringify({ state: getStatePayload(), logs })}\n\n`)
    sseClients.add(res)
    req.on('close', () => sseClients.delete(res))
    return
  }

  if (req.method === 'GET' && url.pathname === '/api/state') {
    return sendJson(res, 200, getStatePayload())
  }

  if (req.method === 'GET' && url.pathname === '/api/lan') {
    return sendJson(res, 200, { ok: true, worlds: getActiveLanWorlds() })
  }

  if (req.method === 'POST' && url.pathname === '/api/server') {
    try {
      const body = await readJsonBody(req)
      let host = String(body.host || '').trim()
      let port = String(body.port || '').trim()

      // Support "ip:port" pasted into host field
      if (host.includes(':') && !host.startsWith('[')) {
        const [h, p] = host.split(':')
        host = h.trim()
        if (!port && p) port = p.trim()
      }
      if (!host) host = '127.0.0.1'
      if (!port) port = '25565'

      const portNum = Number.parseInt(port, 10)
      if (Number.isNaN(portNum) || portNum < 1 || portNum > 65535) {
        return sendJson(res, 400, { ok: false, error: 'Puerto invalido (1-65535)' })
      }

      // Stop active bots before switching backend server
      startQueue.length = 0
      slots.forEach(s => stopBot(s.idx))

      proxyStartPromise = startOrRestartViaProxy(host, String(portNum))
        .finally(() => { proxyStartPromise = null })
      const ok = await proxyStartPromise
      return sendJson(res, ok ? 200 : 500, { ok, server: serverMeta })
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/bots/start') {
    try {
      const body = await readJsonBody(req)
      const indices = Array.isArray(body.indices)
        ? body.indices
        : (body.all ? slots.map(s => s.idx) : (body.idx ? [body.idx] : []))
      const count = enqueueStartBots(indices)
      return sendJson(res, 200, { ok: true, queued: count })
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/bots/stop') {
    try {
      const body = await readJsonBody(req)
      if (body.all) {
        slots.forEach(s => stopBot(s.idx))
      } else if (body.idx) {
        stopBot(Number.parseInt(body.idx, 10))
      }
      return sendJson(res, 200, { ok: true })
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/command') {
    try {
      const body = await readJsonBody(req)
      const result = executeCommand(body.command, body.target ?? null)
      return sendJson(res, result.ok ? 200 : 400, result)
    } catch (err) {
      return sendJson(res, 400, { ok: false, error: err.message })
    }
  }

  if (req.method === 'POST' && url.pathname === '/api/shutdown') {
    sendJson(res, 200, { ok: true })
    setTimeout(() => cleanupAndExit(), 100)
    return
  }

  // Static files from ./gui
  let reqPath = url.pathname === '/' ? '/index.html' : url.pathname
  const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '')
  const fullPath = path.join(guiDir, safePath)

  if (!fullPath.startsWith(guiDir) || !fs.existsSync(fullPath) || fs.statSync(fullPath).isDirectory()) {
    res.writeHead(404)
    res.end('Not found')
    return
  }

  const ext = path.extname(fullPath)
  res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' })
  fs.createReadStream(fullPath).pipe(res)
})

function cleanupAndExit () {
  if (shuttingDown) return
  shuttingDown = true
  startQueue.length = 0
  for (const s of slots) {
    try {
      if (s.child && s.child.connected) s.child.send({ type: 'stop' })
    } catch (_) {}
  }
  if (proxyChild) {
    try { proxyChild.kill('SIGTERM') } catch (_) {}
    proxyChild = null
  }
  for (const res of sseClients) {
    try { res.end() } catch (_) {}
  }
  try { server.close() } catch (_) {}
  console.log('Cerrando GrannyMinner GUI...')
  setTimeout(() => process.exit(0), 300)
}

const peerSyncTimer = setInterval(() => {
  if (shuttingDown) return
  const activeSlots = slots.filter(s => s.child && s.child.connected)
  if (activeSlots.length === 0) return
  const peers = activeSlots
    .map(s => ({
      idx: s.idx,
      x: s.status.x,
      y: s.status.y,
      z: s.status.z
    }))
    .filter(p => Number.isFinite(p.x))
  const payload = {
    totalBots: activeSlots.length,
    peers,
    claims: Array.from(claimedBlocks.keys())
  }
  for (const s of activeSlots) {
    try { s.child.send({ type: 'peer_state', data: payload }) } catch (_) {}
  }
}, 1000)
peerSyncTimer.unref()

process.on('SIGINT', cleanupAndExit)
process.on('SIGTERM', cleanupAndExit)

function openGuiWindow (url) {
  if (process.argv.includes('--no-open')) return
  // Prefer Chromium app window for a native desktop feel, fallback to xdg-open
  const candidates = [
    ['chromium', [`--app=${url}`, '--window-size=1280,820']],
    ['google-chrome', [`--app=${url}`, '--window-size=1280,820']],
    ['xdg-open', [url]]
  ]
  const tryNext = i => {
    if (i >= candidates.length) return
    const [cmd, args] = candidates[i]
    const p = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    p.on('error', () => tryNext(i + 1))
    p.unref()
  }
  tryNext(0)
}

const desiredPort = Number.parseInt(process.env.GMINE_GUI_PORT || '3847', 10)

function listenOnPort (port) {
  server.once('error', err => {
    if (err.code === 'EADDRINUSE' && port < desiredPort + 20) {
      listenOnPort(port + 1)
    } else {
      console.error('[GUI] Error iniciando servidor:', err)
      process.exit(1)
    }
  })
  server.listen(port, '127.0.0.1', () => {
    const url = `http://127.0.0.1:${port}`
    console.log(`GrannyMinner GUI disponible en: ${url}`)
    console.log(`Servidor Minecraft inicial: ${serverMeta.host}:${serverMeta.port} (ViaProxy :${serverMeta.proxyPort})`)
    console.log('Presiona Ctrl+C para cerrar los bots, la GUI y ViaProxy.')
    pushLog(`[GUI] Panel listo en ${url}`)
    startLanDiscovery()
    ensureProxyReady().catch(() => {})
    openGuiWindow(url)
  })
}

listenOnPort(desiredPort)
