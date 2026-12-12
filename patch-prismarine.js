const fs = require('fs')
const path = require('path')

const file = path.join(__dirname, 'node_modules', 'prismarine-block', 'index.js')
if (!fs.existsSync(file)) process.exit(0)

const src = fs.readFileSync(file, 'utf8')
const needle = '    for (const enchInfo of enchantments) {'
if (src.includes('if (!Array.isArray(enchantments))')) {
  console.log('prismarine-block ya estaba parcheado.')
  process.exit(0)
}
if (!src.includes(needle)) {
  console.log('No se encontro la linea esperada en prismarine-block.')
  process.exit(0)
}
const patched = src.replace(
  needle,
  '    if (!Array.isArray(enchantments)) {\n      return 0\n    }\n' + needle
)
fs.writeFileSync(file, patched, 'utf8')
console.log('Parche aplicado a prismarine-block.')
