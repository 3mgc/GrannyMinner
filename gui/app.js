let currentState = null
let allLogs = []
let activeFilter = 'all'
const cmdHistory = []
let historyIdx = -1

const $ = sel => document.querySelector(sel)
const $$ = sel => Array.from(document.querySelectorAll(sel))

async function postJson (url, body = {}) {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  })
  return res.json()
}

function sendCommand (command, target = null) {
  const resolvedTarget = target ?? $('#action-target').value
  return postJson('/api/command', { command, target: resolvedTarget })
}

function getBotBadge (bot) {
  const s = bot.status
  if (!bot.running && !s.starting) return ['OFF', 'badge-off']
  if (!s.connected) return ['INICIANDO', 'badge-starting']
  if (s.defending) return ['⚔ DEFENSA', 'badge-off']
  if (s.sleeping) return ['DURMIENDO', 'badge-sleep']
  if (s.sleepOnly) return ['Zzz WAIT', 'badge-sleep']
  if (s.working) return [s.task || 'PICANDO', 'badge-working']
  return ['IDLE', 'badge-idle']
}

function renderTargetSelects (bots) {
  const selects = [$('#action-target'), $('#console-target')]
  for (const sel of selects) {
    const prev = sel.value
    const isConsole = sel.id === 'console-target'
    sel.innerHTML = `<option value="all">${isConsole ? 'TODOS' : 'Todos los bots'}</option>`
    for (const b of bots) {
      const opt = document.createElement('option')
      opt.value = String(b.idx)
      opt.textContent = `[${b.idx}] ${b.name}`
      sel.appendChild(opt)
    }
    if (Array.from(sel.options).some(o => o.value === prev)) {
      sel.value = prev
    }
  }
}

let serverInputsInitialized = false

function renderServerBar (state) {
  const srv = state.server
  const statusMap = {
    ready: ['ViaProxy listo', 'ready'],
    external: ['ViaProxy externo', 'ready'],
    starting: ['Iniciando ViaProxy...', 'starting'],
    error: ['Error en ViaProxy', 'error'],
    stopped: ['ViaProxy detenido', '']
  }
  const [statusLabel, dotCls] = statusMap[srv.proxyStatus] || ['ViaProxy', '']
  $('#server-info').textContent = `${srv.host}:${srv.port} • ${statusLabel}`
  $('#proxy-dot').className = `proxy-dot ${dotCls}`

  const hostInput = $('#input-server-host')
  const portInput = $('#input-server-port')
  if (!serverInputsInitialized || (document.activeElement !== hostInput && document.activeElement !== portInput)) {
    hostInput.value = srv.host
    portInput.value = srv.port
    serverInputsInitialized = true
  }

  const lanBtn = $('#btn-detect-lan')
  const lanList = state.lanWorlds || []
  if (lanList.length > 0) {
    const w = lanList[0]
    lanBtn.textContent = `🏠 LAN :${w.port}`
    lanBtn.classList.add('btn-lan-found')
    lanBtn.title = `Mundo detectado: ${w.motd} (127.0.0.1:${w.port}) — clic para conectar`
  } else {
    lanBtn.textContent = '🏠 Mundo LAN'
    lanBtn.classList.remove('btn-lan-found')
    lanBtn.title = 'Abre tu mundo en solitario -> Esc -> Abrir en LAN, y haz clic aqui'
  }
}

