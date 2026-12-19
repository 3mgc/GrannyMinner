const path = require('path')
const readline = require('readline')
const { fork } = require('child_process')
const { loadConfig, saveConfig } = require('./granny-bot')

const DEFAULT_NAMES = [
  'GrannyDestroyer',
  'GrannyDigger',
  'GrannyKisser',
  'GrannyHugger'
]

const BOT_COLORS = [
  '\x1b[36m', // cyan
  '\x1b[33m', // yellow
  '\x1b[35m', // magenta
  '\x1b[32m', // green
  '\x1b[34m', // blue
  '\x1b[91m'  // bright red
]
const RESET = '\x1b[0m'
const BOLD = '\x1b[1m'
const DIM = '\x1b[2m'

const MAX_LOGS = 200
const logs = []
const history = []
let historyIdx = -1
let inputBuffer = ''

const workers = []
const claimedBlocks = new Map() // key -> botIdx (1-based)
let shuttingDown = false
let renderScheduled = false

function pushLog (text) {
  const ts = new Date().toTimeString().slice(0, 8)
  const clean = String(text).replace(/\r?\n/g, ' ')
  logs.push(`${DIM}${ts}${RESET} ${clean}`)
  if (logs.length > MAX_LOGS) logs.shift()
  scheduleRender()
}

function scheduleRender () {
  if (renderScheduled || shuttingDown) return
  renderScheduled = true
  setTimeout(() => {
    renderScheduled = false
    renderTUI()
  }, 40)
}

