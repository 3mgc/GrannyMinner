const fs = require('fs')
const path = require('path')
const readline = require('readline')
const mineflayer = require('mineflayer')
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder')
const toolPlugin = require('mineflayer-tool').plugin
const Vec3 = require('vec3')

const CONFIG_PATH = path.join(__dirname, 'config.json')

function loadConfig () {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'))
}

function saveConfig (cfg) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', 'utf8')
}

function createFlattenerBot (opts = {}) {
  const config = opts.sharedConfig || loadConfig()
  const botName = opts.username || config.username
  const claimedBlocks = opts.claimedBlocks || new Set()
  const claimBlock = opts.claimBlock || (async key => {
    if (claimedBlocks.has(key)) return false
    claimedBlocks.add(key)
    return true
  })
  const releaseBlock = opts.releaseBlock || (key => {
    claimedBlocks.delete(key)
  })
  const logChat = opts.logChat !== undefined ? opts.logChat : true
  const tag = opts.label || botName
  const botIndex = Number.isInteger(opts.botIndex) ? opts.botIndex : 1
  let totalBots = Number.isInteger(opts.totalBots) ? opts.totalBots : 1
  const peerPositions = [] // [{ idx, x, y, z }]
  const remoteClaims = new Set()
  const saveCfg = opts.saveConfig || (() => saveConfig(config))
  const emitLog = opts.onLog || (line => console.log(line))
  const onStatus = opts.onStatus || null

  const botOptions = {
    host: config.host,
    port: config.port,
    username: botName,
    auth: config.auth || 'offline'
  }
  if (config.version) {
    botOptions.version = config.version
  }

  const bot = mineflayer.createBot(botOptions)
bot.loadPlugin(pathfinder)
bot.loadPlugin(toolPlugin)

// Fix for MC 26.3+ (Mineflayer #4189): send tick_end after movement packets
// so the server does not kick the bot with invalid_player_movement.
const origWrite = bot._client.write.bind(bot._client)
let pendingDigFace = null // real visible face (0-5) used by safeDig, like a vanilla client
bot._client.write = (name, params) => {
  if (name === 'block_dig' && pendingDigFace !== null && params && (params.status === 0 || params.status === 2)) {
    params = { ...params, face: pendingDigFace }
  }
  const res = origWrite(name, params)
  if (name === 'position' || name === 'position_look' || name === 'look' || name === 'flying') {
    origWrite('tick_end', {})
  }
  return res
}

// Allow joining singleplayer / LAN Fabric worlds (e.g. LabyMod / Xaero's / content mods)
// by completing Fabric API's configuration-phase registry sync handshake.
bot._client.on('custom_payload', packet => {
  if (!packet || bot._client.state !== 'configuration') return
  const ch = packet.channel
  if (ch === 'minecraft:register' || ch === 'register' || ch === 'c:register') {
    const offered = Array.isArray(packet.data)
      ? packet.data
      : (Buffer.isBuffer(packet.data) ? packet.data.toString('ascii').split('\0') : [])
    if (offered.includes('fabric:registry/sync/complete') || offered.includes('fabric:registry/sync')) {
      try {
        origWrite('custom_payload', {
          channel: ch === 'c:register' ? 'c:register' : 'minecraft:register',
          data: Buffer.from('fabric:registry/sync', 'ascii')
        })
      } catch (_) {}
    }
  } else if (ch === 'fabric:registry/sync') {
    try {
      origWrite('custom_payload', {
        channel: 'fabric:registry/sync/complete',
        data: Buffer.alloc(0)
      })
    } catch (_) {}
  }
})

let isWorking = false
let currentTask = ''
let taskEpoch = 0
let isEating = false
let isDefending = false
let selfDefenseEnabled = config.selfDefense !== false
let autoReplantEnabled = config.autoReplant !== false
let shouldStop = false
let sleepOnlyMode = false
let isTryingToSleep = false
let sleepCooldownUntil = 0
let mcData = null
const fullChestCooldown = new Map() // "x,y,z" -> timestamp until retry

function stopAllActions (silent = false) {
  taskEpoch++
  shouldStop = true
  sleepOnlyMode = false
  isWorking = false
  currentTask = ''
  try { bot.stopDigging() } catch (_) {}
  try {
    bot.pathfinder.setGoal(null)
    bot.pathfinder.stop()
  } catch (_) {}
  try { bot.clearControlStates() } catch (_) {}
  try { bot.deactivateItem() } catch (_) {}
  if (bot.currentWindow) {
    try { bot.closeWindow(bot.currentWindow) } catch (_) {}
  }
  if (bot.isSleeping) {
    try { bot.wake() } catch (_) {}
  }
  if (!silent) {
    say('Tarea terminada / en pausa.')
  }
  if (onStatus) onStatus(getStatusSnapshot())
}

function beginTask (name) {
  stopAllActions(true)
  const myEpoch = ++taskEpoch
  shouldStop = false
  isWorking = true
  currentTask = name
  if (onStatus) onStatus(getStatusSnapshot())
  return {
    myEpoch,
    isAborted: () => shouldStop || taskEpoch !== myEpoch || !bot.entity,
    endTask: () => {
      if (taskEpoch === myEpoch) {
        isWorking = false
        currentTask = ''
        if (onStatus) onStatus(getStatusSnapshot())
      }
    }
  }
}

function isClaimedAnywhere (key) {
  return claimedBlocks.has(key) || remoteClaims.has(key)
}

function updatePeerState (state) {
  if (!state || typeof state !== 'object') return
  if (Number.isInteger(state.totalBots) && state.totalBots > 0) {
    totalBots = state.totalBots
  }
  if (Array.isArray(state.peers)) {
    peerPositions.length = 0
    for (const p of state.peers) {
      if (p.idx !== botIndex && Number.isFinite(p.x)) {
        peerPositions.push(p)
      }
    }
  }
  if (Array.isArray(state.claims)) {
    remoteClaims.clear()
    for (const k of state.claims) remoteClaims.add(k)
  }
}

function sleepMs (ms) {
  const startEpoch = taskEpoch
  return new Promise(resolve => {
    if (shouldStop || taskEpoch !== startEpoch) return resolve()
    const step = 80
    let elapsed = 0
    const timer = setInterval(() => {
      elapsed += step
      if (shouldStop || taskEpoch !== startEpoch || elapsed >= ms) {
        clearInterval(timer)
        resolve()
      }
    }, step)
  })
}

function isNightOrThunder () {
  if (!bot.time) return false
  const t = bot.time.timeOfDay
  const isNight = t >= 12541 && t <= 23458
  const isThunder = Boolean(bot.isRaining && bot.thunderState > 0)
  return isNight || isThunder
}

async function trySleepIfNight () {
  if (!sleepOnlyMode || isTryingToSleep || !bot.entity || bot.isSleeping) return
  if (!isNightOrThunder()) return
  if (Date.now() < sleepCooldownUntil) return

  isTryingToSleep = true
  try {
    let bedBlock = null
    if (config.bed) {
      const bedPos = new Vec3(config.bed.x, config.bed.y, config.bed.z)
      if (bot.entity.position.distanceTo(bedPos) > 4) {
        await moveNear(bedPos, 2, 30000)
      }
      bedBlock = bot.blockAt(bedPos)
      if (!bedBlock || !bedBlock.name.endsWith('_bed')) {
        bedBlock = bot.findBlock({
          point: bedPos,
          maxDistance: 4,
          matching: b => b.name.endsWith('_bed')
        })
      }
    } else {
      bedBlock = bot.findBlock({
        point: bot.entity.position,
        maxDistance: 16,
        matching: b => b.name.endsWith('_bed')
      })
    }

    if (!bedBlock || !bedBlock.name.endsWith('_bed')) {
      sleepCooldownUntil = Date.now() + 10000
      say('No encontre ninguna cama para dormir. Usa: dormir <x> <y> <z>')
      return
    }

    if (bot.entity.position.distanceTo(bedBlock.position) > 3.5) {
      await moveNear(bedBlock.position, 2, 30000)
    }
    await bot.lookAt(bedBlock.position.offset(0.5, 0.5, 0.5), false)
    await bot.sleep(bedBlock)
    say(`Durmiendo en (${bedBlock.position.x}, ${bedBlock.position.y}, ${bedBlock.position.z})...`)
  } catch (err) {
    sleepCooldownUntil = Date.now() + 5000
    say(`No pude dormir: ${err.message}`)
  } finally {
    isTryingToSleep = false
  }
}

const BANNED_FOODS = new Set([
  'rotten_flesh',
  'poisonous_potato',
  'spider_eye',
  'pufferfish',
  'chorus_fruit',
  'suspicious_stew'
])

const TOOL_TIER_SCORE = {
  netherite: 6,
  diamond: 5,
  iron: 4,
  copper: 3,
  stone: 2,
  golden: 1,
  wooden: 0
}

// Minimum pickaxe tier required so ores/blocks actually drop their item
const MIN_PICKAXE_TIER = {
  ancient_debris: 5,
  obsidian: 5,
  crying_obsidian: 5,
  respawn_anchor: 5,
  netherite_block: 5,
  diamond_ore: 4,
  deepslate_diamond_ore: 4,
  diamond_block: 4,
  gold_ore: 4,
  deepslate_gold_ore: 4,
  gold_block: 4,
  raw_gold_block: 4,
  emerald_ore: 4,
  deepslate_emerald_ore: 4,
  emerald_block: 4,
  redstone_ore: 4,
  deepslate_redstone_ore: 4,
  iron_ore: 2,
  deepslate_iron_ore: 2,
  iron_block: 2,
  raw_iron_block: 2,
  lapis_ore: 2,
  deepslate_lapis_ore: 2,
  lapis_block: 2,
  copper_ore: 2,
  deepslate_copper_ore: 2,
  copper_block: 2,
  raw_copper_block: 2
}

const PIGLIN_GOLD_BLOCKS = new Set([
  'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore',
  'raw_gold_block', 'gold_block', 'gilded_blackstone'
])

function isInNether () {
  const dim = bot.game && bot.game.dimension ? String(bot.game.dimension).toLowerCase() : ''
  return dim.includes('nether')
}

function findNearbyPiglin (maxDist = 18) {
  if (!bot.entity) return null
  let nearest = null
  let bestDist = maxDist
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.position) continue
    const eName = (entity.name || '').toLowerCase()
    if (eName !== 'piglin') continue
    if (entity.metadata && entity.metadata[9] === 0) continue
    const d = bot.entity.position.distanceTo(entity.position)
    if (d < bestDist) {
      bestDist = d
      nearest = entity
    }
  }
  return nearest
}

function isSafeFromPiglins (actionLabel = 'esta accion', maxDist = 18) {
  if (!isInNether()) return true
  const piglin = findNearbyPiglin(maxDist)
  if (!piglin) return true
  const dist = bot.entity ? bot.entity.position.distanceTo(piglin.position).toFixed(1) : '?'
  say(`[NETHER] Piglin cerca (${dist}m). Evitando ${actionLabel} para no provocarlo.`)
  return false
}

function getToolTierScore (item) {
  if (!item || !item.name) return -1
  const tier = item.name.split('_')[0]
  return TOOL_TIER_SCORE[tier] ?? -1
}

function getRequiredPickaxeTier (block) {
  if (!block || !block.name) return 0
  return MIN_PICKAXE_TIER[block.name] || 0
}

function preferredToolSuffix (block) {
  const mat = (block.material || '').toLowerCase()
  const name = (block.name || '').toLowerCase()

  if (mat.includes('mineable/pickaxe') || mat.includes('rock') || mat.includes('stone') || mat.includes('metal') ||
      /stone|cobble|deepslate|granite|diorite|andesite|ore|brick|obsidian|terracotta|concrete|sandstone|netherrack|basalt|blackstone|tuff|calcite|prismarine|quartz|purpur|end_stone|iron_block|gold_block|copper|ancient_debris|netherite_block|gilded_blackstone/.test(name)) {
    return '_pickaxe'
  }
  if (mat.includes('mineable/shovel') || mat.includes('dirt') || mat.includes('sand') || mat.includes('snow') || mat.includes('clay') ||
      /dirt|grass_block|sand|gravel|clay|soul_sand|soul_soil|snow|mud|mycelium|podzol|concrete_powder|farmland|path/.test(name)) {
    return '_shovel'
  }
  if (mat.includes('mineable/axe') || mat.includes('wood') ||
      /log|planks|wood|fence|door|trapdoor|crafting_table|barrel|chest|bookshelf|bamboo|stem|hyphae/.test(name)) {
    return '_axe'
  }
  return null
}

const ARMOR_TIER_SCORE = {
  netherite: 6,
  diamond: 5,
  iron: 4,
  chainmail: 3,
  copper: 3,
  golden: 2,
  turtle: 2,
  leather: 1
}

const PLANK_NAMES = [
  'oak_planks', 'spruce_planks', 'birch_planks', 'jungle_planks',
  'acacia_planks', 'dark_oak_planks', 'mangrove_planks', 'cherry_planks',
  'pale_oak_planks', 'bamboo_planks', 'crimson_planks', 'warped_planks'
]

const LOG_NAMES = [
  'oak_log', 'spruce_log', 'birch_log', 'jungle_log',
  'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
  'pale_oak_log', 'crimson_stem', 'warped_stem'
]

const STONE_CRAFT_MATERIALS = ['cobblestone', 'cobbled_deepslate', 'blackstone']

const HOSTILE_MOBS = new Set([
  'zombie', 'zombie_villager', 'husk', 'drowned',
  'skeleton', 'stray', 'bogged', 'wither_skeleton',
  'spider', 'cave_spider', 'creeper', 'witch',
  'pillager', 'vindicator', 'evoker', 'ravager', 'vex',
  'silverfish', 'endermite', 'slime', 'magma_cube', 'phantom',
  'piglin_brute', 'hoglin', 'zoglin', 'blaze'
])

function getSafeEnchants (item) {
  if (!item) return []
  try {
    const e = item.enchants
    return Array.isArray(e) ? e : []
  } catch (_) {
    return []
  }
}

function getEnchantLevel (item, enchName) {
  for (const e of getSafeEnchants(item)) {
    if (e && typeof e.name === 'string' && e.name.includes(enchName)) {
      return Number(e.lvl) || 1
    }
  }
  return 0
}

function getRemainingDurability (item) {
  if (!item) return Infinity
  try {
    const maxDur = item.maxDurability || (mcData && mcData.items[item.type] && mcData.items[item.type].maxDurability)
    if (!maxDur) return Infinity
    const used = Number(item.durabilityUsed) || 0
    return Math.max(0, maxDur - used)
  } catch (_) {
    return Infinity
  }
}

function isValuableToolNearBreak (item) {
  const tier = item.name.split('_')[0]
  const isHighTier = tier === 'diamond' || tier === 'netherite'
  const isEnchanted = getSafeEnchants(item).length > 0
  if (!isHighTier && !isEnchanted) return false
  return getRemainingDurability(item) <= 12
}

function scoreTool (item) {
  if (isValuableToolNearBreak(item)) return -1000
  const tier = item.name.split('_')[0]
  let score = (TOOL_TIER_SCORE[tier] ?? 0) * 15
  score += getEnchantLevel(item, 'efficiency') * 6
  score += getEnchantLevel(item, 'unbreaking') * 2
  score += getSafeEnchants(item).length
  return score
}

function getSortedChests (forDeposit = false) {
  const list = Array.isArray(config.chests) ? [...config.chests] : []
  if (!bot.entity || list.length <= 1) return list
  const now = Date.now()
  const pos = bot.entity.position
  return list.sort((a, b) => {
    if (forDeposit) {
      const aFull = (fullChestCooldown.get(`${a.x},${a.y},${a.z}`) || 0) > now ? 1 : 0
      const bFull = (fullChestCooldown.get(`${b.x},${b.y},${b.z}`) || 0) > now ? 1 : 0
      if (aFull !== bFull) return aFull - bFull
    }
    const da = (a.x - pos.x) ** 2 + (a.y - pos.y) ** 2 + (a.z - pos.z) ** 2
    const db = (b.x - pos.x) ** 2 + (b.y - pos.y) ** 2 + (b.z - pos.z) ** 2
    return da - db
  })
}

const CRAFT_RECIPES = {
  _pickaxe: { headCount: 3, stick: 2 },
  _shovel: { headCount: 1, stick: 2 },
  _axe: { headCount: 3, stick: 2 },
  _sword: { headCount: 2, stick: 1 }
}

const craftCooldownUntil = {}

function countInventoryItem (itemName) {
  return bot.inventory.items()
    .filter(i => i.name === itemName)
    .reduce((sum, i) => sum + i.count, 0)
}

async function withdrawFromChests (needed) {
  // needed: { item_name: count, ... }
  const reqNames = Object.keys(needed).filter(k => (needed[k] || 0) > 0)
  const hasAll = () => reqNames.every(name => countInventoryItem(name) >= needed[name])
  if (hasAll()) return true

  for (const c of getSortedChests(false)) {
    if (shouldStop || hasAll()) break

    const chestPos = new Vec3(c.x, c.y, c.z)
    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) continue
      if (!isSafeFromPiglins('abrir cofre', 18)) continue

      const chest = await bot.openContainer(chestBlock)
      const items = chest.containerItems()

      for (const reqName of reqNames) {
        const missing = Math.max(0, (needed[reqName] || 0) - countInventoryItem(reqName))
        if (missing === 0) continue
        const available = items.filter(i => i.name === reqName)
        let left = missing
        for (const stack of available) {
          if (left <= 0) break
          const take = Math.min(left, stack.count)
          try {
            await chest.withdraw(stack.type, null, take)
            left -= take
          } catch (err) {
            console.log(`[COFRE] No pude sacar ${reqName} de (${c.x},${c.y},${c.z}): ${err.message}`)
            break
          }
        }
      }

      chest.close()
    } catch (err) {
      console.log(`[COFRE] Error revisando cofre (${c.x},${c.y},${c.z}): ${err.message}`)
    }
  }

  return hasAll()
}

function countInventoryAny (names) {
  const set = new Set(names)
  return bot.inventory.items()
    .filter(i => set.has(i.name))
    .reduce((sum, i) => sum + i.count, 0)
}

async function ensurePlanks (minCount = 2) {
  if (!mcData) return false
  if (countInventoryAny(PLANK_NAMES) >= minCount) return true

  await withdrawAnyFromChests(PLANK_NAMES, Math.max(8, minCount))
  if (countInventoryAny(PLANK_NAMES) >= minCount) return true

  // Craft planks from logs (1 log -> 4 planks, 2x2 inventory craft)
  if (countInventoryAny(LOG_NAMES) === 0) {
    await withdrawAnyFromChests(LOG_NAMES, Math.ceil(minCount / 4) + 1)
  }
  const logItem = bot.inventory.items().find(i => LOG_NAMES.includes(i.name))
  if (!logItem) return false

  for (const plankName of PLANK_NAMES) {
    const plankInfo = mcData.itemsByName[plankName]
    if (!plankInfo) continue
    const recipes = bot.recipesFor(plankInfo.id, null, 1, null)
    if (recipes && recipes.length > 0) {
      const batches = Math.min(logItem.count, Math.ceil(minCount / 4))
      await bot.craft(recipes[0], batches, null)
      return countInventoryAny(PLANK_NAMES) >= minCount
    }
  }
  return false
}

async function ensureSticks (minCount = 2) {
  if (!mcData) return false
  if (countInventoryItem('stick') >= minCount) return true

  await withdrawFromChests({ stick: Math.max(8, minCount) })
  if (countInventoryItem('stick') >= minCount) return true

  // Craft sticks from planks (2 planks -> 4 sticks, 2x2 inventory craft)
  const planksNeeded = Math.ceil(minCount / 4) * 2
  const gotPlanks = await ensurePlanks(planksNeeded)
  if (!gotPlanks) return false

  const stickInfo = mcData.itemsByName.stick
  if (!stickInfo) return false
  const recipes = bot.recipesFor(stickInfo.id, null, 1, null)
  if (!recipes || recipes.length === 0) return false

  await bot.craft(recipes[0], Math.ceil(minCount / 4), null)
  return countInventoryItem('stick') >= minCount
}