function renderBots (state) {
  const grid = $('#bots-grid')
  const onlineCount = state.bots.filter(b => b.status.connected).length
  const workingCount = state.bots.filter(b => b.status.working).length

  renderServerBar(state)
  $('#stat-online').textContent = `${onlineCount}/${state.bots.length}`
  $('#stat-working').textContent = String(workingCount)
  $('#stat-claimed').textContent = String(state.claimedCount)

  renderTargetSelects(state.bots)

  grid.innerHTML = ''
  for (const b of state.bots) {
    const s = b.status
    const [badgeText, badgeClass] = getBotBadge(b)
    const hpPct = Math.max(0, Math.min(100, (s.health / 20) * 100))
    const foodPct = Math.max(0, Math.min(100, (s.food / 20) * 100))

    const card = document.createElement('div')
    card.className = `bot-card ${s.connected ? 'online' : ''} ${s.working ? 'working' : ''}`
    card.innerHTML = `
      <div class="bot-top">
        <div class="bot-name">
          <span class="bot-idx">#${b.idx}</span>
          <span>${b.name}</span>
        </div>
        <span class="badge ${badgeClass}">${badgeText}</span>
      </div>
      <div class="bot-meta">
        <span>Pos: ${s.pos}</span>
        <span>Libres: ${s.freeSlots}</span>
      </div>
      <div class="bars">
        <div class="bar-wrap">
          <div class="bar-label"><span>❤ HP</span><span>${s.health}/20</span></div>
          <div class="bar-track"><div class="bar-fill bar-hp" style="width:${hpPct}%"></div></div>
        </div>
        <div class="bar-wrap">
          <div class="bar-label"><span>🍖 Food</span><span>${s.food}/20</span></div>
          <div class="bar-track"><div class="bar-fill bar-food" style="width:${foodPct}%"></div></div>
        </div>
      </div>
      <div class="bot-tools">
        <span>⛏ ${s.picks}</span>
        <span>🥄 ${s.shovels}</span>
        <span>🪓 ${s.axes}</span>
        <span>🛡 ${s.armor ?? 0}/4</span>
        <span>${s.selfDefense === false ? '🏳' : '⚔'}</span>
      </div>
      <div class="bot-actions">
        ${b.running || s.starting
          ? `<button class="btn btn-warn" data-bot-cmd="pausa" data-idx="${b.idx}">Pausa</button>
             <button class="btn btn-ghost" data-bot-cmd="depositar" data-idx="${b.idx}">Depositar</button>
             <button class="btn btn-danger-soft" data-bot-stop="${b.idx}">Detener</button>`
          : `<button class="btn btn-primary" data-bot-start="${b.idx}">▶ Iniciar bot</button>`
        }
      </div>
    `
    grid.appendChild(card)
  }
}

function renderSavedConfig (cfg) {
  $('#poly-count').textContent = String((cfg.polygon || []).length)
  const box = $('#saved-config')
  const fmtPos = p => p ? `(${p.x}, ${p.y}, ${p.z})` : 'ninguna'
  box.innerHTML = `
    <div><strong>Mesa:</strong> ${fmtPos(cfg.craftingTable)}</div>
    <div><strong>Cama:</strong> ${fmtPos(cfg.bed)}</div>
    <div><strong>Cofres (${(cfg.chests || []).length}):</strong> ${(cfg.chests || []).map(fmtPos).join(', ') || 'ninguno'}</div>
    <div><strong>Hornos (${(cfg.furnaces || []).length}):</strong> ${(cfg.furnaces || []).map(fmtPos).join(', ') || 'ninguno'}</div>
    <div><strong>Panales (${(cfg.hives || []).length}):</strong> ${(cfg.hives || []).map(fmtPos).join(', ') || 'ninguno'}</div>
  `
}

