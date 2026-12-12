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
bot._client.write = (name, params) => {
  const res = origWrite(name, params)
  if (name === 'position' || name === 'position_look' || name === 'look' || name === 'flying') {
    origWrite('tick_end', {})
  }
  return res
}

let isWorking = false
let isEating = false
let shouldStop = false
let sleepOnlyMode = false
let isTryingToSleep = false
let sleepCooldownUntil = 0
let mcData = null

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

function preferredToolSuffix (block) {
  const mat = (block.material || '').toLowerCase()
  const name = (block.name || '').toLowerCase()

  if (mat.includes('mineable/pickaxe') || mat.includes('rock') || mat.includes('stone') || mat.includes('metal') ||
      /stone|cobble|deepslate|granite|diorite|andesite|ore|brick|obsidian|terracotta|concrete|sandstone|netherrack|basalt|blackstone|tuff|calcite|prismarine|quartz|purpur|end_stone|iron_block|gold_block|copper/.test(name)) {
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

function scoreTool (item) {
  const tier = item.name.split('_')[0]
  let score = (TOOL_TIER_SCORE[tier] ?? 0) * 10
  if (Array.isArray(item.enchants)) {
    score += item.enchants.length
  }
  return score
}

const CRAFT_RECIPES = {
  _pickaxe: { name: 'iron_pickaxe', iron_ingot: 3, stick: 2 },
  _shovel: { name: 'iron_shovel', iron_ingot: 1, stick: 2 },
  _axe: { name: 'iron_axe', iron_ingot: 3, stick: 2 }
}

const craftCooldownUntil = {}

function countInventoryItem (itemName) {
  return bot.inventory.items()
    .filter(i => i.name === itemName)
    .reduce((sum, i) => sum + i.count, 0)
}

async function withdrawFromChests (needed) {
  // needed: { iron_ingot: N, stick: M }
  for (const c of (config.chests || [])) {
    const stillNeedIron = Math.max(0, (needed.iron_ingot || 0) - countInventoryItem('iron_ingot'))
    const stillNeedSticks = Math.max(0, (needed.stick || 0) - countInventoryItem('stick'))
    if (stillNeedIron === 0 && stillNeedSticks === 0) return true

    const chestPos = new Vec3(c.x, c.y, c.z)
    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) continue

      const chest = await bot.openContainer(chestBlock)
      const items = chest.containerItems()

      for (const reqName of ['iron_ingot', 'stick']) {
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
            console.log(`[CRAFT] No pude sacar ${reqName} de (${c.x},${c.y},${c.z}): ${err.message}`)
            break
          }
        }
      }

      chest.close()
    } catch (err) {
      console.log(`[CRAFT] Error revisando cofre (${c.x},${c.y},${c.z}): ${err.message}`)
    }
  }

  return (
    countInventoryItem('iron_ingot') >= (needed.iron_ingot || 0) &&
    countInventoryItem('stick') >= (needed.stick || 0)
  )
}