async function approachCraftingTable (force = false) {
  let tableBlock = null
  if (config.craftingTable) {
    const tablePos = new Vec3(config.craftingTable.x, config.craftingTable.y, config.craftingTable.z)
    if (bot.entity.position.distanceTo(tablePos) > 4) {
      await moveNear(tablePos, 3, 45000).catch(() => {})
    }
    tableBlock = bot.blockAt(tablePos)
    if (!tableBlock || tableBlock.name !== 'crafting_table') {
      tableBlock = bot.findBlock({
        point: tablePos,
        maxDistance: 6,
        matching: b => b.name === 'crafting_table'
      })
    }
  }
  if (!tableBlock) {
    tableBlock = bot.findBlock({
      point: bot.entity.position,
      maxDistance: 24,
      matching: b => b.name === 'crafting_table'
    })
    if (tableBlock && bot.entity.position.distanceTo(tableBlock.position) > 4) {
      await moveNear(tableBlock.position, 3, 30000).catch(() => {})
      tableBlock = bot.blockAt(tableBlock.position)
    }
  }
  if (!tableBlock && force) {
    say('No encontre mesa de crafteo registrada ni cercana. Usa: mesa <x> <y> <z>')
  }
  return tableBlock && tableBlock.name === 'crafting_table' ? tableBlock : null
}

async function craftIronToolIfNeeded (suffix, force = false) {
  const spec = CRAFT_RECIPES[suffix]
  if (!spec || !mcData) return false

  const now = Date.now()
  if (!force && craftCooldownUntil[suffix] && now < craftCooldownUntil[suffix]) {
    return false
  }

  // Ensure sticks (from inventory, chests, planks, or logs!)
  const hasSticks = await ensureSticks(spec.stick)
  if (!hasSticks) {
    craftCooldownUntil[suffix] = Date.now() + 45000
    if (force) say(`No encontre palos, tablones ni troncos para craftear *${suffix}.`)
    return false
  }

  // Determine best material tier available: iron -> stone -> wooden
  const tierCandidates = [
    { prefix: 'iron', materials: ['iron_ingot'] },
    { prefix: 'stone', materials: STONE_CRAFT_MATERIALS },
    { prefix: 'wooden', materials: PLANK_NAMES }
  ]

  let chosenToolName = null
  for (const cand of tierCandidates) {
    if (countInventoryAny(cand.materials) < spec.headCount) {
      if (cand.prefix === 'wooden') {
        await ensurePlanks(spec.headCount)
      } else {
        await withdrawAnyFromChests(cand.materials, spec.headCount * 2)
      }
    }
    if (countInventoryAny(cand.materials) >= spec.headCount) {
      chosenToolName = `${cand.prefix}${suffix}`
      break
    }
  }

  if (!chosenToolName) {
    craftCooldownUntil[suffix] = Date.now() + 45000
    say(`Sin materiales (hierro/adoquin/madera) para craftear *${suffix}.`)
    return false
  }

  try {
    const tableBlock = await approachCraftingTable(force)
    if (!tableBlock) {
      craftCooldownUntil[suffix] = Date.now() + 45000
      return false
    }

    const itemInfo = mcData.itemsByName[chosenToolName]
    if (!itemInfo) return false

    const recipes = bot.recipesFor(itemInfo.id, null, 1, tableBlock)
    if (!recipes || recipes.length === 0) {
      craftCooldownUntil[suffix] = Date.now() + 45000
      if (force) say(`No pude obtener receta de ${chosenToolName}.`)
      return false
    }

    await bot.lookAt(tableBlock.position.offset(0.5, 0.5, 0.5), false)
    await bot.craft(recipes[0], 1, tableBlock)
    delete craftCooldownUntil[suffix]
    say(`Craftee ${chosenToolName} automaticamente!`)
    return true
  } catch (err) {
    craftCooldownUntil[suffix] = Date.now() + 45000
    say(`Error al craftear ${chosenToolName}: ${err.message}`)
    return false
  }
}

async function equipBestToolForBlock (block) {
  const suffix = preferredToolSuffix(block)
  const reqTier = getRequiredPickaxeTier(block)
  if (suffix) {
    const matchesTool = i => {
      if (!i.name.endsWith(suffix) || isValuableToolNearBreak(i)) return false
      if (suffix === '_pickaxe' && reqTier > 0 && getToolTierScore(i) < reqTier) return false
      return true
    }

    let matching = bot.inventory.items()
      .filter(matchesTool)
      .sort((a, b) => scoreTool(b) - scoreTool(a))

    if (matching.length === 0 && CRAFT_RECIPES[suffix] && (suffix !== '_pickaxe' || reqTier <= 4)) {
      const crafted = await craftIronToolIfNeeded(suffix, false)
      if (crafted) {
        matching = bot.inventory.items()
          .filter(matchesTool)
          .sort((a, b) => scoreTool(b) - scoreTool(a))
      }
    }

    if (matching.length > 0) {
      const best = matching[0]
      if (!bot.heldItem || bot.heldItem.slot !== best.slot) {
        await bot.equip(best, 'hand')
      }
      return { ok: true, item: best }
    }

    if (suffix === '_pickaxe' && reqTier > 0) {
      const tierName = reqTier >= 5 ? 'diamante/netherita' : (reqTier >= 4 ? 'hierro+' : 'piedra+')
      say(`[TOOL] Necesito pico de ${tierName} para picar ${block.name} (evitando destruirlo).`)
      return { ok: false, reason: 'insufficient_tool_tier', requiredTier: reqTier }
    }
  }

  try {
    await bot.tool.equipForBlock(block, { requireHarvest: reqTier > 0 })
    return { ok: true, item: bot.heldItem }
  } catch (err) {
    console.log(`[TOOL] Error en equipForBlock(${block.name}): ${err.message}`)
    return { ok: reqTier === 0, reason: err.message }
  }
}

async function equipBestArmor () {
  if (!bot.entity || !bot.inventory) return
  const inNether = isInNether()
  const slots = [
    { suffix: '_helmet', dest: 'head', slotIdx: 5 },
    { suffix: '_chestplate', dest: 'torso', slotIdx: 6 },
    { suffix: '_leggings', dest: 'legs', slotIdx: 7 },
    { suffix: '_boots', dest: 'feet', slotIdx: 8 }
  ]
  const isGoldArmor = item => Boolean(item && item.name && item.name.startsWith('golden_'))
  const countEquippedGold = () => slots.filter(s => isGoldArmor(bot.inventory.slots[s.slotIdx])).length

  const scoreArmor = item => {
    if (!item) return -1
    const tier = item.name.split('_')[0]
    return (ARMOR_TIER_SCORE[tier] ?? 0) * 10 + getEnchantLevel(item, 'protection') * 3 + getSafeEnchants(item).length
  }

  for (const s of slots) {
    const current = bot.inventory.slots[s.slotIdx]
    const candidates = bot.inventory.items()
      .filter(i => i.name.endsWith(s.suffix) && !isValuableToolNearBreak(i))
      .sort((a, b) => scoreArmor(b) - scoreArmor(a))
    if (candidates.length > 0 && scoreArmor(candidates[0]) > scoreArmor(current)) {
      // In the Nether, do not replace our ONLY equipped gold armor piece with a non-gold piece
      if (inNether && isGoldArmor(current) && !isGoldArmor(candidates[0]) && countEquippedGold() <= 1) {
        continue
      }
      try {
        await bot.equip(candidates[0], s.dest)
      } catch (_) {}
    }
  }

  // In the Nether, ensure at least one piece of gold armor is worn (prefer boots/helmet to keep defense high)
  if (inNether && countEquippedGold() === 0) {
    const goldPriority = [
      { name: 'golden_boots', dest: 'feet' },
      { name: 'golden_helmet', dest: 'head' },
      { name: 'golden_leggings', dest: 'legs' },
      { name: 'golden_chestplate', dest: 'torso' }
    ]
    for (const gp of goldPriority) {
      const goldItem = bot.inventory.items().find(i => i.name === gp.name && !isValuableToolNearBreak(i))
      if (goldItem) {
        try {
          await bot.equip(goldItem, gp.dest)
          say(`[NETHER] Equipe ${goldItem.name} para evitar aggro de Piglins.`)
          break
        } catch (_) {}
      }
    }
  }

  // Equip shield in off-hand if free
  const offhand = bot.inventory.slots[45]
  if (!offhand || offhand.name !== 'shield') {
    const shield = bot.inventory.items().find(i => i.name === 'shield')
    if (shield) {
      try {
        await bot.equip(shield, 'off-hand')
      } catch (_) {}
    }
  }
}

async function equipBestWeapon () {
  const weapons = bot.inventory.items()
    .filter(i => (i.name.endsWith('_sword') || i.name.endsWith('_axe')) && !isValuableToolNearBreak(i))
    .sort((a, b) => {
      const scoreW = it => {
        const tier = it.name.split('_')[0]
        const isSword = it.name.endsWith('_sword') ? 4 : 0
        return (TOOL_TIER_SCORE[tier] ?? 0) * 10 + isSword + getEnchantLevel(it, 'sharpness') * 4
      }
      return scoreW(b) - scoreW(a)
    })
  if (weapons.length > 0) {
    const w = weapons[0]
    if (!bot.heldItem || bot.heldItem.slot !== w.slot) {
      await bot.equip(w, 'hand').catch(() => {})
    }
    return w
  }
  return null
}

function findNearestHostile (maxDist = 6) {
  if (!bot.entity) return null
  let nearest = null
  let bestDist = maxDist
  for (const entity of Object.values(bot.entities)) {
    if (!entity || entity === bot.entity || !entity.position) continue
    const eName = (entity.name || '').toLowerCase()
    if (!HOSTILE_MOBS.has(eName)) continue
    if (entity.metadata && entity.metadata[9] === 0) continue // dead entity check
    const d = bot.entity.position.distanceTo(entity.position)
    if (d < bestDist) {
      bestDist = d
      nearest = entity
    }
  }
  return nearest
}

async function evadeCreeper (creeper) {
  if (!bot.entity || !creeper || !creeper.position) return
  say('[DEFENSA] Creeper cerca! Tomando distancia...')
  bot.pathfinder.stop()
  const away = bot.entity.position.minus(creeper.position)
  away.y = 0
  const norm = away.norm() > 0.01 ? away.scaled(1 / away.norm()) : new Vec3(1, 0, 0)
  const safeTarget = bot.entity.position.plus(norm.scaled(9))
  try {
    await moveNear(safeTarget, 2, 3500)
  } catch (_) {
    await bot.lookAt(bot.entity.position.plus(norm.scaled(4)).offset(0, 1.5, 0), true).catch(() => {})
    bot.setControlState('forward', true)
    bot.setControlState('sprint', true)
    bot.setControlState('jump', true)
    await new Promise(r => setTimeout(r, 1200))
    bot.setControlState('forward', false)
    bot.setControlState('sprint', false)
    bot.setControlState('jump', false)
  }
}

async function checkAndHandleThreats (maxDist = 5) {
  if (!selfDefenseEnabled || isDefending || !bot.entity || bot.isSleeping) return false
  const threat = findNearestHostile(Math.max(maxDist, 6.5))
  if (!threat) return false

  const eName = (threat.name || '').toLowerCase()
  const dist = bot.entity.position.distanceTo(threat.position)
  if (eName !== 'creeper' && dist > maxDist) return false

  isDefending = true
  try {
    if (eName === 'creeper') {
      await evadeCreeper(threat)
      return true
    }

    bot.pathfinder.stop()
    await equipBestArmor()
    const weapon = await equipBestWeapon()
    const cooldownMs = weapon && weapon.name.endsWith('_axe') ? 950 : 620
    const hasShield = Boolean(bot.inventory.slots[45] && bot.inventory.slots[45].name === 'shield')

    say(`[DEFENSA] Atacando ${eName} (${dist.toFixed(1)}m)...`)
    const combatStart = Date.now()
    while (bot.entity && Date.now() - combatStart < 9000) {
      const live = bot.entities[threat.id]
      if (!live || !live.position) break
      const d = bot.entity.position.distanceTo(live.position)
      if (d > 8.5) break

      if ((live.name || '').toLowerCase() === 'creeper' && d < 6) {
        await evadeCreeper(live)
        break
      }

      await bot.lookAt(live.position.offset(0, (live.height || 1.6) * 0.75, 0), true).catch(() => {})

      if (d > 3.2) {
        bot.setControlState('forward', true)
        bot.setControlState('sprint', true)
        await new Promise(r => setTimeout(r, 220))
        bot.setControlState('forward', false)
        bot.setControlState('sprint', false)
      } else {
        if (hasShield) bot.deactivateItem()
        bot.attack(live)
        // Brief strafe + raise shield during weapon recharge
        const strafe = Math.random() < 0.5 ? 'left' : 'right'
        bot.setControlState(strafe, true)
        if (hasShield) bot.activateItem(true)
        await new Promise(r => setTimeout(r, cooldownMs))
        bot.setControlState(strafe, false)
        if (hasShield) bot.deactivateItem()
      }

      if (bot.health < 12) {
        await tryEatIfHungry(true)
      }
    }
    return true
  } finally {
    try { bot.deactivateItem() } catch (_) {}
    bot.clearControlStates()
    isDefending = false
  }
}

let foodCooldownUntil = 0

async function withdrawFoodFromChests (foodsByName, maxCount = 16) {
  if (!config.chests || config.chests.length === 0) return false

  for (const c of getSortedChests(false)) {
    const chestPos = new Vec3(c.x, c.y, c.z)
    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) continue
      if (!isSafeFromPiglins('abrir cofre', 18)) continue

      const chest = await bot.openContainer(chestBlock)
      const foodStacks = chest.containerItems()
        .filter(item => foodsByName[item.name] && !BANNED_FOODS.has(item.name))
        .sort((a, b) => (foodsByName[b.name].effectiveQuality || foodsByName[b.name].foodPoints || 0) - (foodsByName[a.name].effectiveQuality || foodsByName[a.name].foodPoints || 0))

      if (foodStacks.length > 0) {
        const best = foodStacks[0]
        const take = Math.min(maxCount, best.count)
        try {
          await chest.withdraw(best.type, null, take)
          chest.close()
          say(`Saque ${take} de ${best.name} del cofre (${c.x},${c.y},${c.z}).`)
          return true
        } catch (err) {
          console.log(`[COMIDA] No pude sacar ${best.name} de (${c.x},${c.y},${c.z}): ${err.message}`)
        }
      }
      chest.close()
    } catch (err) {
      console.log(`[COMIDA] Error revisando cofre (${c.x},${c.y},${c.z}): ${err.message}`)
    }
  }
  return false
}

async function tryEatIfHungry (forceHeal = false) {
  if (isEating || !mcData || !bot.entity) return
  const threshold = config.autoEatThreshold ?? 14
  const needsHealing = (bot.health ?? 20) < 16 && (bot.food ?? 20) < 20
  if (!forceHeal && !needsHealing && bot.food > threshold) return
  if ((bot.food ?? 20) >= 20) return

  const foodsByName = mcData.foodsByName || {}
  const missingFood = Math.max(1, 20 - (bot.food ?? 20))
  const findFood = () => bot.inventory.items()
    .filter(item => foodsByName[item.name] && !BANNED_FOODS.has(item.name))
    .sort((a, b) => {
      const fa = foodsByName[a.name]
      const fb = foodsByName[b.name]
      if (needsHealing || forceHeal) {
        return (fb.effectiveQuality || fb.foodPoints || 0) - (fa.effectiveQuality || fa.foodPoints || 0)
      }
      // Prefer food that fills missing hunger without huge waste, tie-break by quality
      const wasteA = Math.max(0, (fa.foodPoints || 0) - missingFood - 2)
      const wasteB = Math.max(0, (fb.foodPoints || 0) - missingFood - 2)
      if (wasteA !== wasteB) return wasteA - wasteB
      return (fb.effectiveQuality || fb.foodPoints || 0) - (fa.effectiveQuality || fa.foodPoints || 0)
    })[0]

  let foodItem = findFood()

  isEating = true
  try {
    if (!foodItem) {
      const now = Date.now()
      if (now < foodCooldownUntil) return
      say('Sin comida. Buscando en los cofres...')
      const gotFood = await withdrawFoodFromChests(foodsByName, 16)
      if (!gotFood) {
        foodCooldownUntil = Date.now() + 60000
        say('No encontre comida en los cofres.')
        return
      }
      foodItem = findFood()
      if (!foodItem) return
    }

    await bot.equip(foodItem, 'hand')
    await bot.consume()
    foodCooldownUntil = 0
    console.log(`[${tag}] [COMIDA] Comi ${foodItem.name} (HP: ${Math.round(bot.health)}/20, hambre: ${bot.food}/20)`)
  } catch (err) {
    console.log(`[${tag}] [COMIDA] No pude comer ${foodItem ? foodItem.name : '?'}: ${err.message}`)
  } finally {
    isEating = false
  }
}

const SKIP_BLOCKS = new Set([
  'air',
  'cave_air',
  'void_air',
  'water',
  'lava',
  'bedrock',
  'chest',
  'trapped_chest',
  'barrel',
  'ender_chest'
])

let lastChatAt = 0
const chatQueue = []
let chatTimer = null

function flushChatQueue () {
  if (chatQueue.length === 0) {
    chatTimer = null
    return
  }
  if (!bot.entity || shouldStop && chatQueue.length > 3) {
    chatQueue.length = 0
    chatTimer = null
    return
  }
  const now = Date.now()
  const wait = Math.max(0, 600 - (now - lastChatAt))
  if (wait > 0) {
    chatTimer = setTimeout(flushChatQueue, wait)
    return
  }
  const msg = chatQueue.shift()
  lastChatAt = Date.now()
  try {
    bot.chat(msg)
  } catch (err) {
    console.log(`[CHAT] Error: ${err.message}`)
  }
  chatTimer = chatQueue.length > 0 ? setTimeout(flushChatQueue, 600) : null
}

function say (msg) {
  emitLog(`[${tag}] ${msg}`)
  if (config.silentChat) return
  if (bot.entity) {
    chatQueue.push(msg)
    if (!chatTimer) flushChatQueue()
  }
}

const DEFAULT_KEEP_SUFFIXES = ['_helmet', '_chestplate', '_leggings', '_boots']

function isFireResistancePotion (item) {
  if (!item || item.name !== 'potion') return false
  try {
    const nbtPotion = item.nbt?.value?.Potion?.value
    if (typeof nbtPotion === 'string' && nbtPotion.includes('fire_resistance')) return true
    if (Array.isArray(item.components)) {
      const serialized = JSON.stringify(item.components)
      if (serialized.includes('fire_resistance')) return true
    }
    if (item.componentMap && typeof item.componentMap.get === 'function') {
      const pc = item.componentMap.get('potion_contents')
      if (pc && JSON.stringify(pc).includes('fire_resistance')) return true
    }
  } catch (_) {}
  return false
}

function hasFireResistanceEffect () {
  if (!bot.entity || !bot.entity.effects) return false
  // Effect ID 12 is Fire Resistance in Minecraft
  return Boolean(bot.entity.effects[12] || bot.entity.effects['12'])
}

async function tryDrinkFireResistance () {
  if (!bot.entity || hasFireResistanceEffect()) return false
  const pot = bot.inventory.items().find(isFireResistancePotion)
  if (!pot) return false
  try {
    await bot.equip(pot, 'hand')
    await bot.consume()
    say('[SEGURIDAD] Bebi pocion de Resistencia al Fuego!')
    return true
  } catch (err) {
    console.log(`[SEGURIDAD] No pude beber pocion de resistencia al fuego: ${err.message}`)
    return false
  }
}