function drawPolygonCanvas (state) {
  const canvas = $('#poly-canvas')
  const ctx = canvas.getContext('2d')
  const W = canvas.width
  const H = canvas.height
  ctx.clearRect(0, 0, W, H)

  const poly = state.config.polygon || []
  const botPoints = []
  for (const b of state.bots) {
    if (b.status.connected && b.status.pos && b.status.pos !== '-') {
      const [x, , z] = b.status.pos.split(',').map(Number)
      if (!Number.isNaN(x) && !Number.isNaN(z)) {
        botPoints.push({ idx: b.idx, name: b.name, x, z })
      }
    }
  }

  const allPts = [...poly, ...botPoints]
  if (allPts.length === 0) {
    ctx.fillStyle = '#546478'
    ctx.font = '12px monospace'
    ctx.textAlign = 'center'
    ctx.fillText('Agrega puntos del polígono', W / 2, H / 2)
    return
  }

  let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity
  for (const p of allPts) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.z < minZ) minZ = p.z
    if (p.z > maxZ) maxZ = p.z
  }

  const pad = 24
  const spanX = Math.max(10, maxX - minX)
  const spanZ = Math.max(10, maxZ - minZ)
  const scale = Math.min((W - pad * 2) / spanX, (H - pad * 2) / spanZ)
  const offsetX = (W - spanX * scale) / 2
  const offsetZ = (H - spanZ * scale) / 2

  const toCanvas = (x, z) => [offsetX + (x - minX) * scale, offsetZ + (z - minZ) * scale]

  if (poly.length > 0) {
    ctx.beginPath()
    poly.forEach((p, i) => {
      const [cx, cz] = toCanvas(p.x, p.z)
      if (i === 0) ctx.moveTo(cx, cz)
      else ctx.lineTo(cx, cz)
    })
    if (poly.length >= 3) {
      ctx.closePath()
      ctx.fillStyle = 'rgba(46, 160, 67, 0.22)'
      ctx.fill()
    }
    ctx.strokeStyle = '#3fb950'
    ctx.lineWidth = 2
    ctx.stroke()

    poly.forEach((p, i) => {
      const [cx, cz] = toCanvas(p.x, p.z)
      ctx.fillStyle = '#e6edf3'
      ctx.beginPath()
      ctx.arc(cx, cz, 3.5, 0, Math.PI * 2)
      ctx.fill()
      ctx.fillStyle = '#8b99ab'
      ctx.font = '10px monospace'
      ctx.fillText(`P${i + 1}`, cx + 5, cz - 4)
    })
  }

  const colors = ['#39c5cf', '#e3b341', '#d2a8ff', '#56d364']
  for (const bp of botPoints) {
    const [cx, cz] = toCanvas(bp.x, bp.z)
    ctx.fillStyle = colors[(bp.idx - 1) % colors.length]
    ctx.beginPath()
    ctx.arc(cx, cz, 5, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#0d1117'
    ctx.font = 'bold 9px monospace'
    ctx.textAlign = 'center'
    ctx.fillText(String(bp.idx), cx, cz + 3)
  }
}

function renderState (state) {
  currentState = state
  renderBots(state)
  renderSavedConfig(state.config)
  drawPolygonCanvas(state)
}

function matchesFilter (entry) {
  if (activeFilter === 'all') return true
  if (activeFilter === 'chat') return entry.kind === 'chat'
  if (activeFilter === 'error') return entry.kind === 'error'
  return true
}

function makeLogNode (entry) {
  const div = document.createElement('div')
  const botCls = entry.botIdx ? `log-bot-${((entry.botIdx - 1) % 4) + 1}` : ''
  div.className = `log-line log-kind-${entry.kind} ${botCls}`
  div.innerHTML = `<span class="log-ts">${entry.ts}</span>`
  const span = document.createElement('span')
  span.textContent = entry.text
  div.appendChild(span)
  return div
}

function renderAllLogs () {
  const feed = $('#log-feed')
  feed.innerHTML = ''
  for (const entry of allLogs) {
    if (matchesFilter(entry)) feed.appendChild(makeLogNode(entry))
  }
  feed.scrollTop = feed.scrollHeight
}

function appendLog (entry) {
  allLogs.push(entry)
  if (allLogs.length > 500) allLogs.shift()
  if (!matchesFilter(entry)) return
  const feed = $('#log-feed')
  const nearBottom = feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60
  feed.appendChild(makeLogNode(entry))
  if (nearBottom) feed.scrollTop = feed.scrollHeight
}

// SSE connection
function connectEvents () {
  const es = new EventSource('/api/events')
  es.addEventListener('init', e => {
    const data = JSON.parse(e.data)
    allLogs = data.logs || []
    renderState(data.state)
    renderAllLogs()
  })
  es.addEventListener('state', e => {
    renderState(JSON.parse(e.data))
  })
  es.addEventListener('log', e => {
    appendLog(JSON.parse(e.data))
  })
  es.onerror = () => {
    $('#server-info').textContent = 'Desconectado del servidor GUI...'
  }
}