async function craftIronToolIfNeeded (suffix, force = false) {
  const spec = CRAFT_RECIPES[suffix]
  if (!spec || !mcData) return false

  if (!config.craftingTable) {
    if (force) say('No hay mesa de crafteo registrada. Usa: mesa <x> <y> <z>')
    return false
  }

  const now = Date.now()
  if (!force && craftCooldownUntil[suffix] && now < craftCooldownUntil[suffix]) {
    return false
  }

  const needed = { iron_ingot: spec.iron_ingot, stick: spec.stick }
  const hasMaterials =
    countInventoryItem('iron_ingot') >= needed.iron_ingot &&
    countInventoryItem('stick') >= needed.stick

  if (!hasMaterials) {
    say(`Sin ${spec.name}. Buscando hierro y palos en los cofres...`)
    const ok = await withdrawFromChests(needed)
    if (!ok) {
      craftCooldownUntil[suffix] = Date.now() + 60000
      say(`No encontre suficiente hierro (${needed.iron_ingot}) o palos (${needed.stick}) para ${spec.name}.`)
      return false
    }
  }

  const tablePos = new Vec3(config.craftingTable.x, config.craftingTable.y, config.craftingTable.z)
  try {
    if (bot.entity.position.distanceTo(tablePos) > 4) {
      await moveNear(tablePos, 3, 60000)
    }
    let tableBlock = bot.blockAt(tablePos)
    if (!tableBlock || tableBlock.name !== 'crafting_table') {
      const seenName = tableBlock ? tableBlock.name : 'null'
      const nearby = bot.findBlock({
        point: tablePos,
        maxDistance: 4,
        matching: b => b.name === 'crafting_table'
      })
      if (nearby) {
        tableBlock = nearby
        say(`En (${tablePos.x},${tablePos.y},${tablePos.z}) vi "${seenName}", usando mesa cercana en (${nearby.position.x},${nearby.position.y},${nearby.position.z}).`)
      } else {
        craftCooldownUntil[suffix] = Date.now() + 60000
        say(`No hay mesa de crafteo en (${tablePos.x}, ${tablePos.y}, ${tablePos.z}) (veo "${seenName}").`)
        return false
      }
    }

    const itemInfo = mcData.itemsByName[spec.name]
    if (!itemInfo) {
      say(`No encontre la receta para ${spec.name} en MC ${bot.version}.`)
      return false
    }

    const recipes = bot.recipesFor(itemInfo.id, null, 1, tableBlock)
    if (!recipes || recipes.length === 0) {
      craftCooldownUntil[suffix] = Date.now() + 60000
      say(`No pude obtener receta de ${spec.name} (verifica hierro y palos en inventario).`)
      return false
    }

    await bot.lookAt(tablePos.offset(0.5, 0.5, 0.5), false)
    await bot.craft(recipes[0], 1, tableBlock)
    delete craftCooldownUntil[suffix]
    say(`Craftee ${spec.name}!`)
    return true
  } catch (err) {
    craftCooldownUntil[suffix] = Date.now() + 60000
    say(`Error al craftear ${spec.name}: ${err.message}`)
    return false
  }
}

async function equipBestToolForBlock (block) {
  const suffix = preferredToolSuffix(block)
  if (suffix) {
    let matching = bot.inventory.items()
      .filter(i => i.name.endsWith(suffix))
      .sort((a, b) => scoreTool(b) - scoreTool(a))

    if (matching.length === 0 && CRAFT_RECIPES[suffix]) {
      const crafted = await craftIronToolIfNeeded(suffix, false)
      if (crafted) {
        matching = bot.inventory.items()
          .filter(i => i.name.endsWith(suffix))
          .sort((a, b) => scoreTool(b) - scoreTool(a))
      }
    }

    if (matching.length > 0) {
      const best = matching[0]
      if (!bot.heldItem || bot.heldItem.slot !== best.slot) {
        await bot.equip(best, 'hand')
      }
      return
    }
  }

  try {
    await bot.tool.equipForBlock(block, { requireHarvest: false })
  } catch (err) {
    console.log(`[TOOL] Error en equipForBlock(${block.name}): ${err.message}`)
  }
}

let foodCooldownUntil = 0

