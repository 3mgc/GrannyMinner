const { createFlattenerBot, loadConfig } = require('./granny-bot')

const username = process.argv[2]
const label = process.argv[3] || username
const logChat = process.argv[4] === '1'
const botIndex = Number.parseInt(process.argv[5] || '1', 10) || 1
const totalBots = Number.parseInt(process.argv[6] || '1', 10) || 1

const config = loadConfig()
let reqCounter = 0
const pendingClaims = new Map()

function send (msg) {
  if (process.send) process.send(msg)
}

function claimBlock (key) {
  return new Promise(resolve => {
    const reqId = ++reqCounter
    const timer = setTimeout(() => {
      pendingClaims.delete(reqId)
      resolve(false)
    }, 2000)
    pendingClaims.set(reqId, granted => {
      clearTimeout(timer)
      resolve(granted)
    })
    send({ type: 'claim', key, reqId })
  })
}

function releaseBlock (key) {
  send({ type: 'release', key })
}

// Redirect console.log/error inside worker into clean TUI log messages
const origLog = console.log.bind(console)
const origErr = console.error.bind(console)
console.log = (...args) => send({ type: 'log', text: args.map(a => typeof a === 'string' ? a : JSON.stringify(a)).join(' ') })
console.error = (...args) => send({ type: 'log', text: `[ERR] ${args.map(a => typeof a === 'string' ? a : (a?.message || String(a))).join(' ')}` })

const inst = createFlattenerBot({
  username,
  label,
  botIndex,
  totalBots,
  sharedConfig: config,
  logChat,
  claimBlock,
  releaseBlock,
  saveConfig: () => {},
  onLog: text => send({ type: 'log', text }),
  onStatus: data => send({ type: 'status', data })
})

process.on('message', msg => {
  if (!msg || typeof msg !== 'object') return

  if (msg.type === 'peer_state' && msg.data) {
    inst.updatePeerState(msg.data)
    return
  }

  if (msg.type === 'claim_ack') {
    const cb = pendingClaims.get(msg.reqId)
    if (cb) {
      pendingClaims.delete(msg.reqId)
      cb(Boolean(msg.granted))
    }
    return
  }

  if (msg.type === 'command') {
    if (!inst.bot.entity) {
      send({ type: 'log', text: `[${label}] Aun no conectado.` })
      return
    }
    inst.handleCommand(config.owner || null, msg.text)
    return
  }

  if (msg.type === 'stop') {
    try {
      inst.bot.quit()
    } catch (_) {}
    origLog(`[${label}] Cerrando...`)
    setTimeout(() => process.exit(0), 150)
  }
})

// Keep Node happy if parent disconnects unexpectedly
process.on('disconnect', () => {
  try {
    inst.bot.quit()
  } catch (_) {}
  process.exit(0)
})

origErr && null