function isKeepItem (item, extraKeepNames = []) {
  if (extraKeepNames.includes(item.name)) return true
  if (item.name === 'shield') return true
  if (isFireResistancePotion(item)) return true
  if (DEFAULT_KEEP_SUFFIXES.some(s => item.name.endsWith(s))) return true
  const keywords = config.keepKeywords || []
  return keywords.some(k => item.name.includes(k))
}

/**
 * Ray-casting point-in-polygon check in XZ plane.
 * polygon: array of { x, z }
 */
function pointInPolygon (x, z, polygon) {
  let inside = false
  for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
    const xi = polygon[i].x
    const zi = polygon[i].z
    const xj = polygon[j].x
    const zj = polygon[j].z

    const intersect =
      ((zi > z) !== (zj > z)) &&
      (x < ((xj - xi) * (z - zi)) / (zj - zi + 1e-12) + xi)
    if (intersect) inside = !inside
  }
  return inside
}

function getPolygonBounds (polygon) {
  let minX = Infinity, maxX = -Infinity
  let minZ = Infinity, maxZ = -Infinity
  for (const p of polygon) {
    if (p.x < minX) minX = p.x
    if (p.x > maxX) maxX = p.x
    if (p.z < minZ) minZ = p.z
    if (p.z > maxZ) maxZ = p.z
  }
  return {
    minX: Math.floor(minX),
    maxX: Math.ceil(maxX),
    minZ: Math.floor(minZ),
    maxZ: Math.ceil(maxZ)
  }
}

function sortPolygonAroundCenter (polygon) {
  const cx = polygon.reduce((s, p) => s + p.x, 0) / polygon.length
  const cz = polygon.reduce((s, p) => s + p.z, 0) / polygon.length
  return [...polygon].sort((a, b) => Math.atan2(a.z - cz, a.x - cx) - Math.atan2(b.z - cz, b.x - cx))
}

function segmentsIntersect (a, b, c, d) {
  const ccw = (p1, p2, p3) => (p3.z - p1.z) * (p2.x - p1.x) > (p2.z - p1.z) * (p3.x - p1.x)
  return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d)
}

function isSelfIntersecting (polygon) {
  const n = polygon.length
  if (n < 4) return false
  for (let i = 0; i < n; i++) {
    const a = polygon[i]
    const b = polygon[(i + 1) % n]
    for (let j = i + 2; j < n; j++) {
      if (i === 0 && j === n - 1) continue
      const c = polygon[j]
      const d = polygon[(j + 1) % n]
      if (segmentsIntersect(a, b, c, d)) return true
    }
  }
  return false
}

const HAZARD_BLOCK_NAMES = [
  'lava',
  'fire',
  'soul_fire',
  'magma_block',
  'cactus',
  'sweet_berry_bush',
  'wither_rose',
  'powder_snow',
  'campfire',
  'soul_campfire',
  'cobweb'
]

const PLUG_BLOCK_NAMES = [
  'cobblestone',
  'cobbled_deepslate',
  'stone',
  'dirt',
  'netherrack',
  'andesite',
  'diorite',
  'granite',
  'tuff'
]

function configureMovements () {
  if (!mcData) return
  const movements = new Movements(bot, mcData)
  movements.canDig = false
  movements.allow1by1towers = false
  movements.maxDropDown = 4
  movements.canOpenDoors = true
  movements.allowParkour = true
  movements.allowSprinting = (bot.food ?? 20) > 6

  for (const hName of HAZARD_BLOCK_NAMES) {
    const b = mcData.blocksByName[hName]
    if (b) movements.blocksToAvoid.add(b.id)
  }
  bot.pathfinder.setMovements(movements)
}

// ---------------------------------------------------------------------------
// Legit mining: only dig blocks the bot can actually SEE and REACH, like a player.
// ---------------------------------------------------------------------------
const PLAYER_REACH = 4.5 // vanilla survival block interaction range (from the eyes)

const DIG_FACES = [
  { n: new Vec3(0, 1, 0), face: 1 }, // top
  { n: new Vec3(0, -1, 0), face: 0 }, // bottom
  { n: new Vec3(0, 0, -1), face: 2 }, // north
  { n: new Vec3(0, 0, 1), face: 3 }, // south
  { n: new Vec3(-1, 0, 0), face: 4 }, // west
  { n: new Vec3(1, 0, 0), face: 5 } // east
]

const PROTECTED_BLOCKS = /chest|barrel|shulker|furnace|smoker|crafting_table|bed$|door|sign|spawner|beacon|anvil|enchanting|hopper|dispenser|dropper|bedrock|portal|beehive|bee_nest/

const NATURAL_TUNNEL_BLOCKS = new Set([
  'stone', 'deepslate', 'cobblestone', 'cobbled_deepslate', 'andesite', 'diorite', 'granite',
  'tuff', 'calcite', 'dirt', 'coarse_dirt', 'grass_block', 'podzol', 'mycelium', 'rooted_dirt',
  'gravel', 'sand', 'red_sand', 'clay', 'netherrack', 'snow', 'snow_block', 'mud', 'dripstone_block'
])

function eyePosition () {
  return bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
}

function isFullSolid (block) {
  return Boolean(block && block.boundingBox === 'block' && Array.isArray(block.shapes) && block.shapes.length > 0 &&
    !block.name.includes('glass') && !block.name.includes('leaves'))
}

function isExposedBlock (pos) {
  for (const f of DIG_FACES) {
    const nb = bot.blockAt(pos.plus(f.n))
    if (!nb || !isFullSolid(nb)) return true
  }
  return false
}

function isTunnelableObstruction (block, extraNames = null) {
  if (!block || !block.diggable || SKIP_BLOCKS.has(block.name) || PROTECTED_BLOCKS.test(block.name)) return false
  if (extraNames && extraNames.has(block.name)) return true
  return NATURAL_TUNNEL_BLOCKS.has(block.name) || block.name.endsWith('_ore') || block.name.includes('leaves')
}

/**
 * Returns { visible, point, face, reason, obstruction } using real raycasts from the eyes
 * to points on every face that is turned towards the bot.
 */
function findVisibleFace (block) {
  if (!block || !bot.entity) return { visible: false, reason: 'gone' }
  const eye = eyePosition()
  const center = block.position.offset(0.5, 0.5, 0.5)

  // Non-colliding blocks (tall grass, flowers...): just need a clear ray to their center
  if (!Array.isArray(block.shapes) || block.shapes.length === 0) {
    const dist = eye.distanceTo(center)
    if (dist > PLAYER_REACH) return { visible: false, reason: 'reach' }
    const hit = bot.world.raycast(eye, center.minus(eye).normalize(), dist)
    if (hit && !hit.position.equals(block.position) && hit.intersect && eye.distanceTo(hit.intersect) < dist - 0.05) {
      return { visible: false, reason: 'blocked', obstruction: bot.blockAt(hit.position) }
    }
    return { visible: true, point: center, face: 1 }
  }

  let nearestObstruction = null
  let nearestObstructionDist = Infinity
  let anyInReach = false
  let best = null

  for (const f of DIG_FACES) {
    const faceCenter = center.plus(f.n.scaled(0.5))
    if (eye.minus(faceCenter).dot(f.n) <= 0.02) continue // face turned away from the eyes
    if (isFullSolid(bot.blockAt(block.position.plus(f.n)))) continue // face covered by a solid block

    const axes = f.n.x !== 0 ? ['y', 'z'] : (f.n.y !== 0 ? ['x', 'z'] : ['x', 'y'])
    const samples = [[0, 0], [0.32, 0.32], [-0.32, 0.32], [0.32, -0.32], [-0.32, -0.32]]
    for (const [a, b] of samples) {
      const p = faceCenter.clone()
      p[axes[0]] += a
      p[axes[1]] += b
      const dist = eye.distanceTo(p)
      if (dist > PLAYER_REACH) continue
      anyInReach = true
      const hit = bot.world.raycast(eye, p.minus(eye).normalize(), dist + 0.3)
      if (!hit) continue
      if (hit.position.equals(block.position)) {
        if (!best || dist < best.dist) {
          best = { point: hit.intersect || p, face: Number.isInteger(hit.face) ? hit.face : f.face, dist }
        }
        break
      }
      const hd = hit.intersect ? eye.distanceTo(hit.intersect) : dist
      if (hd < nearestObstructionDist) {
        nearestObstructionDist = hd
        nearestObstruction = bot.blockAt(hit.position)
      }
    }
  }

  // Fallback for partial-height / non-full-cube blocks (slabs, snow layers, stairs, fences, etc.)
  if (!best) {
    const s = block.shapes[0]
    const shapeCenter = block.position.offset((s[0] + s[3]) / 2, (s[1] + s[4]) / 2, (s[2] + s[5]) / 2)
    const dist = eye.distanceTo(shapeCenter)
    if (dist <= PLAYER_REACH) {
      anyInReach = true
      const hit = bot.world.raycast(eye, shapeCenter.minus(eye).normalize(), dist + 0.3)
      if (hit) {
        if (hit.position.equals(block.position)) {
          const hitDist = hit.intersect ? eye.distanceTo(hit.intersect) : dist
          if (hitDist <= PLAYER_REACH) {
            best = { point: hit.intersect || shapeCenter, face: Number.isInteger(hit.face) ? hit.face : 1, dist: hitDist }
          }
        } else {
          const hd = hit.intersect ? eye.distanceTo(hit.intersect) : dist
          if (hd < nearestObstructionDist) {
            nearestObstructionDist = hd
            nearestObstruction = bot.blockAt(hit.position)
          }
        }
      }
    }
  }

  if (best) return { visible: true, point: best.point, face: best.face }
  if (!anyInReach && !nearestObstruction) return { visible: false, reason: 'reach' }
  return { visible: false, reason: 'blocked', obstruction: nearestObstruction }
}

/**
 * Dig like a vanilla player: look at a visible face within reach and break it.
 * Never digs through walls. Returns { ok, reason, obstruction }.
 */
async function safeDig (block) {
  if (!block || !bot.entity || shouldStop) return { ok: false, reason: 'gone' }

  // Nether Piglin guard: never mine gold blocks if a Piglin is nearby
  if (isInNether() && PIGLIN_GOLD_BLOCKS.has(block.name)) {
    if (!isSafeFromPiglins(`minar ${block.name}`, 18)) {
      return { ok: false, reason: 'piglin_nearby' }
    }
  }

  // Strict harvest tier check: never destroy diamond/ancient_debris with a weak pickaxe
  const reqTier = getRequiredPickaxeTier(block)
  if (reqTier > 0) {
    const held = bot.heldItem
    if (!held || !held.name.endsWith('_pickaxe') || getToolTierScore(held) < reqTier) {
      return { ok: false, reason: 'insufficient_tool_tier' }
    }
  }

  const vis = findVisibleFace(block)
  if (!vis.visible) return { ok: false, reason: vis.reason, obstruction: vis.obstruction }

  await bot.lookAt(vis.point, false)
  if (shouldStop || !bot.entity) return { ok: false, reason: 'gone' }

  // Re-validate after turning the head: world/bot may have moved
  const fresh = bot.blockAt(block.position)
  if (!fresh || fresh.type !== block.type) return { ok: false, reason: 'changed' }
  const recheck = findVisibleFace(fresh)
  if (!recheck.visible) return { ok: false, reason: recheck.reason, obstruction: recheck.obstruction }

  pendingDigFace = recheck.face
  try {
    await bot.dig(fresh, 'ignore')
  } finally {
    pendingDigFace = null
  }
  return { ok: true }
}

async function clearBlockingFoliageInFront () {
  if (!bot.entity) return false
  const base = bot.entity.position.floored()
  const yaw = bot.entity.yaw
  const fx = Math.round(-Math.sin(yaw))
  const fz = Math.round(-Math.cos(yaw))
  const checkOffsets = [
    new Vec3(fx, 0, fz),
    new Vec3(fx, 1, fz),
    new Vec3(0, 0, 0),
    new Vec3(0, 1, 0)
  ]
  for (const off of checkOffsets) {
    const blk = bot.blockAt(base.plus(off))
    if (!blk || !blk.diggable) continue
    if (
      blk.name.includes('leaves') ||
      blk.name.includes('vine') ||
      blk.name === 'cobweb' ||
      blk.name === 'snow' ||
      blk.name === 'bamboo' ||
      blk.name === 'sugar_cane' ||
      blk.name.includes('bush') ||
      blk.name.includes('grass') ||
      blk.name.includes('fern')
    ) {
      try {
        const res = await safeDig(blk)
        if (res.ok) return true
      } catch (_) {}
    }
  }
  return false
}

async function performUnstuckManeuver () {
  if (!bot.entity || shouldStop) return
  await clearBlockingFoliageInFront()
  if (shouldStop) return
  // Quick jump + slight strafe to free from slab/corner/fence lip
  const dir = Math.random() < 0.5 ? 'left' : 'right'
  bot.setControlState('jump', true)
  bot.setControlState(dir, true)
  bot.setControlState('back', true)
  await sleepMs(260)
  bot.setControlState('jump', false)
  bot.setControlState(dir, false)
  bot.setControlState('back', false)
}

async function gotoWithWatchdog (goal, timeoutMs, expectedEpoch = taskEpoch) {
  if (shouldStop || taskEpoch !== expectedEpoch) {
    throw new Error('Tarea cancelada')
  }
  configureMovements()
  let timer = null
  let watchdog = null
  let lastPos = bot.entity ? bot.entity.position.clone() : null
  let stuckTicks = 0

  try {
    const movePromise = bot.pathfinder.goto(goal)
    const timeoutPromise = new Promise((_, reject) => {
      timer = setTimeout(() => {
        bot.pathfinder.setGoal(null)
        bot.pathfinder.stop()
        reject(new Error('Tiempo agotado al caminar'))
      }, timeoutMs)
    })

    watchdog = setInterval(() => {
      if (!bot.entity || shouldStop || taskEpoch !== expectedEpoch) {
        bot.pathfinder.setGoal(null)
        bot.pathfinder.stop()
        return
      }
      const cur = bot.entity.position
      if (lastPos && cur.distanceTo(lastPos) < 0.25) {
        stuckTicks++
        if (stuckTicks === 2) {
          bot.setControlState('jump', true)
          setTimeout(() => bot.setControlState('jump', false), 200)
        } else if (stuckTicks >= 4) {
          stuckTicks = 0
          performUnstuckManeuver()
            .then(() => {
              if (!shouldStop && taskEpoch === expectedEpoch && bot.entity) {
                bot.pathfinder.setGoal(goal)
              }
            })
            .catch(() => {})
        }
      } else {
        stuckTicks = 0
        lastPos = cur.clone()
      }
    }, 1000)

    await Promise.race([movePromise, timeoutPromise])
  } finally {
    if (timer) clearTimeout(timer)
    if (watchdog) clearInterval(watchdog)
  }
}

async function moveNear (pos, range = 3, timeoutMs = 15000) {
  const startEpoch = taskEpoch
  if (!bot.entity) return
  if (shouldStop) throw new Error('Tarea cancelada')
  if (bot.entity.position.distanceTo(pos) <= range + 0.3) return

  const maxRange = Math.max(range, Math.min(4, range + 1.5))
  const rangesToTry = [range]
  if (maxRange > range) rangesToTry.push(maxRange)

  let lastErr = null
  for (let i = 0; i < rangesToTry.length; i++) {
    if (shouldStop || taskEpoch !== startEpoch || !bot.entity) {
      throw new Error('Tarea cancelada')
    }
    const r = rangesToTry[i]
    try {
      const goal = new goals.GoalNear(pos.x, pos.y, pos.z, r)
      await gotoWithWatchdog(goal, i === 0 ? timeoutMs : Math.min(10000, timeoutMs), startEpoch)
      return
    } catch (err) {
      lastErr = err
      if (shouldStop || taskEpoch !== startEpoch || !bot.entity) {
        throw new Error('Tarea cancelada')
      }
      if (bot.entity.position.distanceTo(pos) <= maxRange + 0.4) return
      await performUnstuckManeuver()
    }
  }

  // Last fallback: try XZ column if vertical delta is within reach
  if (!shouldStop && taskEpoch === startEpoch && bot.entity && Math.abs(bot.entity.position.y - pos.y) <= 4) {
    try {
      await gotoWithWatchdog(new goals.GoalNearXZ(pos.x, pos.z, Math.ceil(maxRange)), 8000, startEpoch)
      if (bot.entity.position.distanceTo(pos) <= 4.5) return
    } catch (_) {}
  }

  throw lastErr || new Error('No pude acercarme al objetivo')
}

function getAdjacentFluidHazard (pos, checkWater = false) {
  const dirs = [
    new Vec3(0, 1, 0),
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
    new Vec3(0, -1, 0)
  ]
  for (const d of dirs) {
    const adj = bot.blockAt(pos.plus(d))
    if (!adj) continue
    if (adj.name === 'lava' || adj.name === 'flowing_lava') {
      return { type: 'lava', block: adj, dir: d }
    }
    if (checkWater && d.y >= 0 && (adj.name === 'water' || adj.name === 'flowing_water')) {
      return { type: 'water', block: adj, dir: d }
    }
  }
  return null
}

async function tryPlugFluidSource (fluidBlock) {
  if (!fluidBlock || !bot.entity) return false
  const plugItem = bot.inventory.items().find(i => PLUG_BLOCK_NAMES.includes(i.name))
  if (!plugItem) return false
  const ref = findAdjacentSolidRef(fluidBlock.position)
  if (!ref || bot.entity.position.distanceTo(fluidBlock.position) > 4.3) return false
  try {
    await bot.equip(plugItem, 'hand')
    await bot.lookAt(ref.refBlock.position.offset(0.5, 0.5, 0.5), false)
    await bot.placeBlock(ref.refBlock, ref.face)
    say(`[SEGURIDAD] Selle ${fluidBlock.name} en (${fluidBlock.position.x},${fluidBlock.position.y},${fluidBlock.position.z}) con ${plugItem.name}!`)
    return true
  } catch (_) {
    return false
  }
}

async function handleEnvironmentalEmergency () {
  if (!bot.entity) return
  if (bot.entity.isInLava || (bot.entity.onFire && bot.health < 16)) {
    // Drink Fire Resistance immediately if available (crucial in the Nether)
    await tryDrinkFireResistance()

    // Try jumping/swimming out immediately
    bot.setControlState('jump', true)
    if (!isInNether()) {
      const nearWater = bot.findBlock({
        point: bot.entity.position,
        maxDistance: 10,
        matching: b => b.name === 'water'
      })
      if (nearWater) {
        await moveNear(nearWater.position, 1, 5000).catch(() => {})
      }
    } else if (bot.entity.isInLava) {
      // In the Nether there is no water: try stepping onto nearest solid dry block
      const safeFloor = bot.findBlock({
        point: bot.entity.position,
        maxDistance: 6,
        matching: b => {
          if (!b || !isFullSolid(b)) return false
          const above = bot.blockAt(b.position.offset(0, 1, 0))
          const above2 = bot.blockAt(b.position.offset(0, 2, 0))
          return above && SKIP_BLOCKS.has(above.name) && above2 && SKIP_BLOCKS.has(above2.name)
        }
      })
      if (safeFloor) {
        await moveNear(safeFloor.position.offset(0, 1, 0), 1, 4000).catch(() => {})
      }
    }
    bot.setControlState('jump', false)
    await tryEatIfHungry(true)
  }
}

async function collectNearbyDrops (maxRadius = 4.5) {
  if (!bot.entity || shouldStop || bot.inventory.emptySlotCount() <= 1) return
  const drops = Object.values(bot.entities).filter(e => {
    if (!e || !e.position) return false
    const isItem = e.name === 'item' || e.displayName === 'Item' || e.objectType === 'Item'
    return isItem && bot.entity.position.distanceTo(e.position) <= maxRadius && Math.abs(e.position.y - bot.entity.position.y) <= 2.5
  })
  if (drops.length === 0) return
  drops.sort((a, b) => bot.entity.position.distanceSquared(a.position) - bot.entity.position.distanceSquared(b.position))
  const target = drops[0]
  if (target && target.position) {
    await moveNear(target.position, 1, 3500).catch(() => {})
  }
}