async function withdrawFoodFromChests (foodsByName, maxCount = 16) {
  if (!config.chests || config.chests.length === 0) return false

  for (const c of config.chests) {
    const chestPos = new Vec3(c.x, c.y, c.z)
    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) continue

      const chest = await bot.openContainer(chestBlock)
      const foodStacks = chest.containerItems()
        .filter(item => foodsByName[item.name] && !BANNED_FOODS.has(item.name))
        .sort((a, b) => (foodsByName[b.name].foodPoints || 0) - (foodsByName[a.name].foodPoints || 0))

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

async function tryEatIfHungry () {
  if (isEating || !mcData || !bot.entity) return
  const threshold = config.autoEatThreshold ?? 14
  if (bot.food > threshold) return

  const foodsByName = mcData.foodsByName || {}
  const findFood = () => bot.inventory.items()
    .filter(item => foodsByName[item.name] && !BANNED_FOODS.has(item.name))
    .sort((a, b) => (foodsByName[b.name].foodPoints || 0) - (foodsByName[a.name].foodPoints || 0))[0]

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
    console.log(`[${tag}] [COMIDA] Comi ${foodItem.name} (hambre: ${bot.food}/20)`)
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

function isKeepItem (item) {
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

function configureMovements () {
  const movements = new Movements(bot, mcData)
  movements.canDig = false
  movements.allow1by1towers = false
  movements.maxDropDown = 4
  bot.pathfinder.setMovements(movements)
}

async function moveNear (pos, range = 3, timeoutMs = 15000) {
  const goal = new goals.GoalNear(pos.x, pos.y, pos.z, range)
  const movePromise = bot.pathfinder.goto(goal)
  const timeoutPromise = new Promise((_, reject) =>
    setTimeout(() => {
      bot.pathfinder.stop()
      reject(new Error('Tiempo agotado al caminar'))
    }, timeoutMs)
  )
  await Promise.race([movePromise, timeoutPromise])
}

async function depositToChests () {
  if (!config.chests || config.chests.length === 0) {
    say('No hay cofres registrados. Usa !cofre cerca de un cofre.')
    return false
  }

  const itemsToStore = bot.inventory.items().filter(item => !isKeepItem(item))
  if (itemsToStore.length === 0) {
    return true
  }

  say(`Yendo a guardar ${itemsToStore.length} stack(s) en cofres...`)

  for (const c of config.chests) {
    if (shouldStop) return false
    const chestPos = new Vec3(c.x, c.y, c.z)

    try {
      if (bot.entity.position.distanceTo(chestPos) > 4) {
        await moveNear(chestPos, 3, 60000)
      }
      const chestBlock = bot.blockAt(chestPos)
      if (!chestBlock || (!chestBlock.name.includes('chest') && chestBlock.name !== 'barrel')) {
        console.log(`[COFRE] No hay cofre/barril en (${c.x},${c.y},${c.z})`)
        continue
      }

      const chest = await bot.openContainer(chestBlock)
      const currentItems = bot.inventory.items().filter(item => !isKeepItem(item))

      for (const item of currentItems) {
        if (shouldStop) break
        try {
          await chest.deposit(item.type, null, item.count)
        } catch (err) {
          console.log(`[COFRE] No cupo ${item.name} en (${c.x},${c.y},${c.z}): ${err.message}`)
          if (/full|space|destination/i.test(err.message)) break
        }
      }
      chest.close()

      const remaining = bot.inventory.items().filter(item => !isKeepItem(item))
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

  const left = bot.inventory.items().filter(item => !isKeepItem(item))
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

async function flattenArea (targetY, maxY) {
  if (isWorking) {
    say('Ya estoy trabajando. Usa !pausa primero.')
    return
  }
  if (!config.polygon || config.polygon.length < 3) {
    say('Necesito al menos 3 puntos para la zona. Usa !punto.')
    return
  }

  if (isSelfIntersecting(config.polygon)) {
    say('Ojo: tus puntos se cruzan (forma de X). Uso !ordenar para arreglarlo automaticamente...')
    config.polygon = sortPolygonAroundCenter(config.polygon)
    saveCfg()
  }

  isWorking = true
  shouldStop = false
  const bounds = getPolygonBounds(config.polygon)
  let dugCount = 0

  say(`Aplanando de Y=${maxY} hasta Y=${targetY + 1} (${config.polygon.length} vertices)...`)

  try {
    for (let y = maxY; y > targetY; y--) {
      if (shouldStop) break
      const pending = collectLayerBlocks(y, config.polygon, bounds)
      if (pending.length === 0) continue

      say(`Capa Y=${y}: ${pending.length} bloque(s) por picar.`)
      const skipped = new Set()

      while (!shouldStop) {
        // Find nearest remaining block in this layer
        const botPos = bot.entity.position
        let bestIdx = -1
        let bestDist = Infinity

        for (let i = 0; i < pending.length; i++) {
          const p = pending[i]
          const key = `${p.x},${p.y},${p.z}`
          if (skipped.has(key) || claimedBlocks.has(key)) continue
          const d = botPos.distanceSquared(p)
          if (d < bestDist) {
            bestDist = d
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

        const block = bot.blockAt(pos)
        if (!block || SKIP_BLOCKS.has(block.name) || !block.diggable) {
          releaseBlock(claimKey)
          continue
        }

        await tryEatIfHungry()

        if (bot.inventory.emptySlotCount() <= (config.minFreeSlots ?? 3)) {
          const ok = await depositToChests()
          if (!ok && config.chests.length > 0) {
            say('Pausando porque no pude guardar los bloques.')
            shouldStop = true
            break
          }
        }

        try {
          if (bot.entity.position.distanceTo(pos) > 3.6) {
            await moveNear(pos, 2, 30000)
          }

          let targetBlock = bot.blockAt(pos)
          if (!targetBlock || SKIP_BLOCKS.has(targetBlock.name)) continue

          // Ensure line of sight so the bot never digs through solid blocks
          if (!bot.canSeeBlock(targetBlock)) {
            await moveNear(pos, 1, 15000).catch(() => {})
            targetBlock = bot.blockAt(pos)
            if (!targetBlock || SKIP_BLOCKS.has(targetBlock.name)) continue
          }

          let blockToDig = targetBlock
          if (!bot.canSeeBlock(targetBlock)) {
            const eye = bot.entity.position.offset(0, bot.entity.eyeHeight || 1.62, 0)
            const center = targetBlock.position.offset(0.5, 0.5, 0.5)
            const dir = center.minus(eye).normalize()
            const hit = bot.world.raycast(eye, dir, eye.distanceTo(center) + 1)

            if (
              hit &&
              hit.position &&
              !hit.position.equals(targetBlock.position) &&
              hit.position.y > targetY &&
              pointInPolygon(hit.position.x + 0.5, hit.position.z + 0.5, config.polygon) &&
              !SKIP_BLOCKS.has(hit.name) &&
              hit.diggable
            ) {
              // Break the blocking block first and re-queue the original target
              blockToDig = hit
              pending.push(pos)
            } else {
              console.log(`[LOS] Saltando (${pos.x},${pos.y},${pos.z}): bloque tapado`)
              skipped.add(`${pos.x},${pos.y},${pos.z}`)
              continue
            }
          }

          try {
            await equipBestToolForBlock(blockToDig)
          } catch (err) {
            console.log(`[TOOL] No pude equipar herramienta para ${blockToDig.name}: ${err.message}`)
          }

          // Smooth head turn and brief pause between blocks
          await bot.lookAt(blockToDig.position.offset(0.5, 0.5, 0.5), false)
          await bot.dig(blockToDig, true)
          dugCount++
          await new Promise(r => setTimeout(r, 150))
        } catch (err) {
          emitLog(`[${tag}] [DIG] Saltando (${pos.x},${pos.y},${pos.z}): ${err.message}`)
          skipped.add(`${pos.x},${pos.y},${pos.z}`)
        } finally {
          releaseBlock(claimKey)
        }
      }
    }

    if (shouldStop) {
      say(`Pausado. Bloques picados: ${dugCount}.`)
    } else {
      await depositToChests()
      say(`Listo! Zona aplanada hasta Y=${targetY}. Bloques picados: ${dugCount}.`)
    }
  } finally {
    isWorking = false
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
      say('Comandos: ir <x> [y] <z>, ven, punto [x z], ordenar, escanear <y_piso> [y_max], limpiar, cofre [x y z], cofres, limpiarcofres, mesa [x y z], limpiarmesa, craftear <pico|pala|hacha>, cama [x y z], decir <mensaje>, aplanar <y_piso> [y_max], pausa, depositar, estado')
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

      // Switch to sleep-only mode: stop flattening
      shouldStop = true
      bot.pathfinder.stop()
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
      shouldStop = true
      sleepOnlyMode = false
      bot.pathfinder.stop()
      say('Deteniendo...')
      break

    case 'depositar':
      if (isWorking) {
        say('Pausa el bot primero con !pausa.')
        break
      }
      depositToChests().catch(err => console.error('[ERROR]', err))
      break

    case 'ir':
    case 'goto': {
      if (isWorking) {
        say('Pausa el bot primero con !pausa.')
        break
      }
      if (parts.length === 3) {
        const x = Number.parseFloat(parts[1])
        const z = Number.parseFloat(parts[2])
        if (Number.isNaN(x) || Number.isNaN(z)) {
          say('Uso: !ir <x> <z> o !ir <x> <y> <z>')
          break
        }
        say(`Yendo a (${Math.floor(x)}, ${Math.floor(z)})...`)
        const goal = new goals.GoalXZ(Math.floor(x), Math.floor(z))
        bot.pathfinder.goto(goal)
          .then(() => say('Llegue!'))
          .catch(err => say(`No pude llegar: ${err.message}`))
      } else if (parts.length >= 4) {
        const x = Number.parseFloat(parts[1])
        const y = Number.parseFloat(parts[2])
        const z = Number.parseFloat(parts[3])
        if (Number.isNaN(x) || Number.isNaN(y) || Number.isNaN(z)) {
          say('Uso: !ir <x> <z> o !ir <x> <y> <z>')
          break
        }
        say(`Yendo a (${Math.floor(x)}, ${Math.floor(y)}, ${Math.floor(z)})...`)
        moveNear(new Vec3(x, y, z), 2, 120000)
          .then(() => say('Llegue!'))
          .catch(err => say(`No pude llegar: ${err.message}`))
      } else {
        say('Uso: !ir <x> <z> o !ir <x> <y> <z>')
      }
      break
    }

    case 'ven':
      if (!player) {
        say('No te veo cerca.')
        break
      }
      moveNear(player.position, 2, 60000).catch(err => say(`No pude ir: ${err.message}`))
      break

    case 'estado': {
      const items = bot.inventory.items()
      const picks = items.filter(i => i.name.endsWith('_pickaxe')).length
      const shovels = items.filter(i => i.name.endsWith('_shovel')).length
      const axes = items.filter(i => i.name.endsWith('_axe')).length
      say(
        `Trabajando: ${isWorking ? 'si' : 'no'} | Puntos: ${config.polygon.length} | ` +
        `Cofres: ${config.chests.length} | Mesa: ${config.craftingTable ? `(${config.craftingTable.x},${config.craftingTable.y},${config.craftingTable.z})` : 'no'} | ` +
        `Picos: ${picks} Palas: ${shovels} Hachas: ${axes} | Espacios libres: ${bot.inventory.emptySlotCount()}`
      )
      break
    }
  }
}

bot.once('spawn', () => {
  mcData = require('minecraft-data')(bot.version)
  configureMovements()
  say(`Conectado (MC ${bot.version}). Usa !ayuda para ver comandos.`)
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
  return {
    connected: Boolean(bot.entity),
    working: isWorking,
    sleepOnly: sleepOnlyMode,
    sleeping: Boolean(bot.isSleeping),
    pos,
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

const sleepInterval = setInterval(() => {
  if (sleepOnlyMode && !bot.isSleeping) {
    trySleepIfNight().catch(() => {})
  }
}, 2000)

bot.on('wake', () => {
  if (sleepOnlyMode) say('Ya amanecio! Esperando la siguiente noche...')
})

bot.on('health', () => {
  if (!isWorking && bot.food <= (config.autoEatThreshold ?? 14)) {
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