// Server Switch & LAN Detection
async function applyServerTarget (host, port) {
  const btn = $('#btn-apply-server')
  const prevText = btn.textContent
  btn.disabled = true
  btn.textContent = 'Conectando...'
  try {
    await postJson('/api/server', { host, port })
  } finally {
    btn.disabled = false
    btn.textContent = prevText
  }
}

$('#server-form').addEventListener('submit', async e => {
  e.preventDefault()
  const host = $('#input-server-host').value.trim()
  const port = $('#input-server-port').value.trim()
  await applyServerTarget(host, port)
})

$('#btn-detect-lan').addEventListener('click', async () => {
  const res = await fetch('/api/lan').then(r => r.json()).catch(() => ({ worlds: [] }))
  const worlds = res.worlds || []
  if (worlds.length > 0) {
    const w = worlds[0]
    $('#input-server-host').value = '127.0.0.1'
    $('#input-server-port').value = w.port
    await applyServerTarget('127.0.0.1', w.port)
  } else {
    $('#input-server-host').value = '127.0.0.1'
    const portInput = $('#input-server-port')
    portInput.focus()
    portInput.select()
    appendLog({
      ts: new Date().toTimeString().slice(0, 8),
      kind: 'chat',
      text: '[LAN] No detecte anuncio LAN automatico aun. En tu mundo en solitario presiona Esc -> Abrir en LAN, pon el puerto que sale en el chat junto a 127.0.0.1 y pulsa Conectar.'
    })
  }
})

// UI Events
$('#btn-start-all').addEventListener('click', () => postJson('/api/bots/start', { all: true }))
$('#btn-pause-all').addEventListener('click', () => sendCommand('pausa', 'all'))
$('#btn-stop-all').addEventListener('click', () => postJson('/api/bots/stop', { all: true }))
$('#btn-shutdown').addEventListener('click', async () => {
  if (!confirm('¿Cerrar todos los bots, la GUI y ViaProxy?')) return
  await postJson('/api/shutdown')
  window.close()
})

$('#bots-grid').addEventListener('click', e => {
  const startBtn = e.target.closest('[data-bot-start]')
  if (startBtn) {
    postJson('/api/bots/start', { idx: Number(startBtn.dataset.botStart) })
    return
  }
  const stopBtn = e.target.closest('[data-bot-stop]')
  if (stopBtn) {
    postJson('/api/bots/stop', { idx: Number(stopBtn.dataset.botStop) })
    return
  }
  const cmdBtn = e.target.closest('[data-bot-cmd]')
  if (cmdBtn) {
    sendCommand(cmdBtn.dataset.botCmd, Number(cmdBtn.dataset.idx))
  }
})

// Tabs
$('#control-tabs').addEventListener('click', e => {
  const btn = e.target.closest('.tab')
  if (!btn) return
  $$('.tab').forEach(t => t.classList.remove('active'))
  $$('.tab-content').forEach(c => c.classList.remove('active'))
  btn.classList.add('active')
  $(`#tab-${btn.dataset.tab}`).classList.add('active')
  if (btn.dataset.tab === 'aplanar' && currentState) drawPolygonCanvas(currentState)
})

// Quick command buttons
document.body.addEventListener('click', e => {
  const btn = e.target.closest('[data-cmd]')
  if (btn) sendCommand(btn.dataset.cmd)
  const fill = e.target.closest('[data-fill-recolectar]')
  if (fill) {
    $('#form-recolectar [name="material"]').value = fill.dataset.fillRecolectar
  }
})

// Forms
$('#form-punto').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  sendCommand(`punto ${fd.get('x')} ${fd.get('z')}`)
  e.target.reset()
})

$('#form-aplanar').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const yMax = fd.get('y_max')
  sendCommand(yMax ? `aplanar ${fd.get('y_piso')} ${yMax}` : `aplanar ${fd.get('y_piso')}`)
})