async function depositToChests (extraKeepNames = []) {
  const startEpoch = taskEpoch
  if (shouldStop) return false
  await equipBestArmor()
  if (shouldStop || taskEpoch !== startEpoch) return false
  if (!config.chests || config.chests.length === 0) {
    say('No hay cofres registrados. Usa !cofre cerca de un cofre.')
    return false
  }

  const itemsToStore = bot.inventory.items().filter(item => !isKeepItem(item, extraKeepNames))
  if (itemsToStore.length === 0) {
    return true
  }

  say(`Yendo a guardar ${itemsToStore.length} stack(s) en cofres...`)

  for (const c of getSortedChests(true)) {
    if (shouldStop || taskEpoch !== startEpoch) return false
    const chestKey = `${c.x},${c.y},${c.z}`
    const chestPos = new Vec3(c.x, c.y, c.z)

    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      if (shouldStop || taskEpoch !== startEpoch) return false
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) {
        console.log(`[COFRE] No hay cofre/barril en (${c.x},${c.y},${c.z})`)
        continue
      }
      if (!isSafeFromPiglins('abrir cofre', 18)) continue

      const chest = await bot.openContainer(chestBlock)
      const currentItems = bot.inventory.items().filter(item => !isKeepItem(item, extraKeepNames))
      let hitFull = false

      for (const item of currentItems) {
        if (shouldStop) break
        try {
          await chest.deposit(item.type, null, item.count)
        } catch (err) {
          console.log(`[COFRE] No cupo ${item.name} en (${c.x},${c.y},${c.z}): ${err.message}`)
          if (/full|space|destination/i.test(err.message)) {
            hitFull = true
            break
          }
        }
      }
      chest.close()
      if (hitFull) {
        fullChestCooldown.set(chestKey, Date.now() + 180000)
      } else {
        fullChestCooldown.delete(chestKey)
      }

      const remaining = bot.inventory.items().filter(item => !isKeepItem(item, extraKeepNames))
      if (remaining.length === 0) {
        say('Inventario vaciado.')
        return true
      }
      if (bot.inventory.emptySlotCount() > (config.minFreeSlots ?? 3)) {
        say(`Espacio liberado (${bot.inventory.emptySlotCount()} libres). Continúo.`)
        return true
      }
    } catch (err) {
      console.log(`[COFRE] Error en (${c.x},${c.y},${c.z}): ${err.message}`)
    }
  }

  const left = bot.inventory.items().filter(item => !isKeepItem(item, extraKeepNames))
  if (left.length > 0) {
    say('Todos los cofres estan llenos o inaccesibles.')
    return false
  }
  return true
}

function collectLayerBlocks (y, polygon, bounds) {
  const blocks = []
  for (let x = bounds.minX; x <= bounds.maxX; x++) {
    for (let z = bounds.minZ; z <= bounds.maxZ; z++) {
      if (!pointInPolygon(x + 0.5, z + 0.5, polygon)) continue
      const block = bot.blockAt(new Vec3(x, y, z))
      if (!block) continue
      if (SKIP_BLOCKS.has(block.name)) continue
      if (!block.diggable) continue
      blocks.push(new Vec3(x, y, z))
    }
  }
  return blocks
}

function isDirectlyUnderAnyBot (p, botPos) {
  if (Math.floor(botPos.x) === p.x && Math.floor(botPos.z) === p.z && p.y === Math.floor(botPos.y) - 1) {
    return true
  }
  for (const peer of peerPositions) {
    if (Math.floor(peer.x) === p.x && Math.floor(peer.z) === p.z && p.y === Math.floor(peer.y) - 1) {
      return true
    }
  }
  return false
}

function scoreFlattenCandidate (p, botPos, centerX, centerZ, preferredAngle) {
  const distSq = botPos.distanceSquared(p)
  let score = distSq

  // 1. Stance reach batching: mine all reachable visible blocks around current stance before moving
  if (distSq <= 17.6) {
    score -= 120
    const blk = bot.blockAt(p)
    if (blk && findVisibleFace(blk).visible) score -= 40
  }
  if (!isExposedBlock(p)) {
    score += 90
  }

  // 2. Avoid digging block directly underneath own or teammate's feet until surrounding blocks are cleared
  if (isDirectlyUnderAnyBot(p, botPos)) {
    score += 260
  }

  // 3. Peer repulsion: spread bots apart so they don't push or block LOS
  for (const peer of peerPositions) {
    const pdSq = (p.x - peer.x) ** 2 + (p.y - peer.y) ** 2 + (p.z - peer.z) ** 2
    if (pdSq < 36) {
      score += (36 - pdSq) * 4.5
    }
  }

  // 4. Sector affinity when choosing distant clusters
  if (totalBots > 1 && distSq > 25) {
    const ang = Math.atan2(p.z - centerZ, p.x - centerX)
    let diff = Math.abs(ang - preferredAngle)
    if (diff > Math.PI) diff = Math.PI * 2 - diff
    score += diff * 7
  }

  return score
}

async function flattenArea (targetY, maxY) {
  if (!config.polygon || config.polygon.length < 3) {
    say('Necesito al menos 3 puntos para la zona. Usa !punto.')
    return
  }

  if (isSelfIntersecting(config.polygon)) {
    say('Ojo: tus puntos se cruzan (forma de X). Uso !ordenar para arreglarlo automaticamente...')
    config.polygon = sortPolygonAroundCenter(config.polygon)
    saveCfg()
  }

  const task = beginTask('APLANAR')
  await equipBestArmor()
  const bounds = getPolygonBounds(config.polygon)
  const centerX = config.polygon.reduce((s, p) => s + p.x, 0) / config.polygon.length
  const centerZ = config.polygon.reduce((s, p) => s + p.z, 0) / config.polygon.length
  const preferredAngle = ((botIndex - 1) / Math.max(1, totalBots)) * Math.PI * 2 - Math.PI
  let dugCount = 0

  say(`Aplanando de Y=${maxY} hasta Y=${targetY + 1} (${config.polygon.length} vertices, sector #${botIndex})...`)

  try {
    for (let y = maxY; y > targetY && !task.isAborted(); y--) {
      // Up to 3 passes per layer so blocks temporarily occluded on earlier passes get cleaned up
      for (let pass = 1; pass <= 3 && !task.isAborted(); pass++) {
        const pending = collectLayerBlocks(y, config.polygon, bounds)
        if (pending.length === 0) break

        if (pass === 1) {
          say(`Capa Y=${y}: ${pending.length} bloque(s) por picar.`)
        }
        const skipped = new Set()
        let dugInPass = 0

        while (!task.isAborted()) {
          await handleEnvironmentalEmergency()
          await checkAndHandleThreats(4.8)
          if (task.isAborted()) break

          const botPos = bot.entity.position
          let bestIdx = -1
          let bestScore = Infinity

          for (let i = 0; i < pending.length; i++) {
            const p = pending[i]
            const key = `${p.x},${p.y},${p.z}`
            if (skipped.has(key) || isClaimedAnywhere(key)) continue
            const s = scoreFlattenCandidate(p, botPos, centerX, centerZ, preferredAngle)
            if (s < bestScore) {
              bestScore = s
              bestIdx = i
            }
          }

          if (bestIdx === -1) break

          const pos = pending[bestIdx]
          pending.splice(bestIdx, 1)
          const claimKey = `${pos.x},${pos.y},${pos.z}`
          const gotClaim = await claimBlock(claimKey)
          if (!gotClaim) {
            continue
          }
          if (task.isAborted()) {
            releaseBlock(claimKey)
            break
          }

          const block = bot.blockAt(pos)
          if (!block || SKIP_BLOCKS.has(block.name) || !block.diggable) {
            releaseBlock(claimKey)
            continue
          }

          await tryEatIfHungry()
          if (task.isAborted()) {
            releaseBlock(claimKey)
            break
          }

          if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
            const ok = await depositToChests()
            if (task.isAborted()) {
              releaseBlock(claimKey)
              break
            }
            if (!ok && config.chests.length > 0) {
              say('Pausando porque no pude guardar los bloques.')
              shouldStop = true
              releaseBlock(claimKey)
              break
            }
          }

          try {
            let targetBlock = bot.blockAt(pos)
            if (!targetBlock || SKIP_BLOCKS.has(targetBlock.name)) continue

            let vis = findVisibleFace(targetBlock)
            const wasInReach = vis.visible
            if (!vis.visible) {
              if (bot.entity.position.distanceTo(pos) > 3.8) {
                await moveNear(pos, 2.4, 30000)
              } else {
                await moveNear(pos, 1.4, 14000).catch(() => {})
              }
              if (task.isAborted()) break
              targetBlock = bot.blockAt(pos)
              if (!targetBlock || SKIP_BLOCKS.has(targetBlock.name)) continue
              vis = findVisibleFace(targetBlock)
            }

            if (!vis.visible) {
              await moveNear(pos, 1.4, 14000).catch(() => {})
              if (task.isAborted()) break
              targetBlock = bot.blockAt(pos)
              if (!targetBlock || SKIP_BLOCKS.has(targetBlock.name)) continue
              vis = findVisibleFace(targetBlock)
            }

            let blockToDig = targetBlock
            if (!vis.visible) {
              const obs = vis.reason === 'blocked' ? vis.obstruction : null
              if (
                obs &&
                obs.position &&
                !obs.position.equals(targetBlock.position) &&
                obs.position.y > targetY &&
                pointInPolygon(obs.position.x + 0.5, obs.position.z + 0.5, config.polygon) &&
                !SKIP_BLOCKS.has(obs.name) &&
                obs.diggable &&
                findVisibleFace(obs).visible
              ) {
                blockToDig = obs
                pending.push(pos)
              } else {
                skipped.add(`${pos.x},${pos.y},${pos.z}`)
                continue
              }
            }

            // Safety check: don't unleash lava onto the flattening area
            const fluidHazard = getAdjacentFluidHazard(blockToDig.position, false)
            if (fluidHazard && fluidHazard.type === 'lava') {
              const plugged = await tryPlugFluidSource(fluidHazard.block)
              if (!plugged) {
                say(`[SEGURIDAD] Evite romper (${blockToDig.position.x},${blockToDig.position.y},${blockToDig.position.z}) porque contiene lava.`)
                skipped.add(`${pos.x},${pos.y},${pos.z}`)
                continue
              }
            }

            try {
              await equipBestToolForBlock(blockToDig)
            } catch (err) {
              console.log(`[TOOL] No pude equipar herramienta para ${blockToDig.name}: ${err.message}`)
            }
            if (task.isAborted()) break

            const digRes = await safeDig(blockToDig)
            if (task.isAborted()) break
            if (!digRes.ok) {
              if (blockToDig === targetBlock) {
                skipped.add(`${pos.x},${pos.y},${pos.z}`)
              }
              continue
            }
            dugCount++
            dugInPass++
            if (dugCount % 12 === 0) {
              await collectNearbyDrops(4)
            } else {
              await sleepMs(wasInReach ? 50 : 120)
            }
          } catch (err) {
            if (task.isAborted()) break
            emitLog(`[${tag}] [DIG] Saltando (${pos.x},${pos.y},${pos.z}): ${err.message}`)
            skipped.add(`${pos.x},${pos.y},${pos.z}`)
          } finally {
            releaseBlock(claimKey)
          }
        }
        if (dugInPass === 0) break
      }
    }

    if (task.isAborted()) {
      say(`Aplanado terminado por pausa. Bloques picados: ${dugCount}.`)
    } else {
      await collectNearbyDrops(5)
      await depositToChests()
      say(`Listo! Zona aplanada hasta Y=${targetY}. Bloques picados: ${dugCount}.`)
    }
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// Generic chest withdrawal for candidate item lists (fuel, inputs, rails...)
// ---------------------------------------------------------------------------
async function withdrawAnyFromChests (candidates, desiredCount = 64) {
  for (const name of candidates) {
    const have = countInventoryItem(name)
    if (have > 0) return { name, count: have }
  }

  for (const c of getSortedChests(false)) {
    if (shouldStop) break
    const chestPos = new Vec3(c.x, c.y, c.z)
    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) continue
      if (!isSafeFromPiglins('abrir cofre', 18)) continue

      const chest = await bot.openContainer(chestBlock)
      const items = chest.containerItems()

      for (const name of candidates) {
        const stacks = items.filter(i => i.name === name)
        if (stacks.length === 0) continue
        let took = 0
        for (const stack of stacks) {
          if (took >= desiredCount) break
          const amount = Math.min(desiredCount - took, stack.count)
          try {
            await chest.withdraw(stack.type, null, amount)
            took += amount
          } catch (err) {
            console.log(`[COFRE] Error sacando ${name}: ${err.message}`)
            break
          }
        }
        if (took > 0) {
          chest.close()
          return { name, count: countInventoryItem(name) }
        }
      }
      chest.close()
    } catch (err) {
      console.log(`[COFRE] Error revisando (${c.x},${c.y},${c.z}): ${err.message}`)
    }
  }
  return null
}

function resolveCraftingTable () {
  if (config.craftingTable) {
    const tablePos = new Vec3(config.craftingTable.x, config.craftingTable.y, config.craftingTable.z)
    const block = bot.blockAt(tablePos)
    if (block && block.name === 'crafting_table') return block
  }
  return bot.findBlock({
    point: bot.entity.position,
    maxDistance: 24,
    matching: b => b.name === 'crafting_table'
  })
}