function truncateAnsi (str, maxLen) {
  const plain = str.replace(/\x1b\[[0-9;]*m/g, '')
  if (plain.length <= maxLen) return str
  // Simple fallback strip when truncating
  return plain.slice(0, Math.max(0, maxLen - 1)) + '…'
}

function renderTUI () {
  if (shuttingDown || !process.stdout.isTTY) return
  const cols = process.stdout.columns || 100
  const rows = process.stdout.rows || 30

  const lines = []
  const hr = '─'.repeat(Math.max(10, cols))

  // Header
  const onlineCount = workers.filter(w => w.status.connected).length
  const workingCount = workers.filter(w => w.status.working).length
  lines.push(
    truncateAnsi(
      `${BOLD}\x1b[44;97m GrannyMinner Swarm  |  Online: ${onlineCount}/${workers.length}  |  Picando: ${workingCount}  |  Claimed: ${claimedBlocks.size} ${RESET}`,
      cols
    )
  )

  // Bot status rows
  for (let i = 0; i < workers.length; i++) {
    const w = workers[i]
    const s = w.status
    const col = BOT_COLORS[i % BOT_COLORS.length]
    const state = s.connected
      ? (s.sleeping
          ? '\x1b[35mDURM   \x1b[0m'
          : (s.sleepOnly
              ? '\x1b[34mZzzWAIT\x1b[0m'
              : (s.working ? `\x1b[32m${String(s.task || 'PICANDO').slice(0, 7).padEnd(7)}\x1b[0m` : '\x1b[36mIDLE   \x1b[0m')))
      : '\x1b[31mOFF    \x1b[0m'
    const row =
      `${col}[${i + 1}] ${w.name.padEnd(15)}${RESET} ${state} ` +
      `Pos:${String(s.pos).padEnd(13)} HP:${String(s.health).padStart(2)} Food:${String(s.food).padStart(2)} ` +
      `P:${s.picks} Pa:${s.shovels} H:${s.axes} Pts:${s.polygonLen} Cof:${s.chestsLen} Lib:${String(s.freeSlots).padStart(2)}`
    lines.push(truncateAnsi(row, cols))
  }

  lines.push(`${DIM}${hr}${RESET}`)

  // Log panel
  const logRows = Math.max(3, rows - lines.length - 3)
  const visibleLogs = logs.slice(-logRows)
  for (const l of visibleLogs) {
    lines.push(truncateAnsi(l, cols))
  }
  while (lines.length < rows - 2) {
    lines.push('')
  }

  // Help + Input bar
  lines.push(
    truncateAnsi(
      `${DIM}Ej: recolectar arena | cocinar arena | miel | tunel x1 y1 z1 x2 y2 z2 | railes ... | pausa | exit${RESET}`,
      cols
    )
  )
  const promptText = `> ${inputBuffer}`
  lines.push(truncateAnsi(promptText, cols))

  // Move cursor home, clear & draw without flicker
  process.stdout.write('\x1b[?25l\x1b[H' + lines.map(l => l + '\x1b[K').join('\n') + `\x1b[${rows};${Math.min(cols, promptText.length + 1)}H\x1b[?25h`)
}

function updateSharedConfig (config, cmdName, parts) {
  let changed = false
  if (cmdName === 'limpiar') {
    config.polygon = []
    changed = true
  } else if (cmdName === 'punto' && parts.length >= 3) {
    const x = Number.parseFloat(parts[1])
    const z = Number.parseFloat(parts[2])
    if (!Number.isNaN(x) && !Number.isNaN(z)) {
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
  } else if ((cmdName === 'dormir' || cmdName === 'sleep' || cmdName === 'autodormir') && parts.length >= 4) {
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
  if (changed) saveConfig(config)
}

function parseCommandTarget (raw) {
  const trimmed = raw.trim()
  const parts = trimmed.split(/\s+/)
  const first = parts[0].toLowerCase()

  // Style 1: "3 punto 100 200"
  if (/^\d+$/.test(first)) {
    const targetIdx = Number.parseInt(first, 10)
    return { targetIdx, cmdText: parts.slice(1).join(' ') }
  }

  // Style 2: "punto3 100 200" / "aplanar2 64 75" / "pausa1"
  const m = first.match(/^!?([a-záéíóú]+)(\d+)$/i)
  if (m) {
    const targetIdx = Number.parseInt(m[2], 10)
    const cmdName = m[1]
    const rest = parts.slice(1).join(' ')
    return { targetIdx, cmdText: rest ? `${cmdName} ${rest}` : cmdName }
  }

  // Explicit "todos <cmd>"
  if (first === 'todos' || first === 'all') {
    return { targetIdx: null, cmdText: parts.slice(1).join(' ') }
  }

  // Broadcast to all bots
  return { targetIdx: null, cmdText: trimmed }
}

function sendToWorker (w, cmdText) {
  if (w.child.connected) {
    w.child.send({ type: 'command', text: cmdText })
  }
}

function releaseClaimsForBot (botIdx) {
  for (const [k, owner] of claimedBlocks.entries()) {
    if (owner === botIdx) claimedBlocks.delete(k)
  }
}

function cleanupAndExit () {
  if (shuttingDown) return
  shuttingDown = true
  for (const w of workers) {
    try {
      if (w.child.connected) w.child.send({ type: 'stop' })
    } catch (_) {}
  }
  if (process.stdout.isTTY) {
    process.stdout.write('\x1b[?25h\x1b[?1049l')
  }
  console.log('Cerrando GrannyMinner...')
  setTimeout(() => process.exit(0), 250)
}

function handleLine (raw, config) {
  const trimmed = raw.trim()
  if (!trimmed) return

  history.push(trimmed)
  if (history.length > 50) history.shift()
  historyIdx = -1

  if (trimmed === 'exit' || trimmed === 'quit' || trimmed === 'salir') {
    cleanupAndExit()
    return
  }

  if (trimmed.toLowerCase() === 'bots') {
    workers.forEach((w, i) => {
      pushLog(`[${i + 1}] ${w.name} (${w.status.connected ? 'ONLINE' : 'OFFLINE'}) | Puntos:${w.status.polygonLen} Cofres:${w.status.chestsLen}`)
    })
    return
  }

  const { targetIdx, cmdText } = parseCommandTarget(trimmed)
  if (!cmdText) return

  if (targetIdx !== null) {
    const w = workers[targetIdx - 1]
    if (!w) {
      pushLog(`[SWARM] No existe el bot #${targetIdx}. Hay ${workers.length} bot(s).`)
      return
    }
    const singleCmd = cmdText.split(/\s+/)[0].toLowerCase().replace(/^!/, '')
    if (singleCmd === 'pausa' || singleCmd === 'stop') {
      releaseClaimsForBot(targetIdx)
    }
    pushLog(`${DIM}→ [${targetIdx}] ${w.name}:${RESET} ${cmdText}`)
    sendToWorker(w, cmdText)
    return
  }

  const parts = cmdText.split(/\s+/)
  const cmdName = parts[0].toLowerCase().replace(/^!/, '')
  if (cmdName === 'pausa' || cmdName === 'stop') {
    claimedBlocks.clear()
  }

  // Persist global config changes in coordinator so bots stay in sync
  updateSharedConfig(config, cmdName, parts)

  // Info-only commands: run once on first online bot
  if (['escanear', 'ayuda', 'help', 'cofres', 'hornos', 'panales'].includes(cmdName)) {
    const firstReady = workers.find(w => w.status.connected) || workers[0]
    if (firstReady) sendToWorker(firstReady, cmdText)
    return
  }

  pushLog(`${DIM}→ [TODOS]:${RESET} ${cmdText}`)
  workers.forEach((w, i) => {
    const delay = cmdName === 'aplanar' ? i * 350 : 0
    if (delay > 0) {
      setTimeout(() => sendToWorker(w, cmdText), delay)
    } else {
      sendToWorker(w, cmdText)
    }
  })
}

async function askCountAndBots (names) {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  const ask = q => new Promise(resolve => rl.question(q, resolve))

  let count = Number.parseInt(process.argv[2], 10)
  if (Number.isNaN(count)) {
    const answer = await ask(`¿Cuantos bots quieres iniciar? (1-${names.length}, Enter=1): `)
    count = answer.trim() === '' ? 1 : Number.parseInt(answer.trim(), 10)
  }
  if (Number.isNaN(count) || count < 1) count = 1
  if (count > names.length) count = names.length

  if (count === names.length) {
    rl.close()
    return names.slice()
  }

  console.log('\nBots disponibles:')
  names.forEach((name, i) => console.log(`  ${i + 1}) ${name}`))
  const pick = await ask(`Elige ${count} bot(s) (ej. ${count === 1 ? '4' : '1,4'}) [Enter = primeros ${count}]: `)
  rl.close()

  const trimmed = pick.trim()
  if (!trimmed) return names.slice(0, count)

  const selected = []
  const seen = new Set()
  for (const token of trimmed.split(/[,\s]+/)) {
    const idx = Number.parseInt(token, 10)
    if (!Number.isNaN(idx) && idx >= 1 && idx <= names.length && !seen.has(idx)) {
      seen.add(idx)
      selected.push(names[idx - 1])
      if (selected.length === count) break
    }
  }

  // Fill any missing slots in order if user entered fewer valid indices
  for (let i = 0; selected.length < count && i < names.length; i++) {
    if (!seen.has(i + 1)) {
      seen.add(i + 1)
      selected.push(names[i])
    }
  }
  return selected
}

async function main () {
  const config = loadConfig()
  const names = Array.isArray(config.botNames) && config.botNames.length > 0
    ? config.botNames
    : DEFAULT_NAMES

  const chosen = await askCountAndBots(names)
  const count = chosen.length
  const workerPath = path.join(__dirname, 'granny-worker.js')

  // Enter alternate screen buffer for clean TUI if interactive
  const isTTY = Boolean(process.stdout.isTTY && process.stdin.isTTY)
  if (isTTY) {
    process.stdout.write('\x1b[?1049h')
    process.stdout.on('resize', scheduleRender)
  }

  pushLog(`[SWARM] Iniciando ${count} proceso(s) Node independientes: ${chosen.join(', ')}`)

  for (let i = 0; i < chosen.length; i++) {
    const botIdx = i + 1
    const name = chosen[i]
    const label = `${botIdx}:${name}`
    const col = BOT_COLORS[i % BOT_COLORS.length]

    const child = fork(workerPath, [name, label, i === 0 ? '1' : '0', String(botIdx), String(count)], {
      stdio: ['ignore', 'ignore', 'pipe', 'ipc']
    })

    const w = {
      name,
      label,
      child,
      status: {
        connected: false,
        working: false,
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
    workers.push(w)

    child.stderr.on('data', chunk => {
      const text = chunk.toString().trim()
      if (text) pushLog(`${col}[${label}]${RESET} \x1b[31m${text}\x1b[0m`)
    })

    child.on('message', msg => {
      if (!msg || typeof msg !== 'object') return

      if (msg.type === 'log') {
        const prefix = msg.text.startsWith('[CHAT]') ? '' : `${col}`
        pushLog(`${prefix}${msg.text}${RESET}`)
      } else if (msg.type === 'status' && msg.data) {
        w.status = msg.data
        scheduleRender()
      } else if (msg.type === 'claim') {
        const currentOwner = claimedBlocks.get(msg.key)
        const granted = currentOwner === undefined || currentOwner === botIdx
        if (granted) claimedBlocks.set(msg.key, botIdx)
        if (child.connected) {
          child.send({ type: 'claim_ack', reqId: msg.reqId, granted })
        }
      } else if (msg.type === 'release') {
        if (claimedBlocks.get(msg.key) === botIdx) {
          claimedBlocks.delete(msg.key)
        }
      }
    })

    child.on('exit', code => {
      w.exited = true
      w.status.connected = false
      w.status.working = false
      releaseClaimsForBot(botIdx)
      pushLog(`${col}[${label}]${RESET} Proceso terminado (code=${code})`)
    })

    if (i < chosen.length - 1) {
      const deadline = Date.now() + 12000
      while (!shuttingDown && !w.exited && !w.status.connected && Date.now() < deadline) {
        await new Promise(r => setTimeout(r, 200))
      }
      await new Promise(r => setTimeout(r, 6000))
    }
  }

  const peerSyncTimer = setInterval(() => {
    if (shuttingDown) return
    const peers = workers
      .map((w, idx) => ({
        idx: idx + 1,
        x: w.status.x,
        y: w.status.y,
        z: w.status.z
      }))
      .filter(p => Number.isFinite(p.x))
    const payload = {
      totalBots: workers.length,
      peers,
      claims: Array.from(claimedBlocks.keys())
    }
    for (const w of workers) {
      if (w.child.connected) {
        try { w.child.send({ type: 'peer_state', data: payload }) } catch (_) {}
      }
    }
  }, 1000)
  peerSyncTimer.unref()

  process.on('SIGINT', cleanupAndExit)
  process.on('SIGTERM', cleanupAndExit)

  if (isTTY) {
    renderTUI()
    readline.emitKeypressEvents(process.stdin)
    process.stdin.setRawMode(true)
    process.stdin.resume()

    process.stdin.on('keypress', (str, key) => {
      if (!key) return
      if (key.ctrl && key.name === 'c') {
        cleanupAndExit()
        return
      }
      if (key.name === 'return') {
        const line = inputBuffer
        inputBuffer = ''
        scheduleRender()
        handleLine(line, config)
        return
      }
      if (key.name === 'backspace') {
        inputBuffer = inputBuffer.slice(0, -1)
        scheduleRender()
        return
      }
      if (key.name === 'up') {
        if (history.length === 0) return
        if (historyIdx === -1) historyIdx = history.length - 1
        else if (historyIdx > 0) historyIdx--
        inputBuffer = history[historyIdx] || ''
        scheduleRender()
        return
      }
      if (key.name === 'down') {
        if (historyIdx === -1) return
        historyIdx++
        if (historyIdx >= history.length) {
          historyIdx = -1
          inputBuffer = ''
        } else {
          inputBuffer = history[historyIdx]
        }
        scheduleRender()
        return
      }
      if (str && !key.ctrl && !key.meta) {
        inputBuffer += str
        scheduleRender()
      }
    })
  } else {
    // Fallback non-TTY line mode
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
    rl.on('line', line => handleLine(line, config))
  }
}

main().catch(err => {
  if (process.stdout.isTTY) process.stdout.write('\x1b[?25h\x1b[?1049l')
  console.error('[SWARM] Error:', err)
  process.exit(1)
})