$('#btn-escanear').addEventListener('click', () => {
  const f = $('#form-aplanar')
  const yPiso = f.querySelector('[name="y_piso"]').value
  const yMax = f.querySelector('[name="y_max"]').value
  if (!yPiso) return f.querySelector('[name="y_piso"]').focus()
  sendCommand(yMax ? `escanear ${yPiso} ${yMax}` : `escanear ${yPiso}`)
})

$('#form-recolectar').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const parts = ['recolectar', fd.get('material')]
  if (fd.get('cantidad')) parts.push(fd.get('cantidad'))
  if (fd.get('radio')) parts.push(fd.get('radio'))
  sendCommand(parts.join(' '))
})

$('#form-cocinar').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const parts = ['cocinar', fd.get('material')]
  if (fd.get('cantidad')) parts.push(fd.get('cantidad'))
  sendCommand(parts.join(' '))
})

$('#form-ir').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const y = fd.get('y')
  sendCommand(y ? `ir ${fd.get('x')} ${y} ${fd.get('z')}` : `ir ${fd.get('x')} ${fd.get('z')}`)
})

$('#form-tunel').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const parts = ['tunel', fd.get('x1'), fd.get('y1'), fd.get('z1'), fd.get('x2'), fd.get('y2'), fd.get('z2')]
  if (fd.get('ancho')) parts.push(fd.get('ancho'))
  if (fd.get('alto')) parts.push(fd.get('alto'))
  sendCommand(parts.join(' '))
})

$('#form-railes').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const parts = ['railes', fd.get('x1'), fd.get('y1'), fd.get('z1'), fd.get('x2'), fd.get('y2'), fd.get('z2')]
  if (fd.get('powered')) parts.push(fd.get('powered'))
  sendCommand(parts.join(' '))
})

$('#form-poner').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  const parts = [fd.get('mode'), fd.get('bloque'), fd.get('x1'), fd.get('y1'), fd.get('z1'), fd.get('x2'), fd.get('y2'), fd.get('z2')]
  sendCommand(parts.join(' '))
})

$('#form-infra').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  sendCommand(`${fd.get('tipo')} ${fd.get('x')} ${fd.get('y')} ${fd.get('z')}`)
  e.target.reset()
})

$('#form-decir').addEventListener('submit', e => {
  e.preventDefault()
  const fd = new FormData(e.target)
  sendCommand(`decir ${fd.get('msg')}`)
  e.target.reset()
})

// Console & Filters
$('#log-filters').addEventListener('click', e => {
  const btn = e.target.closest('[data-filter]')
  if (!btn) return
  activeFilter = btn.dataset.filter
  $$('#log-filters [data-filter]').forEach(b => b.classList.remove('active'))
  btn.classList.add('active')
  renderAllLogs()
})

$('#btn-clear-logs').addEventListener('click', () => {
  allLogs = []
  renderAllLogs()
})

$('#console-form').addEventListener('submit', e => {
  e.preventDefault()
  const input = $('#console-input')
  const cmd = input.value.trim()
  if (!cmd) return
  cmdHistory.push(cmd)
  if (cmdHistory.length > 50) cmdHistory.shift()
  historyIdx = -1
  sendCommand(cmd, $('#console-target').value)
  input.value = ''
})

$('#console-input').addEventListener('keydown', e => {
  if (e.key === 'ArrowUp') {
    if (!cmdHistory.length) return
    e.preventDefault()
    historyIdx = historyIdx === -1 ? cmdHistory.length - 1 : Math.max(0, historyIdx - 1)
    e.target.value = cmdHistory[historyIdx] || ''
  } else if (e.key === 'ArrowDown') {
    if (historyIdx === -1) return
    e.preventDefault()
    historyIdx++
    if (historyIdx >= cmdHistory.length) {
      historyIdx = -1
      e.target.value = ''
    } else {
      e.target.value = cmdHistory[historyIdx] || ''
    }
  }
})

connectEvents()