// ---------------------------------------------------------------------------
// 1. Generic material gathering: recolectar <material> [cantidad] [radio]
// ---------------------------------------------------------------------------
const MATERIAL_ALIASES = {
  arena: ['sand', 'red_sand'],
  sand: ['sand', 'red_sand'],
  madera: [
    'oak_log', 'birch_log', 'spruce_log', 'jungle_log',
    'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
    'pale_oak_log', 'crimson_stem', 'warped_stem'
  ],
  tronco: [
    'oak_log', 'birch_log', 'spruce_log', 'jungle_log',
    'acacia_log', 'dark_oak_log', 'mangrove_log', 'cherry_log',
    'pale_oak_log', 'crimson_stem', 'warped_stem'
  ],
  roble: ['oak_log'],
  abedul: ['birch_log'],
  abeto: ['spruce_log'],
  pino: ['spruce_log'],
  jungla: ['jungle_log'],
  acacia: ['acacia_log'],
  cerezo: ['cherry_log'],
  piedra: ['stone'],
  adoquin: ['cobblestone'],
  cobble: ['cobblestone'],
  tierra: ['dirt', 'grass_block'],
  grava: ['gravel'],
  arcilla: ['clay'],
  carbon: ['coal_ore', 'deepslate_coal_ore'],
  hierro: ['iron_ore', 'deepslate_iron_ore'],
  oro: ['gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  oro_nether: ['nether_gold_ore'],
  cobre: ['copper_ore', 'deepslate_copper_ore'],
  diamante: ['diamond_ore', 'deepslate_diamond_ore'],
  netherita: ['ancient_debris'],
  netherite: ['ancient_debris'],
  escombros: ['ancient_debris'],
  ancient_debris: ['ancient_debris'],
  arenisca: ['sandstone', 'red_sandstone'],
  nieve: ['snow_block', 'snow'],
  terracota: ['terracotta'],
  lodo: ['mud'],
  vidrio: ['glass'],
  cristal: ['glass'],
  cana: ['sugar_cane'],
  'caña': ['sugar_cane'],
  railes: ['rail']
}

const GRAVITY_BLOCKS = new Set(['sand', 'red_sand', 'gravel'])

function resolveMaterialNames (query) {
  const q = query.toLowerCase().trim()
  if (MATERIAL_ALIASES[q]) return MATERIAL_ALIASES[q]
  if (mcData && mcData.blocksByName[q]) return [q]
  if (mcData) {
    const matches = Object.keys(mcData.blocksByName).filter(n => n.includes(q))
    if (matches.length > 0 && matches.length <= 15) return matches
  }
  return [q]
}

const SAPLING_SOILS = new Set(['dirt', 'grass_block', 'podzol', 'coarse_dirt', 'rooted_dirt', 'mud', 'moss_block'])

async function tryReplantSapling (logName, dugPos) {
  if (!autoReplantEnabled || !logName.endsWith('_log') || !bot.entity) return
  const groundPos = dugPos.offset(0, -1, 0)
  const ground = bot.blockAt(groundPos)
  if (!ground || !SAPLING_SOILS.has(ground.name)) return
  const cur = bot.blockAt(dugPos)
  if (cur && !SKIP_BLOCKS.has(cur.name)) return

  const woodPrefix = logName.replace(/_log$/, '')
  const preferredSapling = `${woodPrefix}_sapling`
  const saplingItem =
    bot.inventory.items().find(i => i.name === preferredSapling) ||
    bot.inventory.items().find(i => i.name.endsWith('_sapling'))
  if (!saplingItem) return

  if (bot.entity.position.distanceTo(dugPos) > 4) return
  try {
    await bot.equip(saplingItem, 'hand')
    await bot.lookAt(groundPos.offset(0.5, 1, 0.5), false)
    await bot.placeBlock(ground, new Vec3(0, 1, 0))
  } catch (_) {}
}

async function gatherMaterial (materialArg, targetCount = Infinity, maxRadius = 64) {
  const targetNames = resolveMaterialNames(materialArg)
  const targetSet = new Set(targetNames)
  const isGravity = targetNames.some(n => GRAVITY_BLOCKS.has(n))
  const isTree = targetNames.some(n => n.endsWith('_log') || n.endsWith('_stem'))

  const task = beginTask(`RECOLECTAR:${materialArg}`)
  await equipBestArmor()
  let dugCount = 0
  let lastDugPos = null
  const skipped = new Set()

  say(`Recolectando ${materialArg} (${targetNames.slice(0, 4).join(', ')}${targetNames.length > 4 ? '...' : ''}) | Meta: ${Number.isFinite(targetCount) ? targetCount : 'infinito'} | Radio: ${maxRadius}`)

  try {
    while (!task.isAborted() && dugCount < targetCount) {
      await handleEnvironmentalEmergency()
      await checkAndHandleThreats(5)
      if (task.isAborted()) break
      await tryEatIfHungry()
      if (task.isAborted()) break

      if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
        const ok = await depositToChests(isTree ? ['oak_sapling', 'spruce_sapling', 'birch_sapling', 'jungle_sapling', 'acacia_sapling', 'dark_oak_sapling', 'cherry_sapling'] : [])
        if (task.isAborted()) break
        if (!ok && config.chests.length > 0) {
          say('Cofres llenos. Pausando recoleccion.')
          break
        }
      }

      const found = bot.findBlocks({
        matching: b => targetSet.has(b.name),
        maxDistance: maxRadius,
        count: 96
      })

      const botPos = bot.entity.position
      const candidates = found.filter(p => {
        const key = `${p.x},${p.y},${p.z}`
        return !skipped.has(key) && !isClaimedAnywhere(key)
      })

      if (candidates.length === 0) {
        if (!task.isAborted()) await collectNearbyDrops(5)
        say(`No encontre mas ${materialArg} en un radio de ${maxRadius} bloques.`)
        break
      }

      // Score candidates: exposed/visible blocks first + tree/vein coherence + gravity safety + peer repulsion
      const scoreGather = p => {
        let s = botPos.distanceSquared(p)
        if (!isExposedBlock(p)) s += 400
        else if (s <= 22) {
          const blk = bot.blockAt(p)
          if (blk && findVisibleFace(blk).visible) s -= 60
        }
        if (lastDugPos) {
          const sameCol = p.x === lastDugPos.x && p.z === lastDugPos.z && Math.abs(p.y - lastDugPos.y) <= 5
          const nearVein = lastDugPos.distanceSquared(p) <= 6
          if (isTree && sameCol) s -= 150
          else if (nearVein) s -= 70
        }
        if (isGravity) {
          s -= (p.y - botPos.y) * 3
        }
        for (const peer of peerPositions) {
          const pdSq = (p.x - peer.x) ** 2 + (p.y - peer.y) ** 2 + (p.z - peer.z) ** 2
          if (pdSq < 36) s += (36 - pdSq) * 4
        }
        return s
      }

      candidates.sort((a, b) => scoreGather(a) - scoreGather(b))

      const pos = candidates[0]
      const claimKey = `${pos.x},${pos.y},${pos.z}`
      const gotClaim = await claimBlock(claimKey)
      if (!gotClaim) continue
      if (task.isAborted()) {
        releaseBlock(claimKey)
        break
      }

      try {
        const block = bot.blockAt(pos)
        if (!block || !targetSet.has(block.name) || !block.diggable) {
          continue
        }

        let vis = findVisibleFace(block)
        if (!vis.visible) {
          if (bot.entity.position.distanceTo(pos) > 3.8) {
            await moveNear(pos, 2.2, 25000)
          } else {
            await moveNear(pos, 1.3, 12000).catch(() => {})
          }
          if (task.isAborted()) break
        }

        let freshBlock = bot.blockAt(pos)
        if (!freshBlock || !targetSet.has(freshBlock.name)) continue

        vis = findVisibleFace(freshBlock)
        if (!vis.visible) {
          // If leaves or another target block obstructs line of sight, clear that visible obstruction first
          const obs = vis.reason === 'blocked' ? vis.obstruction : null
          if (obs && obs.position && !obs.position.equals(freshBlock.position) &&
              (obs.name.includes('leaves') || targetSet.has(obs.name)) &&
              findVisibleFace(obs).visible) {
            await equipBestToolForBlock(obs).catch(() => {})
            if (task.isAborted()) break
            const obsRes = await safeDig(obs)
            if (task.isAborted()) break
            if (obsRes.ok) {
              await sleepMs(90)
              continue
            }
          }
          await moveNear(pos, 1.3, 12000).catch(() => {})
          if (task.isAborted()) break
          freshBlock = bot.blockAt(pos)
          if (!freshBlock || !targetSet.has(freshBlock.name)) continue
          vis = findVisibleFace(freshBlock)
          if (!vis.visible) {
            // Never dig through walls or unreachable blocks
            skipped.add(claimKey)
            continue
          }
        }

        const targetBlock = freshBlock
        const minedBlockName = targetBlock.name

        const fluidHazard = getAdjacentFluidHazard(pos, false)
        if (fluidHazard && fluidHazard.type === 'lava') {
          const plugged = await tryPlugFluidSource(fluidHazard.block)
          if (!plugged) {
            skipped.add(claimKey)
            continue
          }
        }

        const toolRes = await equipBestToolForBlock(targetBlock).catch(() => ({ ok: false }))
        if (task.isAborted()) break
        if (toolRes && toolRes.ok === false && toolRes.reason === 'insufficient_tool_tier') {
          say(`Deteniendo recoleccion: no tengo un pico de nivel suficiente para ${targetBlock.name}.`)
          break
        }
        const digRes = await safeDig(targetBlock)
        if (task.isAborted()) break
        if (!digRes.ok) {
          skipped.add(claimKey)
          continue
        }
        dugCount++
        lastDugPos = pos.clone()

        if (isTree) {
          await tryReplantSapling(minedBlockName, pos)
        }
        const isValuableOre = getRequiredPickaxeTier(targetBlock) >= 4 || minedBlockName === 'nether_gold_ore'
        if (isValuableOre || dugCount % 8 === 0) {
          await collectNearbyDrops(4.5)
        } else {
          await sleepMs(110)
        }
      } catch (err) {
        if (task.isAborted()) break
        emitLog(`[${tag}] [RECOLECTAR] Saltando (${pos.x},${pos.y},${pos.z}): ${err.message}`)
        skipped.add(claimKey)
      } finally {
        releaseBlock(claimKey)
      }
    }

    if (task.isAborted()) {
      say(`Recoleccion de ${materialArg} terminada por pausa (${dugCount} bloque(s)).`)
    } else {
      await collectNearbyDrops(5)
      await depositToChests()
      say(`Recoleccion de ${materialArg} terminada (${dugCount} bloque(s)).`)
    }
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// 2. Furnace smelting: horno / cocinar <material> [cantidad]
// ---------------------------------------------------------------------------
const SMELT_ALIASES = {
  arena: ['sand', 'red_sand'],
  sand: ['sand', 'red_sand'],
  vidrio: ['sand', 'red_sand'],
  cristal: ['sand', 'red_sand'],
  hierro: ['raw_iron', 'iron_ore', 'deepslate_iron_ore'],
  oro: ['raw_gold', 'gold_ore', 'deepslate_gold_ore', 'nether_gold_ore'],
  cobre: ['raw_copper', 'copper_ore', 'deepslate_copper_ore'],
  netherita: ['ancient_debris'],
  netherite: ['ancient_debris'],
  escombros: ['ancient_debris'],
  ancient_debris: ['ancient_debris'],
  piedra: ['cobblestone'],
  adoquin: ['cobblestone'],
  arcilla: ['clay_ball'],
  madera: ['oak_log', 'birch_log', 'spruce_log', 'jungle_log', 'acacia_log', 'dark_oak_log'],
  carbon: ['oak_log', 'birch_log', 'spruce_log'],
  papa: ['potato'],
  patata: ['potato'],
  carne: ['beef'],
  vaca: ['beef'],
  cerdo: ['porkchop'],
  pollo: ['chicken']
}

const FUEL_PRIORITY = [
  'coal', 'charcoal', 'coal_block', 'lava_bucket', 'blaze_rod',
  'oak_planks', 'birch_planks', 'spruce_planks', 'jungle_planks', 'acacia_planks', 'dark_oak_planks',
  'oak_log', 'birch_log', 'spruce_log', 'stick'
]

function getFurnacePositions () {
  if (config.furnaces && config.furnaces.length > 0) {
    return config.furnaces.map(f => new Vec3(f.x, f.y, f.z))
  }
  return bot.findBlocks({
    matching: b => b.name === 'furnace' || b.name === 'blast_furnace' || b.name === 'smoker',
    maxDistance: 32,
    count: 16
  })
}

async function smeltMaterial (materialArg, targetCount = Infinity) {
  const inputCandidates = SMELT_ALIASES[materialArg.toLowerCase()] || [materialArg.toLowerCase()]
  const furnaces = getFurnacePositions()
  if (furnaces.length === 0) {
    say('No encontre hornos cerca ni registrados. Usa: horno <x> <y> <z>')
    return
  }

  const task = beginTask(`COCINAR:${materialArg}`)
  let smeltedTotal = 0

  say(`Cocinando ${materialArg} (${inputCandidates.join('/')}) en ${furnaces.length} horno(s)...`)

  try {
    let chosenPos = null
    let claimKey = null
    for (const fPos of furnaces) {
      const key = `furnace:${fPos.x},${fPos.y},${fPos.z}`
      if (await claimBlock(key)) {
        chosenPos = fPos
        claimKey = key
        break
      }
    }

    if (!chosenPos) {
      say('Todos los hornos estan ocupados por otros bots.')
      return
    }

    try {
      while (!task.isAborted() && smeltedTotal < targetCount) {
        await tryEatIfHungry()
        if (task.isAborted()) break

        let inputItem = bot.inventory.items().find(i => inputCandidates.includes(i.name))
        if (!inputItem) {
          const got = await withdrawAnyFromChests(inputCandidates, 64)
          if (got) inputItem = bot.inventory.items().find(i => i.name === got.name)
        }
        if (task.isAborted()) break

        let fuelItem = bot.inventory.items().find(i => FUEL_PRIORITY.includes(i.name))
        if (!fuelItem) {
          const gotFuel = await withdrawAnyFromChests(FUEL_PRIORITY, 16)
          if (gotFuel) fuelItem = bot.inventory.items().find(i => i.name === gotFuel.name)
        }
        if (task.isAborted()) break

        if (bot.entity.position.distanceTo(chosenPos) > 3.5) {
          await moveNear(chosenPos, 2.5, 30000)
        }
        if (task.isAborted()) break

        const furnaceBlock = bot.blockAt(chosenPos)
        if (!furnaceBlock || !['furnace', 'blast_furnace', 'smoker'].includes(furnaceBlock.name)) {
          say(`No hay horno en (${chosenPos.x},${chosenPos.y},${chosenPos.z}).`)
          break
        }

        const furnace = await bot.openFurnace(furnaceBlock)
        try {
          if (furnace.outputItem()) {
            const outCount = furnace.outputItem().count
            await furnace.takeOutput()
            smeltedTotal += outCount
          }

          if (inputItem && (!furnace.inputItem() || furnace.inputItem().name === inputItem.name)) {
            const room = 64 - (furnace.inputItem() ? furnace.inputItem().count : 0)
            const toPut = Math.min(room, inputItem.count, targetCount - smeltedTotal)
            if (toPut > 0) {
              await furnace.putInput(inputItem.type, null, toPut)
            }
          }

          if (fuelItem && !furnace.fuelItem() && furnace.fuel === 0) {
            const toFuel = Math.min(16, fuelItem.count)
            if (toFuel > 0) {
              await furnace.putFuel(fuelItem.type, null, toFuel)
            }
          }

          const hasActiveInput = Boolean(furnace.inputItem())
          const hasActiveFuel = Boolean(furnace.fuelItem()) || furnace.fuel > 0

          if (!hasActiveInput && !inputItem) {
            say(`No queda ${materialArg} para cocinar. Total cocinado: ${smeltedTotal}.`)
            furnace.close()
            break
          }
          if (hasActiveInput && !hasActiveFuel && !fuelItem) {
            say('Me quede sin combustible (carbon/madera) para el horno.')
            furnace.close()
            break
          }

          const waitStart = Date.now()
          while (!task.isAborted() && Date.now() - waitStart < 12000) {
            if (furnace.outputItem() && furnace.outputItem().count >= 4) {
              const c = furnace.outputItem().count
              await furnace.takeOutput()
              smeltedTotal += c
            }
            if (!furnace.inputItem()) break
            await sleepMs(1000)
          }
          if (!task.isAborted() && furnace.outputItem()) {
            const c = furnace.outputItem().count
            await furnace.takeOutput()
            smeltedTotal += c
          }
        } finally {
          try { furnace.close() } catch (_) {}
        }

        if (!task.isAborted() && bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
          await depositToChests([...inputCandidates, ...FUEL_PRIORITY])
        }
      }

      if (task.isAborted()) {
        say(`Cocinado terminado por pausa. Total obtenido: ${smeltedTotal}.`)
      } else {
        await depositToChests()
        say(`Horneado terminado. Total obtenido: ${smeltedTotal}.`)
      }
    } finally {
      if (claimKey) releaseBlock(claimKey)
    }
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// 3. Honey harvesting & honey block crafting: panal / miel
// ---------------------------------------------------------------------------
async function craftGlassBottlesIfNeeded () {
  if (countInventoryItem('glass_bottle') > 0) return true

  const gotBottle = await withdrawFromChests({ glass_bottle: 16 })
  if (gotBottle && countInventoryItem('glass_bottle') > 0) return true

  // Try crafting glass_bottle from glass (3 glass -> 4 glass_bottle)
  if (countInventoryItem('glass') < 3) {
    await withdrawFromChests({ glass: 12 })
  }
  if (countInventoryItem('glass') < 3 || !mcData) return false

  const tableBlock = resolveCraftingTable()
  if (tableBlock && bot.entity.position.distanceTo(tableBlock.position) > 3.5) {
    await moveNear(tableBlock.position, 2.5, 25000)
  }
  const bottleInfo = mcData.itemsByName.glass_bottle
  if (!bottleInfo) return false
  const recipes = bot.recipesFor(bottleInfo.id, null, 1, tableBlock || null)
  if (!recipes || recipes.length === 0) return false

  await bot.craft(recipes[0], 1, tableBlock || null)
  say('Craftee 4 botellas de cristal para la miel!')
  return countInventoryItem('glass_bottle') > 0
}

async function craftHoneyBlocks () {
  if (!mcData) return 0
  const honeyCount = countInventoryItem('honey_bottle')
  if (honeyCount < 4) return 0

  const honeyBlockInfo = mcData.itemsByName.honey_block
  if (!honeyBlockInfo) return 0

  const canMake = Math.floor(honeyCount / 4)
  let tableBlock = resolveCraftingTable()
  let recipes = bot.recipesFor(honeyBlockInfo.id, null, 1, null)
  if ((!recipes || recipes.length === 0) && tableBlock) {
    if (bot.entity.position.distanceTo(tableBlock.position) > 3.5) {
      await moveNear(tableBlock.position, 2.5, 25000)
    }
    recipes = bot.recipesFor(honeyBlockInfo.id, null, 1, tableBlock)
  } else {
    tableBlock = null
  }

  if (!recipes || recipes.length === 0) return 0
  await bot.craft(recipes[0], canMake, tableBlock)
  say(`Craftee ${canMake} bloque(s) de miel!`)
  return canMake
}

function getHivePositions () {
  if (config.hives && config.hives.length > 0) {
    return config.hives.map(h => new Vec3(h.x, h.y, h.z))
  }
  return bot.findBlocks({
    matching: b => b.name === 'beehive' || b.name === 'bee_nest',
    maxDistance: 32,
    count: 64
  })
}

async function harvestHoney () {
  const task = beginTask('MIEL')
  let harvestedBottles = 0
  let craftedBlocks = 0

  say('Iniciando recoleccion de miel y crafteo de bloques de miel...')

  try {
    while (!task.isAborted()) {
      await tryEatIfHungry()
      if (task.isAborted()) break

      if (countInventoryItem('honey_bottle') >= 4) {
        craftedBlocks += await craftHoneyBlocks()
      }
      if (task.isAborted()) break

      if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
        await depositToChests(['glass_bottle', 'honey_bottle', 'glass'])
      }
      if (task.isAborted()) break

      const hasBottle = await craftGlassBottlesIfNeeded()
      if (task.isAborted()) break
      if (!hasBottle) {
        say('No tengo botellas de cristal (glass_bottle) ni cristal (glass) en cofres. Esperando 10s...')
        await sleepMs(10000)
        continue
      }

      const hivePositions = getHivePositions()
      if (hivePositions.length === 0) {
        say('No encontre panales (beehive/bee_nest) cerca ni registrados. Usa: panal <x> <y> <z>')
        break
      }

      const readyHives = []
      for (const pos of hivePositions) {
        const block = bot.blockAt(pos)
        if (!block || (block.name !== 'beehive' && block.name !== 'bee_nest')) continue
        const props = typeof block.getProperties === 'function' ? block.getProperties() : {}
        const honeyLevel = Number(props.honey_level ?? 0)
        if (honeyLevel >= 5 && !isClaimedAnywhere(`hive:${pos.x},${pos.y},${pos.z}`)) {
          readyHives.push(pos)
        }
      }

      if (readyHives.length === 0) {
        await sleepMs(4000)
        continue
      }

      const botPos = bot.entity.position
      readyHives.sort((a, b) => botPos.distanceSquared(a) - botPos.distanceSquared(b))

      for (const pos of readyHives) {
        if (task.isAborted()) break
        if (countInventoryItem('glass_bottle') === 0) break

        const claimKey = `hive:${pos.x},${pos.y},${pos.z}`
        if (!(await claimBlock(claimKey))) continue

        try {
          if (task.isAborted()) break
          if (bot.entity.position.distanceTo(pos) > 3.2) {
            await moveNear(pos, 2, 20000)
          }
          if (task.isAborted()) break
          const hiveBlock = bot.blockAt(pos)
          if (!hiveBlock || (hiveBlock.name !== 'beehive' && hiveBlock.name !== 'bee_nest')) continue
          const props = typeof hiveBlock.getProperties === 'function' ? hiveBlock.getProperties() : {}
          if (Number(props.honey_level ?? 0) < 5) continue

          const bottle = bot.inventory.items().find(i => i.name === 'glass_bottle')
          if (!bottle) break
          await bot.equip(bottle, 'hand')
          await bot.lookAt(pos.offset(0.5, 0.5, 0.5), false)
          if (task.isAborted()) break
          await bot.activateBlock(hiveBlock)
          harvestedBottles++
          await sleepMs(300)

          if (!task.isAborted() && countInventoryItem('honey_bottle') >= 4) {
            craftedBlocks += await craftHoneyBlocks()
          }
        } catch (err) {
          if (task.isAborted()) break
          emitLog(`[${tag}] [MIEL] Error en panal (${pos.x},${pos.y},${pos.z}): ${err.message}`)
        } finally {
          releaseBlock(claimKey)
        }
      }
    }

    if (task.isAborted()) {
      say(`Miel terminada por pausa. Botellas: ${harvestedBottles} | Bloques: ${craftedBlocks}.`)
    } else {
      if (countInventoryItem('honey_bottle') >= 4) {
        craftedBlocks += await craftHoneyBlocks()
      }
      await depositToChests()
      say(`Miel terminada. Botellas cosechadas: ${harvestedBottles} | Bloques de miel: ${craftedBlocks}.`)
    }
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// 4. Rail tunnel mining & rail placement: tunel / railes
// ---------------------------------------------------------------------------
function buildCorridorPath (x1, y1, z1, x2, y2, z2) {
  const dx = x2 - x1
  const dy = y2 - y1
  const dz = z2 - z1
  const steps = Math.max(Math.abs(dx), Math.abs(dy), Math.abs(dz), 1)
  const points = []
  let lastKey = ''
  for (let i = 0; i <= steps; i++) {
    const t = i / steps
    const p = new Vec3(
      Math.round(x1 + dx * t),
      Math.round(y1 + dy * t),
      Math.round(z1 + dz * t)
    )
    const key = `${p.x},${p.y},${p.z}`
    if (key !== lastKey) {
      points.push(p)
      lastKey = key
    }
  }
  return points
}

async function mineTunnel (x1, y1, z1, x2, y2, z2, width = 1, height = 3) {
  const task = beginTask('TUNEL')
  let dugCount = 0

  const pathPts = buildCorridorPath(x1, y1, z1, x2, y2, z2)
  const dx = Math.abs(x2 - x1)
  const dz = Math.abs(z2 - z1)
  const widenX = dz >= dx // widen perpendicular to primary axis
  const halfW = Math.floor(width / 2)

  // Collect ordered blocks: front-to-back, top-to-bottom
  const queue = []
  const seen = new Set()
  for (const pt of pathPts) {
    for (let yOff = height - 1; yOff >= 0; yOff--) {
      for (let w = -halfW; w <= halfW; w++) {
        if (width % 2 === 0 && w === halfW) continue
        const bx = widenX ? pt.x + w : pt.x
        const bz = widenX ? pt.z : pt.z + w
        const by = pt.y + yOff
        const key = `${bx},${by},${bz}`
        if (!seen.has(key)) {
          seen.add(key)
          queue.push(new Vec3(bx, by, bz))
        }
      }
    }
  }

  say(`Minando tunel de ${pathPts.length} pasos (${width}x${height}, ${queue.length} bloques)...`)

  try {
    for (const pos of queue) {
      if (task.isAborted()) break

      const claimKey = `${pos.x},${pos.y},${pos.z}`
      if (isClaimedAnywhere(claimKey)) continue
      if (!(await claimBlock(claimKey))) continue

      try {
        if (task.isAborted()) break
        await handleEnvironmentalEmergency()
        await checkAndHandleThreats(4.8)
        if (task.isAborted()) break

        const block = bot.blockAt(pos)
        if (!block || SKIP_BLOCKS.has(block.name) || !block.diggable) continue

        await tryEatIfHungry()
        if (task.isAborted()) break
        if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
          await depositToChests()
          if (task.isAborted()) break
        }

        let vis = findVisibleFace(block)
        if (!vis.visible) {
          if (bot.entity.position.distanceTo(pos) > 3.6) {
            await moveNear(pos, 2, 25000)
          } else {
            await moveNear(pos, 1.3, 12000).catch(() => {})
          }
          if (task.isAborted()) break
        }
        let fresh = bot.blockAt(pos)
        if (!fresh || SKIP_BLOCKS.has(fresh.name)) continue

        vis = findVisibleFace(fresh)
        if (!vis.visible) {
          // If another block inside the tunnel is blocking line of sight, clear it first
          const obs = vis.reason === 'blocked' ? vis.obstruction : null
          const obsKey = obs && obs.position ? `${obs.position.x},${obs.position.y},${obs.position.z}` : null
          if (obs && obsKey && seen.has(obsKey) && obs.diggable && !SKIP_BLOCKS.has(obs.name) && findVisibleFace(obs).visible) {
            await equipBestToolForBlock(obs).catch(() => {})
            if (task.isAborted()) break
            await safeDig(obs)
            if (task.isAborted()) break
            fresh = bot.blockAt(pos)
            if (!fresh || SKIP_BLOCKS.has(fresh.name)) continue
            vis = findVisibleFace(fresh)
          }
          if (!vis.visible) {
            await moveNear(pos, 1.3, 12000).catch(() => {})
            if (task.isAborted()) break
            fresh = bot.blockAt(pos)
            if (!fresh || SKIP_BLOCKS.has(fresh.name)) continue
            vis = findVisibleFace(fresh)
          }
          if (!vis.visible) continue
        }

        const fluidHazard = getAdjacentFluidHazard(pos, true)
        if (fluidHazard) {
          const plugged = await tryPlugFluidSource(fluidHazard.block)
          if (!plugged) {
            say(`[SEGURIDAD] Deje intacto (${pos.x},${pos.y},${pos.z}) para no inundar el tunel con ${fluidHazard.type}.`)
            continue
          }
        }

        await equipBestToolForBlock(fresh).catch(() => {})
        if (task.isAborted()) break
        const digRes = await safeDig(fresh)
        if (task.isAborted()) break
        if (digRes.ok) {
          dugCount++
          await sleepMs(90)
        }
      } catch (err) {
        if (task.isAborted()) break
        emitLog(`[${tag}] [TUNEL] Saltando (${pos.x},${pos.y},${pos.z}): ${err.message}`)
      } finally {
        releaseBlock(claimKey)
      }
    }

    if (task.isAborted()) {
      say(`Tunel terminado por pausa. Bloques picados: ${dugCount}.`)
    } else {
      await depositToChests()
      say(`Tunel terminado! Bloques picados: ${dugCount}.`)
    }
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// 4b. Smart strip-mining for diamonds / netherite / ores: minar <mineral> [cantidad] [n|s|e|o]
// ---------------------------------------------------------------------------
async function hasPickaxeOfTier (minTier) {
  if (minTier <= 0) return true
  const check = () => bot.inventory.items().some(
    i => i.name.endsWith('_pickaxe') && !isValuableToolNearBreak(i) && getToolTierScore(i) >= minTier
  )
  if (check()) return true
  if (minTier <= 4) {
    await craftIronToolIfNeeded('_pickaxe', false)
    if (check()) return true
  }
  return false
}

async function tryPlaceTorchAt (pos) {
  if (isInNether() || !bot.entity) return false
  const torchItem = bot.inventory.items().find(i => i.name === 'torch')
  if (!torchItem) return false
  const cur = bot.blockAt(pos)
  const floor = bot.blockAt(pos.offset(0, -1, 0))
  if (!cur || !SKIP_BLOCKS.has(cur.name)) return false
  if (!floor || !isFullSolid(floor)) return false
  if (bot.entity.position.distanceTo(pos) > 4.2) return false
  try {
    await bot.equip(torchItem, 'hand')
    await bot.lookAt(floor.position.offset(0.5, 1, 0.5), false)
    await bot.placeBlock(floor, new Vec3(0, 1, 0))
    return true
  } catch (_) {
    return false
  }
}

async function tryBridgeFloor (floorPos) {
  if (!bot.entity) return false
  const blk = bot.blockAt(floorPos)
  if (blk && isFullSolid(blk)) return true
  const plugItem = bot.inventory.items().find(i => PLUG_BLOCK_NAMES.includes(i.name))
  if (!plugItem) return false
  const ref = findAdjacentSolidRef(floorPos)
  if (!ref || bot.entity.position.distanceTo(floorPos) > 4.3) return false
  try {
    await bot.equip(plugItem, 'hand')
    await bot.lookAt(ref.refBlock.position.offset(0.5, 0.5, 0.5), false)
    await bot.placeBlock(ref.refBlock, ref.face)
    return true
  } catch (_) {
    return false
  }
}

function parseCardinalDirection (dirArg) {
  if (dirArg) {
    const d = dirArg.toLowerCase().trim()
    if (d === 'n' || d === 'norte' || d === 'north') return new Vec3(0, 0, -1)
    if (d === 's' || d === 'sur' || d === 'south') return new Vec3(0, 0, 1)
    if (d === 'e' || d === 'este' || d === 'east') return new Vec3(1, 0, 0)
    if (d === 'o' || d === 'w' || d === 'oeste' || d === 'west') return new Vec3(-1, 0, 0)
  }
  const yaw = bot.entity ? bot.entity.yaw : 0
  const fx = -Math.sin(yaw)
  const fz = -Math.cos(yaw)
  if (Math.abs(fx) >= Math.abs(fz)) {
    return new Vec3(fx >= 0 ? 1 : -1, 0, 0)
  }
  return new Vec3(0, 0, fz >= 0 ? 1 : -1)
}

function rotateCardinalRight (dir) {
  return new Vec3(-dir.z, 0, dir.x)
}

async function mineNearbyTargetVeins (targetSet, task, reqTier, skippedKeys, maxRadius = 5) {
  let mined = 0
  let outOfTool = false

  for (let iter = 0; iter < 16; iter++) {
    if (task.isAborted()) break
    if (!(await hasPickaxeOfTier(reqTier))) {
      outOfTool = true
      break
    }

    const found = bot.findBlocks({
      matching: b => targetSet.has(b.name),
      maxDistance: maxRadius,
      count: 24
    })
    const botPos = bot.entity.position
    const candidates = found
      .filter(p => {
        const k = `${p.x},${p.y},${p.z}`
        return !skippedKeys.has(k) && !isClaimedAnywhere(k)
      })
      .sort((a, b) => botPos.distanceSquared(a) - botPos.distanceSquared(b))

    if (candidates.length === 0) break

    const pos = candidates[0]
    const claimKey = `${pos.x},${pos.y},${pos.z}`
    if (!(await claimBlock(claimKey))) continue

    try {
      const block = bot.blockAt(pos)
      if (!block || !targetSet.has(block.name)) continue

      // Piglin guard for Nether gold
      if (isInNether() && PIGLIN_GOLD_BLOCKS.has(block.name) && !isSafeFromPiglins(`minar ${block.name}`, 18)) {
        skippedKeys.add(claimKey)
        continue
      }

      // Check lava adjacent to ore before breaking
      const lavaHazard = getAdjacentFluidHazard(pos, false)
      if (lavaHazard && lavaHazard.type === 'lava') {
        const plugged = await tryPlugFluidSource(lavaHazard.block)
        if (!plugged) {
          say(`[SEGURIDAD] Lava junto a ${block.name} en (${pos.x},${pos.y},${pos.z}), saltando para no quemarme.`)
          skippedKeys.add(claimKey)
          continue
        }
      }

      let vis = findVisibleFace(block)
      if (!vis.visible && bot.entity.position.distanceTo(pos) > 3.6) {
        await moveNear(pos, 2.2, 8000).catch(() => {})
        if (task.isAborted()) break
        vis = findVisibleFace(block)
      }

      // If 1 natural block obscures the vein, safely clear that obstruction first
      if (!vis.visible && vis.reason === 'blocked' && vis.obstruction && vis.obstruction.position) {
        const obs = vis.obstruction
        if (!obs.position.equals(pos) &&
            (NATURAL_TUNNEL_BLOCKS.has(obs.name) || targetSet.has(obs.name)) &&
            !PROTECTED_BLOCKS.test(obs.name) &&
            findVisibleFace(obs).visible) {
          const obsLava = getAdjacentFluidHazard(obs.position, false)
          if (!obsLava) {
            const obsTool = await equipBestToolForBlock(obs).catch(() => ({ ok: false }))
            if (obsTool && obsTool.ok !== false) {
              await safeDig(obs)
              await sleepMs(80)
            }
          }
        }
      }

      const fresh = bot.blockAt(pos)
      if (!fresh || !targetSet.has(fresh.name)) continue
      vis = findVisibleFace(fresh)
      if (!vis.visible) {
        skippedKeys.add(claimKey)
        continue
      }

      const toolRes = await equipBestToolForBlock(fresh).catch(() => ({ ok: false }))
      if (task.isAborted()) break
      if (!toolRes || toolRes.ok === false) {
        outOfTool = true
        break
      }

      const digRes = await safeDig(fresh)
      if (task.isAborted()) break
      if (digRes.ok) {
        mined++
        say(`[MINA] Encontre y pique ${fresh.name} en (${pos.x},${pos.y},${pos.z})!`)
        await collectNearbyDrops(4.5)
      } else {
        if (digRes.reason === 'insufficient_tool_tier') {
          outOfTool = true
          break
        }
        skippedKeys.add(claimKey)
      }
    } finally {
      releaseBlock(claimKey)
    }
  }

  return { mined, outOfTool }
}

async function stripMine (targetArg = 'diamante', targetCount = Infinity, dirArg = null) {
  const q = (targetArg || 'diamante').toLowerCase().trim()
  const targetNames = resolveMaterialNames(q)
  const targetSet = new Set(targetNames)
  const isNetherite = targetSet.has('ancient_debris')
  const isDiamond = targetSet.has('diamond_ore') || targetSet.has('deepslate_diamond_ore')
  const reqTier = Math.max(0, ...targetNames.map(n => MIN_PICKAXE_TIER[n] || 0))

  if (isNetherite && !isInNether()) {
    say('Para minar netherita (ancient_debris) primero llevame al Nether (recomendado Y=15).')
    return
  }

  const task = beginTask(`MINAR:${q}`)
  await equipBestArmor()

  if (!(await hasPickaxeOfTier(reqTier))) {
    const tierName = reqTier >= 5 ? 'diamante o netherita' : (reqTier >= 4 ? 'hierro, diamante o netherita' : 'piedra o superior')
    say(`No puedo minar ${q}: necesito un pico de ${tierName} con durabilidad suficiente.`)
    task.endTask()
    return
  }

  let currentDir = parseCardinalDirection(dirArg)
  const startY = Math.floor(bot.entity.position.y)
  const recHint = isNetherite
    ? (startY < 10 || startY > 22 ? ` (aviso: estas en Y=${startY}, recomendado Y=15)` : '')
    : (isDiamond && (startY < -60 || startY > -45) ? ` (aviso: estas en Y=${startY}, recomendado Y=-58)` : '')

  say(`Iniciando strip-mining de ${q} en Y=${startY} dir=(${currentDir.x},${currentDir.z}) | Meta: ${Number.isFinite(targetCount) ? targetCount : 'infinito'}${recHint}`)

  let minedOres = 0
  let stepsForward = 0
  let turnsInRow = 0
  const skippedVeins = new Set()
  const keepExtra = ['torch', 'cobblestone', 'cobbled_deepslate', 'netherrack']

  try {
    while (!task.isAborted() && minedOres < targetCount) {
      await handleEnvironmentalEmergency()
      await checkAndHandleThreats(5)
      if (task.isAborted()) break
      await tryEatIfHungry()
      if (task.isAborted()) break

      if (stepsForward % 12 === 0) {
        await equipBestArmor()
      }

      if (!(await hasPickaxeOfTier(reqTier))) {
        const tierName = reqTier >= 5 ? 'diamante/netherita' : 'hierro+'
        say(`Me quede sin pico de ${tierName}. Deteniendo mineria para no perder minerales.`)
        break
      }

      if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
        const ok = await depositToChests(keepExtra)
        if (task.isAborted()) break
        if (!ok && config.chests.length > 0) {
          say('Cofres llenos o no seguros (Piglin cerca). Pausando mineria.')
          break
        }
      }

      // 1. Scan & extract any target ore veins within reach
      const veinRes = await mineNearbyTargetVeins(targetSet, task, reqTier, skippedVeins, 5)
      minedOres += veinRes.mined
      if (veinRes.outOfTool) {
        say('Sin pico adecuado para seguir minando la veta. Deteniendo.')
        break
      }
      if (task.isAborted() || minedOres >= targetCount) break

      // 2. Compute next 1x2 corridor step
      const basePos = bot.entity.position.floored()
      const nextFoot = basePos.plus(currentDir)
      const nextHead = nextFoot.offset(0, 1, 0)
      const nextFloor = nextFoot.offset(0, -1, 0)

      const footBlock = bot.blockAt(nextFoot)
      const headBlock = bot.blockAt(nextHead)

      // Check for unbreakable/protected/lava blocks directly ahead or adjacent
      const isStepBlockedByHazard = () => {
        for (const p of [nextHead, nextFoot]) {
          const b = bot.blockAt(p)
          if (!b) return true
          if (b.name === 'lava' || b.name === 'flowing_lava' || b.name === 'bedrock') return true
          if (PROTECTED_BLOCKS.test(b.name)) return true
          // Lookahead for lava hidden directly behind/above/beside the block we are about to open
          const ahead = bot.blockAt(p.plus(currentDir))
          const above = bot.blockAt(p.offset(0, 1, 0))
          const left = bot.blockAt(p.offset(-currentDir.z, 0, currentDir.x))
          const right = bot.blockAt(p.offset(currentDir.z, 0, -currentDir.x))
          for (const nb of [ahead, above, left, right]) {
            if (nb && (nb.name === 'lava' || nb.name === 'flowing_lava')) return true
          }
        }
        return false
      }

      if (isStepBlockedByHazard()) {
        turnsInRow++
        if (turnsInRow >= 4) {
          say('[SEGURIDAD] Rodeado de lava u obstaculos en las 4 direcciones. Deteniendo mineria.')
          break
        }
        currentDir = rotateCardinalRight(currentDir)
        say(`[SEGURIDAD] Lava/obstaculo al frente, girando hacia (${currentDir.x},${currentDir.z})...`)
        await sleepMs(150)
        continue
      }

      // Dig head block first, then foot block
      let stepFailed = false
      for (const digPos of [nextHead, nextFoot]) {
        if (task.isAborted()) break
        const blk = bot.blockAt(digPos)
        if (!blk || SKIP_BLOCKS.has(blk.name)) continue
        if (!blk.diggable) {
          stepFailed = true
          break
        }

        const fluidHaz = getAdjacentFluidHazard(digPos, !isInNether())
        if (fluidHaz) {
          const plugged = await tryPlugFluidSource(fluidHaz.block)
          if (!plugged) {
            stepFailed = true
            break
          }
        }

        const tRes = await equipBestToolForBlock(blk).catch(() => ({ ok: false }))
        if (task.isAborted()) break
        if (tRes && tRes.ok === false) {
          stepFailed = true
          break
        }
        const dRes = await safeDig(blk)
        if (task.isAborted()) break
        if (!dRes.ok) {
          stepFailed = true
          break
        }
        if (targetSet.has(blk.name)) {
          minedOres++
          await collectNearbyDrops(4.5)
        }
        await sleepMs(60)
      }

      if (task.isAborted()) break
      if (stepFailed) {
        turnsInRow++
        if (turnsInRow >= 4) {
          say('[MINA] No pude avanzar en ninguna direccion. Deteniendo.')
          break
        }
        currentDir = rotateCardinalRight(currentDir)
        continue
      }

      // Ensure safe floor before stepping forward
      const floorBlk = bot.blockAt(nextFloor)
      if (!floorBlk || !isFullSolid(floorBlk)) {
        const bridged = await tryBridgeFloor(nextFloor)
        if (!bridged) {
          turnsInRow++
          if (turnsInRow >= 4) {
            say('[SEGURIDAD] Caida/hueco sin bloques para puentear. Deteniendo.')
            break
          }
          currentDir = rotateCardinalRight(currentDir)
          say(`[SEGURIDAD] Hueco en el suelo al frente, girando hacia (${currentDir.x},${currentDir.z})...`)
          continue
        }
      }

      // Advance into the freshly dug 1x2 space
      await moveNear(nextFoot, 0.85, 8000).catch(() => {})
      if (task.isAborted()) break

      stepsForward++
      turnsInRow = 0

      // Place torch every 9 steps in Overworld
      if (!isInNether() && stepsForward % 9 === 0) {
        await tryPlaceTorchAt(bot.entity.position.floored())
      }
    }

    if (task.isAborted()) {
      say(`Mineria de ${q} terminada por pausa (${minedOres} menas, ${stepsForward} pasos).`)
    } else {
      await collectNearbyDrops(5)
      await depositToChests(keepExtra)
      say(`Mineria de ${q} terminada! Menas picadas: ${minedOres}, pasos: ${stepsForward}.`)
    }
  } finally {
    task.endTask()
  }
}

async function placeRails (x1, y1, z1, x2, y2, z2, poweredEvery = 0) {
  const task = beginTask('RAILES')
  let placed = 0
  const pathPts = buildCorridorPath(x1, y1, z1, x2, y2, z2)

  say(`Colocando railes en ${pathPts.length} puntos...`)

  try {
    for (let i = 0; i < pathPts.length; i++) {
      if (task.isAborted()) break
      const pos = pathPts[i]
      const claimKey = `rail:${pos.x},${pos.y},${pos.z}`
      if (!(await claimBlock(claimKey))) continue

      try {
        if (task.isAborted()) break
        await tryEatIfHungry()
        if (task.isAborted()) break

        const wantPowered = poweredEvery > 0 && i > 0 && i % poweredEvery === 0
        const railName = wantPowered ? 'powered_rail' : 'rail'
        if (countInventoryItem(railName) === 0) {
          await withdrawFromChests({ [railName]: 64 })
        }
        if (task.isAborted()) break
        const railItem = bot.inventory.items().find(it => it.name === railName) ||
          bot.inventory.items().find(it => it.name === 'rail')
        if (!railItem) {
          say(`Me quede sin ${railName} en inventario y cofres.`)
          break
        }

        if (bot.entity.position.distanceTo(pos) > 3.5) {
          await moveNear(pos, 2.5, 25000)
        }
        if (task.isAborted()) break

        for (const clearPos of [pos, pos.offset(0, 1, 0)]) {
          if (task.isAborted()) break
          let blk = bot.blockAt(clearPos)
          if (blk && !SKIP_BLOCKS.has(blk.name) && !blk.name.includes('rail') && blk.diggable) {
            if (!findVisibleFace(blk).visible) {
              await moveNear(clearPos, 1.4, 10000).catch(() => {})
              if (task.isAborted()) break
              blk = bot.blockAt(clearPos)
              if (!blk || SKIP_BLOCKS.has(blk.name) || blk.name.includes('rail') || !blk.diggable) continue
            }
            await equipBestToolForBlock(blk).catch(() => {})
            if (task.isAborted()) break
            const digRes = await safeDig(blk)
            if (task.isAborted()) break
            if (digRes.ok) await sleepMs(100)
          }
        }
        if (task.isAborted()) break

        const existing = bot.blockAt(pos)
        if (existing && existing.name.includes('rail')) continue

        const groundPos = pos.offset(0, -1, 0)
        const ground = bot.blockAt(groundPos)
        if (!ground || SKIP_BLOCKS.has(ground.name)) {
          emitLog(`[${tag}] [RAILES] Sin suelo en (${groundPos.x},${groundPos.y},${groundPos.z}), saltando.`)
          continue
        }

        await bot.equip(railItem, 'hand')
        await bot.lookAt(groundPos.offset(0.5, 1, 0.5), false)
        if (task.isAborted()) break
        await bot.placeBlock(ground, new Vec3(0, 1, 0))
        placed++
        await sleepMs(120)
      } catch (err) {
        if (task.isAborted()) break
        emitLog(`[${tag}] [RAILES] Error en (${pos.x},${pos.y},${pos.z}): ${err.message}`)
      } finally {
        releaseBlock(claimKey)
      }
    }

    say(`Railes colocados: ${placed}/${pathPts.length}.`)
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// 5. Mud maker: lodo [cantidad]
// ---------------------------------------------------------------------------
async function ensureWaterBottle () {
  let bottle = bot.inventory.items().find(i => i.name === 'potion')
  if (bottle) return bottle

  const hasEmpty = await craftGlassBottlesIfNeeded()
  if (!hasEmpty) return null

  const waterBlock = bot.findBlock({
    matching: b => b.name === 'water',
    maxDistance: 32
  })
  if (!waterBlock) {
    say('No encontre agua cerca (radio 32) para llenar la botella.')
    return null
  }

  if (bot.entity.position.distanceTo(waterBlock.position) > 3.5) {
    await moveNear(waterBlock.position, 2.5, 25000)
  }

  const emptyBottle = bot.inventory.items().find(i => i.name === 'glass_bottle')
  if (!emptyBottle) return null
  await bot.equip(emptyBottle, 'hand')
  await bot.lookAt(waterBlock.position.offset(0.5, 0.5, 0.5), false)
  bot.activateItem()
  await sleepMs(350)

  return bot.inventory.items().find(i => i.name === 'potion') || null
}

function findAdjacentSolidRef (targetPos) {
  const dirs = [
    new Vec3(0, -1, 0),
    new Vec3(1, 0, 0),
    new Vec3(-1, 0, 0),
    new Vec3(0, 0, 1),
    new Vec3(0, 0, -1),
    new Vec3(0, 1, 0)
  ]
  for (const d of dirs) {
    const refPos = targetPos.plus(d)
    const refBlock = bot.blockAt(refPos)
    if (refBlock && !SKIP_BLOCKS.has(refBlock.name) && refBlock.boundingBox === 'block') {
      return { refBlock, face: d.scaled(-1) }
    }
  }
  return null
}

async function makeMud (targetCount = Infinity) {
  const task = beginTask('LODO')
  let mudCount = 0
  const skippedMud = new Set()
  const skippedDirt = new Set()

  say(`Haciendo lodo... Meta: ${Number.isFinite(targetCount) ? targetCount : 'infinito'}`)

  try {
    while (!task.isAborted() && mudCount < targetCount) {
      await tryEatIfHungry()
      if (task.isAborted()) break

      if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
        await depositToChests(['glass_bottle', 'potion', 'dirt'])
        if (task.isAborted()) break
      }

      const existingMud = bot.findBlock({
        matching: b => b.name === 'mud' && !skippedMud.has(`${b.position.x},${b.position.y},${b.position.z}`),
        maxDistance: 12
      })
      if (existingMud && !isClaimedAnywhere(`${existingMud.position.x},${existingMud.position.y},${existingMud.position.z}`)) {
        const k = `${existingMud.position.x},${existingMud.position.y},${existingMud.position.z}`
        if (await claimBlock(k)) {
          try {
            if (task.isAborted()) break
            if (!findVisibleFace(existingMud).visible) {
              await moveNear(existingMud.position, 1.8, 20000).catch(() => {})
            }
            if (task.isAborted()) break
            const freshMud = bot.blockAt(existingMud.position)
            if (freshMud && freshMud.name === 'mud') {
              await equipBestToolForBlock(freshMud).catch(() => {})
              if (task.isAborted()) break
              const digRes = await safeDig(freshMud)
              if (task.isAborted()) break
              if (digRes.ok) {
                mudCount++
                await sleepMs(150)
                continue
              }
              skippedMud.add(k)
            }
          } finally {
            releaseBlock(k)
          }
        }
      }
      if (task.isAborted()) break

      let dirtBlock = bot.findBlock({
        matching: b => b.name === 'dirt' && !skippedDirt.has(`${b.position.x},${b.position.y},${b.position.z}`),
        maxDistance: 12
      })

      if (!dirtBlock) {
        if (countInventoryItem('dirt') === 0) {
          await withdrawFromChests({ dirt: 64 })
        }
        if (task.isAborted()) break
        const dirtItem = bot.inventory.items().find(i => i.name === 'dirt')
        if (!dirtItem) {
          say('No hay tierra cerca ni en cofres para hacer lodo.')
          break
        }
        const bPos = bot.entity.position.floored()
        const spotCandidates = [
          bPos.offset(2, 0, 0),
          bPos.offset(-2, 0, 0),
          bPos.offset(0, 0, 2),
          bPos.offset(0, 0, -2)
        ]
        for (const spot of spotCandidates) {
          if (task.isAborted()) break
          const cur = bot.blockAt(spot)
          const ref = findAdjacentSolidRef(spot)
          if (cur && SKIP_BLOCKS.has(cur.name) && ref) {
            await bot.equip(dirtItem, 'hand')
            await bot.lookAt(ref.refBlock.position.offset(0.5, 0.5, 0.5), false)
            await bot.placeBlock(ref.refBlock, ref.face)
            await sleepMs(150)
            dirtBlock = bot.blockAt(spot)
            break
          }
        }
        if (!dirtBlock || dirtBlock.name !== 'dirt') {
          say('No encontre espacio libre para colocar tierra.')
          await sleepMs(2000)
          continue
        }
      }

      const dirtPos = dirtBlock.position
      const claimKey = `mud:${dirtPos.x},${dirtPos.y},${dirtPos.z}`
      if (!(await claimBlock(claimKey))) {
        await sleepMs(500)
        continue
      }

      try {
        if (task.isAborted()) break
        const waterBottle = await ensureWaterBottle()
        if (task.isAborted()) break
        if (!waterBottle) {
          say('Necesito botellas de cristal (glass_bottle) y agua cerca para hacer lodo.')
          break
        }

        if (!findVisibleFace(dirtBlock).visible) {
          await moveNear(dirtPos, 1.8, 20000).catch(() => {})
        }
        if (task.isAborted()) break

        const freshDirt = bot.blockAt(dirtPos)
        if (!freshDirt || freshDirt.name !== 'dirt') continue
        const dirtVis = findVisibleFace(freshDirt)
        if (!dirtVis.visible) {
          skippedDirt.add(`${dirtPos.x},${dirtPos.y},${dirtPos.z}`)
          continue
        }

        await bot.equip(waterBottle, 'hand')
        await bot.lookAt(dirtVis.point, false)
        await bot.activateBlock(freshDirt)
        await sleepMs(250)
        if (task.isAborted()) break

        const converted = bot.blockAt(dirtPos)
        if (converted && converted.name === 'mud') {
          await equipBestToolForBlock(converted).catch(() => {})
          if (task.isAborted()) break
          const digRes = await safeDig(converted)
          if (task.isAborted()) break
          if (digRes.ok) {
            mudCount++
            await sleepMs(150)
          } else {
            skippedMud.add(`${dirtPos.x},${dirtPos.y},${dirtPos.z}`)
          }
        }
      } catch (err) {
        if (task.isAborted()) break
        emitLog(`[${tag}] [LODO] Error en (${dirtPos.x},${dirtPos.y},${dirtPos.z}): ${err.message}`)
      } finally {
        releaseBlock(claimKey)
      }
    }

    if (task.isAborted()) {
      say(`Lodo terminado por pausa. Total hecho: ${mudCount}.`)
    } else {
      await depositToChests(['glass_bottle', 'potion'])
      say(`Lodo terminado! Total hecho: ${mudCount}.`)
    }
  } finally {
    task.endTask()
  }
}

// ---------------------------------------------------------------------------
// 6. Block filling & crop planting (for sugar cane farms): poner / plantar
// ---------------------------------------------------------------------------
const PLACE_ALIASES = {
  arena: ['sand', 'red_sand'],
  vidrio: ['glass'],
  cristal: ['glass'],
  tierra: ['dirt'],
  lodo: ['mud'],
  piedra: ['stone'],
  adoquin: ['cobblestone'],
  madera: ['oak_planks', 'birch_planks', 'spruce_planks'],
  cana: ['sugar_cane'],
  'caña': ['sugar_cane'],
  bambu: ['bamboo'],
  'bambú': ['bamboo']
}

async function fillBlocks (blockArg, x1, y1, z1, x2, y2, z2) {
  const candidates = PLACE_ALIASES[blockArg.toLowerCase()] || [blockArg.toLowerCase()]
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  const minY = Math.min(y1, y2)
  const maxY = Math.max(y1, y2)
  const minZ = Math.min(z1, z2)
  const maxZ = Math.max(z1, z2)

  const task = beginTask(`PONER:${blockArg}`)
  let placed = 0

  say(`Colocando ${blockArg} en (${minX},${minY},${minZ}) -> (${maxX},${maxY},${maxZ})...`)

  try {
    for (let y = minY; y <= maxY && !task.isAborted(); y++) {
      for (let x = minX; x <= maxX && !task.isAborted(); x++) {
        for (let z = minZ; z <= maxZ && !task.isAborted(); z++) {
          const pos = new Vec3(x, y, z)
          const claimKey = `place:${x},${y},${z}`
          if (isClaimedAnywhere(claimKey)) continue
          if (!(await claimBlock(claimKey))) continue

          try {
            if (task.isAborted()) break
            const cur = bot.blockAt(pos)
            if (cur && !SKIP_BLOCKS.has(cur.name)) continue

            await tryEatIfHungry()
            if (task.isAborted()) break
            let item = bot.inventory.items().find(i => candidates.includes(i.name))
            if (!item) {
              const got = await withdrawAnyFromChests(candidates, 64)
              if (got) item = bot.inventory.items().find(i => i.name === got.name)
            }
            if (task.isAborted()) break
            if (!item) {
              say(`Me quede sin ${blockArg} en inventario y cofres.`)
              shouldStop = true
              break
            }

            if (bot.entity.position.distanceTo(pos) > 3.8) {
              await moveNear(pos, 2.5, 20000)
            }
            if (task.isAborted()) break

            const ref = findAdjacentSolidRef(pos)
            if (!ref) {
              emitLog(`[${tag}] [PONER] Sin bloque de apoyo en (${x},${y},${z}), saltando.`)
              continue
            }

            await bot.equip(item, 'hand')
            await bot.lookAt(ref.refBlock.position.offset(0.5, 0.5, 0.5), false)
            if (task.isAborted()) break
            await bot.placeBlock(ref.refBlock, ref.face)
            placed++
            await sleepMs(100)
          } catch (err) {
            if (task.isAborted()) break
            emitLog(`[${tag}] [PONER] Error en (${x},${y},${z}): ${err.message}`)
          } finally {
            releaseBlock(claimKey)
          }
        }
      }
    }

    say(`Colocado terminado: ${placed} bloque(s) de ${blockArg}.`)
  } finally {
    task.endTask()
  }
}

async function plantCrops (cropArg, x1, y1, z1, x2, y2, z2) {
  const candidates = PLACE_ALIASES[cropArg.toLowerCase()] || [cropArg.toLowerCase()]
  const minX = Math.min(x1, x2)
  const maxX = Math.max(x1, x2)
  const minY = Math.min(y1, y2)
  const maxY = Math.max(y1, y2)
  const minZ = Math.min(z1, z2)
  const maxZ = Math.max(z1, z2)

  const task = beginTask('PLANTAR')
  let planted = 0

  say(`Plantando ${cropArg} en (${minX},${minY},${minZ}) -> (${maxX},${maxY},${maxZ})...`)

  try {
    for (let y = minY; y <= maxY && !task.isAborted(); y++) {
      for (let x = minX; x <= maxX && !task.isAborted(); x++) {
        for (let z = minZ; z <= maxZ && !task.isAborted(); z++) {
          const pos = new Vec3(x, y, z)
          const claimKey = `plant:${x},${y},${z}`
          if (isClaimedAnywhere(claimKey)) continue
          if (!(await claimBlock(claimKey))) continue

          try {
            if (task.isAborted()) break
            const cur = bot.blockAt(pos)
            if (cur && !SKIP_BLOCKS.has(cur.name)) continue

            const groundPos = pos.offset(0, -1, 0)
            const ground = bot.blockAt(groundPos)
            if (!ground || SKIP_BLOCKS.has(ground.name)) continue

            let item = bot.inventory.items().find(i => candidates.includes(i.name))
            if (!item) {
              const got = await withdrawAnyFromChests(candidates, 64)
              if (got) item = bot.inventory.items().find(i => i.name === got.name)
            }
            if (task.isAborted()) break
            if (!item) {
              say(`Me quede sin ${cropArg} en inventario y cofres.`)
              shouldStop = true
              break
            }

            if (bot.entity.position.distanceTo(pos) > 3.5) {
              await moveNear(pos, 2.5, 20000)
            }
            if (task.isAborted()) break

            await bot.equip(item, 'hand')
            await bot.lookAt(groundPos.offset(0.5, 1, 0.5), false)
            if (task.isAborted()) break
            await bot.placeBlock(ground, new Vec3(0, 1, 0))
            planted++
            await sleepMs(100)
          } catch (err) {
            if (task.isAborted()) break
            emitLog(`[${tag}] [PLANTAR] Error en (${x},${y},${z}): ${err.message}`)
          } finally {
            releaseBlock(claimKey)
          }
        }
      }
    }

    say(`Plantado terminado: ${planted} ${cropArg}.`)
  } finally {
    task.endTask()
  }
}

async function handleCommand (sender, rawText) {
  const text = rawText.trim()
  if (!text) return

  const parts = text.split(/\s+/)
  const cmd = parts[0].toLowerCase().replace(/^!/, '')
  const player = sender ? bot.players[sender]?.entity : null

  switch (cmd) {
    case 'ayuda':
    case 'help':
      say('Comandos: ir, ven, punto, ordenar, escanear, limpiar, cofre, cofres, limpiarcofres, mesa, craftear, horno, hornos, panal, panales, cama, decir, aplanar, recolectar, minar, cocinar, miel, lodo, poner, plantar, tunel, railes, pausa, depositar, estado')
      break

    case 'mesa':
    case 'crafttable': {
      let tableBlock
      if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: mesa <x> <y> <z> (o sin coords para buscar cerca)')
          break
        }
        config.craftingTable = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
        saveCfg()
        say(`Mesa de crafteo guardada: (${config.craftingTable.x}, ${config.craftingTable.y}, ${config.craftingTable.z})`)
        break
      }

      tableBlock = bot.findBlock({
        point: bot.entity.position,
        maxDistance: 6,
        matching: b => b.name === 'crafting_table'
      })
      if (!tableBlock) {
        say('No encontre ninguna mesa de crafteo cerca (max 6 bloques). Usa: mesa <x> <y> <z>')
        break
      }
      const p = tableBlock.position
      config.craftingTable = { x: p.x, y: p.y, z: p.z }
      saveCfg()
      say(`Mesa de crafteo guardada: (${p.x}, ${p.y}, ${p.z})`)
      break
    }

    case 'limpiarmesa':
      config.craftingTable = null
      saveCfg()
      say('Mesa de crafteo borrada.')
      break

    case 'craftear': {
      const target = (parts[1] || '').toLowerCase()
      const map = {
        pico: '_pickaxe',
        pickaxe: '_pickaxe',
        pala: '_shovel',
        shovel: '_shovel',
        hacha: '_axe',
        axe: '_axe'
      }
      const suffix = map[target]
      if (!suffix) {
        say('Uso: craftear <pico|pala|hacha>')
        break
      }
      await craftIronToolIfNeeded(suffix, true)
      break
    }

    case 'dormir':
    case 'sleep':
    case 'autodormir': {
      if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: dormir <x> <y> <z> (o sin coords para usar cama guardada/cercana)')
          break
        }
        config.bed = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
        saveCfg()
      } else if (!config.bed) {
        const nearbyBed = bot.findBlock({
          point: bot.entity.position,
          maxDistance: 16,
          matching: b => b.name.endsWith('_bed')
        })
        if (nearbyBed) {
          config.bed = { x: nearbyBed.position.x, y: nearbyBed.position.y, z: nearbyBed.position.z }
          saveCfg()
        } else {
          say('No hay cama guardada ni cerca. Usa: dormir <x> <y> <z>')
          break
        }
      }

      // Switch to sleep-only mode: stop any running task cleanly
      stopAllActions(true)
      sleepOnlyMode = true
      sleepCooldownUntil = 0
      say(`Modo solo dormir ACTIVADO. Cama: (${config.bed.x}, ${config.bed.y}, ${config.bed.z}). Usa "nodormir" para desactivar.`)
      await trySleepIfNight()
      break
    }

    case 'nodormir':
    case 'despertar':
      sleepOnlyMode = false
      if (bot.isSleeping) {
        try { await bot.wake() } catch (_) {}
      }
      say('Modo solo dormir DESACTIVADO.')
      break

    case 'cama':
    case 'spawn': {
      let bedBlock
      if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: cama <x> <y> <z> (o sin coords para buscar cerca)')
          break
        }
        const pos = new Vec3(Math.floor(x), Math.floor(y), Math.floor(z))
        bedBlock = bot.blockAt(pos)
      } else {
        bedBlock = bot.findBlock({
          point: bot.entity.position,
          maxDistance: 6,
          matching: b => b.name.endsWith('_bed')
        })
      }

      if (!bedBlock || !bedBlock.name.endsWith('_bed')) {
        say('No encontre ninguna cama en esas coords / cerca.')
        break
      }

      try {
        if (bot.entity.position.distanceTo(bedBlock.position) > 3.5) {
          await moveNear(bedBlock.position, 2, 30000)
        }
        await bot.lookAt(bedBlock.position.offset(0.5, 0.5, 0.5), false)
        await bot.activateBlock(bedBlock)
        say(`Click en cama (${bedBlock.position.x}, ${bedBlock.position.y}, ${bedBlock.position.z}) para guardar spawn.`)
      } catch (err) {
        say(`No pude usar la cama: ${err.message}`)
      }
      break
    }

    case 'decir':
    case 'chat': {
      // Only allow manual chat from terminal, never from in-game chat
      if (sender !== null && sender !== config.owner) break
      const msg = parts.slice(1).join(' ')
      if (!msg) {
        console.log('[BOT] Uso: decir <mensaje>')
        break
      }
      try {
        bot.chat(msg)
        console.log(`[YO -> CHAT] ${msg}`)
      } catch (err) {
        console.log(`[CHAT] Error al enviar: ${err.message}`)
      }
      break
    }

    case 'ordenar':
      if (config.polygon.length < 3) {
        say('Necesito al menos 3 puntos.')
        break
      }
      config.polygon = sortPolygonAroundCenter(config.polygon)
      saveCfg()
      say('Puntos ordenados alrededor del centro.')
      break

    case 'escanear': {
      if (config.polygon.length < 3) {
        say('Necesito al menos 3 puntos para escanear.')
        break
      }
      const poly = isSelfIntersecting(config.polygon) ? sortPolygonAroundCenter(config.polygon) : config.polygon
      const bounds = getPolygonBounds(poly)
      const yMin = parts[1] !== undefined ? Number.parseInt(parts[1], 10) : Math.floor(bot.entity.position.y) - 5
      const yMax = parts[2] !== undefined ? Number.parseInt(parts[2], 10) : yMin + 15
      if (Number.isNaN(yMin) || Number.isNaN(yMax)) {
        say('Uso: !escanear <y_piso> [y_max]')
        break
      }
      let total = 0
      const layers = []
      for (let y = yMax; y >= yMin; y--) {
        const count = collectLayerBlocks(y, poly, bounds).length
        if (count > 0) {
          total += count
          layers.push(`Y${y}:${count}`)
        }
      }
      if (total === 0) {
        say(`0 bloques encontrados entre Y=${yMin} y Y=${yMax}.`)
      } else {
        say(`Total ${total} bloques | ${layers.slice(0, 8).join(' ')}`)
      }
      break
    }

    case 'punto': {
      let pt
      if (parts.length >= 3) {
        const x = Number.parseFloat(parts[1])
        const z = Number.parseFloat(parts[2])
        if (Number.isNaN(x) || Number.isNaN(z)) {
          say('Uso: punto <x> <z> (o sin coords para usar tu posicion)')
          break
        }
        pt = { x: Math.floor(x), z: Math.floor(z) }
      } else {
        const targetPos = player ? player.position : bot.entity.position
        pt = { x: Math.floor(targetPos.x), z: Math.floor(targetPos.z) }
      }
      config.polygon.push(pt)
      saveCfg()
      say(`Punto #${config.polygon.length} guardado: (${pt.x}, ${pt.z})`)
      break
    }

    case 'limpiar':
      config.polygon = []
      saveCfg()
      say('Poligono borrado.')
      break

    case 'cofre': {
      let p
      if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: cofre <x> <y> <z> (o sin coords para buscar cerca)')
          break
        }
        p = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      } else {
        const refPos = player ? player.position : bot.entity.position
        const chestBlock = bot.findBlock({
          point: refPos,
          maxDistance: 6,
          matching: b => b.name === 'chest' || b.name === 'trapped_chest' || b.name === 'barrel'
        })
        if (!chestBlock) {
          say('No encontre ningun cofre/barril cerca (max 6 bloques).')
          break
        }
        p = chestBlock.position
      }
      const exists = config.chests.some(c => c.x === p.x && c.y === p.y && c.z === p.z)
      if (!exists) {
        config.chests.push({ x: p.x, y: p.y, z: p.z })
        saveCfg()
      }
      say(`Cofre registrado: (${p.x}, ${p.y}, ${p.z}). Total: ${config.chests.length}`)
      break
    }

    case 'cofres':
      say(`Cofres registrados: ${config.chests.length}`)
      break

    case 'limpiarcofres':
      config.chests = []
      saveCfg()
      say('Lista de cofres borrada.')
      break

    case 'aplanar': {
      const targetY = Number.parseInt(parts[1], 10)
      if (Number.isNaN(targetY)) {
        say('Uso: !aplanar <y_piso> [y_max]')
        break
      }
      const defaultMax = targetY + (config.defaultMaxHeightAbove ?? 12)
      const maxY = parts[2] !== undefined ? Number.parseInt(parts[2], 10) : defaultMax
      if (Number.isNaN(maxY) || maxY <= targetY) {
        say('y_max debe ser mayor que y_piso.')
        break
      }
      flattenArea(targetY, maxY).catch(err => {
        console.error('[ERROR]', err)
        isWorking = false
      })
      break
    }

    case 'pausa':
    case 'stop':
      stopAllActions(false)
      break

    case 'depositar': {
      const task = beginTask('DEPOSITAR')
      depositToChests()
        .catch(err => {
          if (!task.isAborted()) console.error('[ERROR]', err)
        })
        .finally(() => task.endTask())
      break
    }

    case 'ir':
    case 'goto': {
      if (parts.length === 3) {
        const x = Number.parseFloat(parts[1])
        const z = Number.parseFloat(parts[2])
        if (Number.isNaN(x) || Number.isNaN(z)) {
          say('Uso: !ir <x> <z> o !ir <x> <y> <z>')
          break
        }
        const task = beginTask('IR')
        say(`Yendo a (${Math.floor(x)}, ${Math.floor(z)})...`)
        const goal = new goals.GoalXZ(Math.floor(x), Math.floor(z))
        gotoWithWatchdog(goal, 120000, task.myEpoch)
          .then(() => { if (!task.isAborted()) say('Llegue!') })
          .catch(err => { if (!task.isAborted()) say(`No pude llegar: ${err.message}`) })
          .finally(() => task.endTask())
      } else if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: !ir <x> <z> o !ir <x> <y> <z>')
          break
        }
        const task = beginTask('IR')
        say(`Yendo a (${Math.floor(x)}, ${Math.floor(y)}, ${Math.floor(z)})...`)
        moveNear(new Vec3(x, y, z), 2, 120000)
          .then(() => { if (!task.isAborted()) say('Llegue!') })
          .catch(err => { if (!task.isAborted()) say(`No pude llegar: ${err.message}`) })
          .finally(() => task.endTask())
      } else {
        say('Uso: !ir <x> <z> o !ir <x> <y> <z>')
      }
      break
    }

    case 'ven': {
      if (!player) {
        say('No te veo cerca.')
        break
      }
      const task = beginTask('IR')
      moveNear(player.position, 2, 60000)
        .catch(err => { if (!task.isAborted()) say(`No pude ir: ${err.message}`) })
        .finally(() => task.endTask())
      break
    }

    case 'recolectar':
    case 'juntar':
    case 'farmear': {
      const mat = parts[1]
      if (!mat) {
        say('Uso: recolectar <material> [cantidad] [radio] (ej: recolectar arena 128, recolectar madera)')
        break
      }
      const count = parts[2] ? Number.parseInt(parts[2], 10) : Infinity
      const radius = parts[3] ? Number.parseInt(parts[3], 10) : 64
      gatherMaterial(
        mat,
        Number.isNaN(count) || count <= 0 ? Infinity : count,
        Number.isNaN(radius) || radius <= 0 ? 64 : radius
      ).catch(err => {
        say(`Error en recoleccion: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'horno': {
      let fPos
      if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: horno <x> <y> <z> (o sin coords para registrar el mas cercano)')
          break
        }
        fPos = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      } else {
        const near = bot.findBlock({
          point: bot.entity.position,
          maxDistance: 8,
          matching: b => b.name === 'furnace' || b.name === 'blast_furnace' || b.name === 'smoker'
        })
        if (!near) {
          say('No hay ningun horno cerca. Usa: horno <x> <y> <z>')
          break
        }
        fPos = { x: near.position.x, y: near.position.y, z: near.position.z }
      }
      if (!config.furnaces) config.furnaces = []
      if (!config.furnaces.some(f => f.x === fPos.x && f.y === fPos.y && f.z === fPos.z)) {
        config.furnaces.push(fPos)
        saveCfg()
      }
      say(`Horno registrado (${fPos.x}, ${fPos.y}, ${fPos.z}). Total: ${config.furnaces.length}`)
      break
    }

    case 'hornos':
      say(`Hornos (${(config.furnaces || []).length}): ${(config.furnaces || []).map(f => `(${f.x},${f.y},${f.z})`).join(', ') || 'ninguno (buscara cerca)'}`)
      break

    case 'limpiarhornos':
      config.furnaces = []
      saveCfg()
      say('Lista de hornos limpiada.')
      break

    case 'cocinar':
    case 'fundir': {
      const mat = parts[1]
      if (!mat) {
        say('Uso: cocinar <material> [cantidad] (ej: cocinar arena, cocinar hierro 64)')
        break
      }
      const count = parts[2] ? Number.parseInt(parts[2], 10) : Infinity
      smeltMaterial(mat, Number.isNaN(count) || count <= 0 ? Infinity : count).catch(err => {
        say(`Error al cocinar: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'panal': {
      let hPos
      if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: panal <x> <y> <z> (o sin coords para registrar el mas cercano)')
          break
        }
        hPos = { x: Math.floor(x), y: Math.floor(y), z: Math.floor(z) }
      } else {
        const near = bot.findBlock({
          point: bot.entity.position,
          maxDistance: 8,
          matching: b => b.name === 'beehive' || b.name === 'bee_nest'
        })
        if (!near) {
          say('No hay ningun panal cerca. Usa: panal <x> <y> <z>')
          break
        }
        hPos = { x: near.position.x, y: near.position.y, z: near.position.z }
      }
      if (!config.hives) config.hives = []
      if (!config.hives.some(h => h.x === hPos.x && h.y === hPos.y && h.z === hPos.z)) {
        config.hives.push(hPos)
        saveCfg()
      }
      say(`Panal registrado (${hPos.x}, ${hPos.y}, ${hPos.z}). Total: ${config.hives.length}`)
      break
    }

    case 'panales':
      say(`Panales (${(config.hives || []).length}): ${(config.hives || []).map(h => `(${h.x},${h.y},${h.z})`).join(', ') || 'ninguno (auto-detecta en 32 bloques)'}`)
      break

    case 'limpiarpanales':
      config.hives = []
      saveCfg()
      say('Lista de panales limpiada.')
      break

    case 'miel':
    case 'cosecharmiel':
      harvestHoney().catch(err => {
        say(`Error cosechando miel: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break

    case 'minar':
    case 'stripmine': {
      const targetArg = parts[1] || 'diamante'
      let targetCount = Infinity
      let dirArg = null
      if (parts[2]) {
        const maybeNum = Number.parseInt(parts[2], 10)
        if (!Number.isNaN(maybeNum) && maybeNum > 0) {
          targetCount = maybeNum
          if (parts[3]) dirArg = parts[3]
        } else {
          dirArg = parts[2]
        }
      }
      stripMine(targetArg, targetCount, dirArg).catch(err => {
        say(`Error en mineria: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'tunel':
    case 'corredor': {
      if (parts.length < 7) {
        say('Uso: tunel <x1> <y1> <z1> <x2> <y2> <z2> [ancho] [alto]')
        break
      }
      const nums = parts.slice(1, 7).map(n => Number.parseInt(n, 10))
      if (nums.some(Number.isNaN)) {
        say('Coordenadas invalidas. Uso: tunel <x1> <y1> <z1> <x2> <y2> <z2> [ancho] [alto]')
        break
      }
      const width = parts[7] ? Math.max(1, Number.parseInt(parts[7], 10) || 1) : 1
      const height = parts[8] ? Math.max(2, Number.parseInt(parts[8], 10) || 3) : 3
      mineTunnel(nums[0], nums[1], nums[2], nums[3], nums[4], nums[5], width, height).catch(err => {
        say(`Error en tunel: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'railes':
    case 'ponerrailes': {
      if (parts.length < 7) {
        say('Uso: railes <x1> <y1> <z1> <x2> <y2> <z2> [cada_powered]')
        break
      }
      const nums = parts.slice(1, 7).map(n => Number.parseInt(n, 10))
      if (nums.some(Number.isNaN)) {
        say('Coordenadas invalidas. Uso: railes <x1> <y1> <z1> <x2> <y2> <z2> [cada_powered]')
        break
      }
      const poweredEvery = parts[7] ? Math.max(0, Number.parseInt(parts[7], 10) || 0) : 0
      placeRails(nums[0], nums[1], nums[2], nums[3], nums[4], nums[5], poweredEvery).catch(err => {
        say(`Error poniendo railes: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'lodo':
    case 'hacerlodo': {
      const count = parts[1] ? Number.parseInt(parts[1], 10) : Infinity
      makeMud(Number.isNaN(count) || count <= 0 ? Infinity : count).catch(err => {
        say(`Error haciendo lodo: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'poner':
    case 'colocar':
    case 'rellenar': {
      if (parts.length < 8) {
        say('Uso: poner <bloque> <x1> <y1> <z1> <x2> <y2> <z2> (ej: poner arena 10 64 10 20 64 10)')
        break
      }
      const blk = parts[1]
      const nums = parts.slice(2, 8).map(n => Number.parseInt(n, 10))
      if (nums.some(Number.isNaN)) {
        say('Coordenadas invalidas. Uso: poner <bloque> <x1> <y1> <z1> <x2> <y2> <z2>')
        break
      }
      fillBlocks(blk, nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]).catch(err => {
        say(`Error colocando bloques: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'plantar':
    case 'sembrar': {
      if (parts.length < 8) {
        say('Uso: plantar <cultivo> <x1> <y1> <z1> <x2> <y2> <z2> (ej: plantar caña 10 65 10 20 65 10)')
        break
      }
      const crop = parts[1]
      const nums = parts.slice(2, 8).map(n => Number.parseInt(n, 10))
      if (nums.some(Number.isNaN)) {
        say('Coordenadas invalidas. Uso: plantar <cultivo> <x1> <y1> <z1> <x2> <y2> <z2>')
        break
      }
      plantCrops(crop, nums[0], nums[1], nums[2], nums[3], nums[4], nums[5]).catch(err => {
        say(`Error plantando: ${err.message}`)
        isWorking = false
        currentTask = ''
      })
      break
    }

    case 'defensa':
    case 'autodefensa': {
      const arg = (parts[1] || '').toLowerCase()
      if (arg === 'on' || arg === '1' || arg === 'si') {
        selfDefenseEnabled = true
      } else if (arg === 'off' || arg === '0' || arg === 'no') {
        selfDefenseEnabled = false
      } else {
        selfDefenseEnabled = !selfDefenseEnabled
      }
      config.selfDefense = selfDefenseEnabled
      saveCfg()
      say(`Autodefensa inteligente: ${selfDefenseEnabled ? 'ACTIVADA' : 'DESACTIVADA'}.`)
      break
    }

    case 'replantar': {
      const arg = (parts[1] || '').toLowerCase()
      if (arg === 'on' || arg === '1' || arg === 'si') {
        autoReplantEnabled = true
      } else if (arg === 'off' || arg === '0' || arg === 'no') {
        autoReplantEnabled = false
      } else {
        autoReplantEnabled = !autoReplantEnabled
      }
      config.autoReplant = autoReplantEnabled
      saveCfg()
      say(`Auto-replantado de arboles: ${autoReplantEnabled ? 'ACTIVADO' : 'DESACTIVADO'}.`)
      break
    }

    case 'armadura':
      await equipBestArmor()
      say('Armadura y escudo equipados con lo mejor disponible.')
      break

    case 'estado': {
      const items = bot.inventory.items()
      const picks = items.filter(i => i.name.endsWith('_pickaxe')).length
      const shovels = items.filter(i => i.name.endsWith('_shovel')).length
      const axes = items.filter(i => i.name.endsWith('_axe')).length
      const armorCount = [5, 6, 7, 8].filter(s => Boolean(bot.inventory.slots[s])).length
      say(
        `Trabajando: ${isWorking ? (currentTask || 'si') : 'no'} | Defensa: ${selfDefenseEnabled ? 'ON' : 'OFF'} | Armadura: ${armorCount}/4 | ` +
        `Puntos: ${config.polygon.length} | Cofres: ${config.chests.length} | Hornos: ${(config.furnaces || []).length} | Panales: ${(config.hives || []).length} | ` +
        `Mesa: ${config.craftingTable ? `(${config.craftingTable.x},${config.craftingTable.y},${config.craftingTable.z})` : 'no'} | ` +
        `Picos: ${picks} Palas: ${shovels} Hachas: ${axes} | Espacios libres: ${bot.inventory.emptySlotCount()}`
      )
      break
    }
  }
}

bot.once('spawn', () => {
  mcData = require('minecraft-data')(bot.version)
  configureMovements()
  equipBestArmor().catch(() => {})
  say(`Conectado (MC ${bot.version}). IA activa (defensa=${selfDefenseEnabled ? 'ON' : 'OFF'}). Usa !ayuda para ver comandos.`)
})

bot.on('entityHurt', entity => {
  if (entity === bot.entity && selfDefenseEnabled && !isDefending) {
    checkAndHandleThreats(7).catch(() => {})
  }
})

bot.on('chat', (username, message) => {
  if (logChat) emitLog(`[CHAT] <${username}> ${message}`)
  if (!config.chatCommands) return
  if (username === bot.username) return
  if (config.owner && username !== config.owner) return
  if (!message.startsWith('!')) return
  handleCommand(username, message)
})

function getStatusSnapshot () {
  const items = bot.entity && bot.inventory ? bot.inventory.items() : []
  const pos = bot.entity
    ? `${Math.floor(bot.entity.position.x)},${Math.floor(bot.entity.position.y)},${Math.floor(bot.entity.position.z)}`
    : '-'
  const armorCount = bot.entity && bot.inventory
    ? [5, 6, 7, 8].filter(s => Boolean(bot.inventory.slots[s])).length
    : 0
  return {
    connected: Boolean(bot.entity),
    working: isWorking,
    defending: isDefending,
    selfDefense: selfDefenseEnabled,
    autoReplant: autoReplantEnabled,
    armor: armorCount,
    task: isDefending ? 'DEFENSA' : currentTask,
    sleepOnly: sleepOnlyMode,
    sleeping: Boolean(bot.isSleeping),
    pos,
    x: bot.entity ? bot.entity.position.x : null,
    y: bot.entity ? bot.entity.position.y : null,
    z: bot.entity ? bot.entity.position.z : null,
    food: bot.entity ? (bot.food ?? 0) : 0,
    health: bot.entity ? Math.round(bot.health ?? 0) : 0,
    picks: items.filter(i => i.name.endsWith('_pickaxe')).length,
    shovels: items.filter(i => i.name.endsWith('_shovel')).length,
    axes: items.filter(i => i.name.endsWith('_axe')).length,
    freeSlots: bot.entity && bot.inventory ? bot.inventory.emptySlotCount() : 0,
    polygonLen: config.polygon ? config.polygon.length : 0,
    chestsLen: config.chests ? config.chests.length : 0,
    hasTable: Boolean(config.craftingTable)
  }
}

let statusInterval = null
if (onStatus) {
  statusInterval = setInterval(() => onStatus(getStatusSnapshot()), 1000)
}

let reflexTick = 0
const sleepInterval = setInterval(() => {
  reflexTick++
  if (sleepOnlyMode && !bot.isSleeping) {
    trySleepIfNight().catch(() => {})
    return
  }
  if (bot.entity && !bot.isSleeping) {
    handleEnvironmentalEmergency().catch(() => {})
    if (!isWorking && !isDefending) {
      checkAndHandleThreats(5).catch(() => {})
    }
    if (reflexTick % 3 === 0 && !isDefending && !isEating) {
      equipBestArmor().catch(() => {})
    }
  }
}, 2000)

bot.on('wake', () => {
  if (sleepOnlyMode) say('Ya amanecio! Esperando la siguiente noche...')
})

bot.on('health', () => {
  if (!isWorking && (bot.food <= (config.autoEatThreshold ?? 14) || (bot.health < 16 && bot.food < 20))) {
    tryEatIfHungry().catch(() => {})
  }
})

bot.on('kicked', reason => {
  shouldStop = true
  isWorking = false
  bot.pathfinder.stop()
  emitLog(`[${tag}] [KICKED] ${typeof reason === 'string' ? reason : JSON.stringify(reason)}`)
  if (onStatus) onStatus(getStatusSnapshot())
})
bot.on('error', err => emitLog(`[${tag}] [ERROR] ${err.message}`))
bot.on('end', () => {
  shouldStop = true
  isWorking = false
  sleepOnlyMode = false
  if (statusInterval) clearInterval(statusInterval)
  clearInterval(sleepInterval)
  emitLog(`[${tag}] [END] Bot desconectado.`)
  if (onStatus) onStatus(getStatusSnapshot())
})

  return {
    bot,
    name: botName,
    tag,
    getStatusSnapshot,
    updatePeerState,
    handleCommand: (sender, text) => handleCommand(sender, text)
  }
}

module.exports = { createFlattenerBot, loadConfig, saveConfig }

if (require.main === module) {
  const cfg = loadConfig()
  const instance = createFlattenerBot({ sharedConfig: cfg })
  // Allow controlling the bot directly from the terminal too
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
  rl.on('line', line => {
    const trimmed = line.trim()
    if (!trimmed) return
    if (!instance.bot.entity) {
      console.log(`[${instance.tag}] Aun no conectado.`)
      return
    }
    instance.handleCommand(cfg.owner || null, trimmed)
  })
}
