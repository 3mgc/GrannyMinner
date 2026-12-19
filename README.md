# grannyminner

Swarm de bots de **Mineflayer** (con **GUI web** y **TUI** en terminal) para aplanar zonas irregulares y automatizar tareas en Minecraft, pensado para correr múltiples bots independientes (1 proceso Node.js por bot) coordinados por IPC y compatibles con **Minecraft 26.3** vía **ViaProxy**.

## Características
- **GUI web (`granny-gui.js` + `gui/`)**: panel en navegador (modo por defecto en `./granny.sh`) para prender/apagar bots, cambiar de servidor IP/puerto en vivo, detectar mundos LAN automáticamente, ver estado y logs en tiempo real y enviar comandos.
- **Multi-bot en procesos separados** (`granny-swarm.js` + `granny-worker.js`): cada bot corre en su propio hilo de Node.js y comparten un registro de bloques reservados (`claimedBlocks`) para que nunca piquen el mismo bloque.
- **Conexión anti-throttle**: cola global que espera a que el bot anterior termine de conectar (o salir, máx. 12 s) y respeta un cooldown de **6 s** entre conexiones para evitar kicks de `Connection throttled!` en servidores Paper/Spigot.
- **TUI en terminal** (sin dependencias extra, `--tui`): tabla de estado en vivo (`ONLINE`/`PICANDO`/`IDLE`, posición, vida, hambre, herramientas, puntos, cofres, espacios libres), logs por color e historial de comandos (↑/↓).
- **Zonas irregulares (polígonos):** pica únicamente dentro del contorno definido, de arriba hacia abajo, con giro suave de cabeza y chequeo de línea de visión (`canSeeBlock` + raycast).
- **Gestión de cofres:** vacía el inventario cuando se llena (conservando herramientas, comida y antorchas).
- **Supervivencia:**
  - Auto-comida (y busca comida en los cofres si se queda sin).
  - Selección automática de herramienta (`_pickaxe`, `_shovel`, `_axe`) priorizando material y encantamientos.
  - Auto-crafteo de herramientas de hierro sacando `iron_ingot` y `stick` de los cofres y yendo a la mesa de crafteo.
  - Guardar spawn dando clic a una cama (`cama [x y z]`).
- **Control 100% desde terminal:** `silentChat: true` y `chatCommands: false` por defecto (no escribe ni obedece comandos del chat del juego), con lectura de `[CHAT]` y envío manual con `decir <mensaje>`.
- **Compatibilidad MC 26.3:** incluye el fix de `tick_end` en `granny-bot.js` y el parche automático de `prismarine-block` (`patch-prismarine.js`) para el error `enchantments is not iterable`.

## Requisitos
- **Node.js** (probado en v20+; v22 recomendado por Mineflayer)
- **Java** (para ejecutar ViaProxy)
- [ViaProxy](https://github.com/ViaVersion/ViaProxy/releases) (`ViaProxy-3.5.0.jar`)

## Instalación
1. Clona el repo e instala dependencias:
   ```bash
   git clone https://github.com/3mgc/GrannyMinner.git
   cd GrannyMinner
   npm install
   # o con Yarn en Node 20:
   yarn install --ignore-engines
   ```
   *(El script `postinstall` aplica automáticamente el parche a `prismarine-block`.)*
2. Copia la configuración de ejemplo:
   ```bash
   cp config.example.json config.json
   ```
   Edita `config.json` con tus preferencias.

## Nombres de los bots (cómo cambiarlos)
Por defecto se usan 4 bots: `GrannyDestroyer`, `GrannyDigger`, `GrannyKisser` y `GrannyHugger`.

Para cambiar sus nombres (o agregar/quitar bots), edita el arreglo `botNames` (y opcionalmente `username` para el modo de un solo bot) en tu archivo **`config.json`**:
```json
{
  "username": "GrannyDestroyer",
  "botNames": [
    "GrannyDestroyer",
    "GrannyDigger",
    "GrannyKisser",
    "GrannyHugger"
  ]
}
```
> Si todavía no tienes `config.json`, cópialo desde `config.example.json`. Este archivo está en `.gitignore`, así que tus nombres personalizados no se subirán a GitHub. Reinicia la GUI/TUI después de guardar para que tome los nuevos nombres.
*(Los nombres por defecto de respaldo también están definidos en `DEFAULT_NAMES` dentro de `granny-gui.js` y `granny-swarm.js`, pero no necesitas tocar el código si los defines en `config.json`.)*
3. Descarga `ViaProxy-3.5.0.jar` desde los releases de `ViaVersion/ViaProxy` y guárdalo en:
   ```text
   viaproxy/ViaProxy-3.5.0.jar
   ```

## Uso
### Linux / macOS
```bash
# Modo GUI web (por defecto; permite cambiar IP/Puerto o elegir mundo LAN desde el panel)
./granny.sh
./granny.sh -s <ip> -p <puerto>

# Modo clásico TUI en terminal
./granny.sh --tui <ip> <puerto>
```
### Windows (CMD / PowerShell / terminal de VS Code)
```cmd
granny.bat <ip> <puerto>
```
En la GUI puedes elegir qué bots prender individualmente o iniciar todos (por defecto hasta 4: `GrannyDestroyer`, `GrannyDigger`, `GrannyKisser`, `GrannyHugger`). En modo `--tui` te pregunta cuántos y cuáles bots levantar.

> **Nota sobre servidores con `connection-throttle`:** tanto la GUI como la TUI escalonan automáticamente las conexiones (esperan a que conecte el bot anterior + 6 s de cooldown) para que el servidor no desconecte al segundo bot por `Connection throttled!`.

## Comandos en la TUI
### Globales (van a todos los bots)
- `ir <x> <z>` / `ir <x> <y> <z>` — camina a esas coordenadas.
- `punto <x> <z>` — agrega una esquina del polígono irregular.
- `ordenar` — ordena los puntos si quedaron cruzados en X.
- `limpiar` — borra el polígono.
- `cofre <x> <y> <z>` / `cofres` / `limpiarcofres` — registra, lista o borra cofres.
- `mesa <x> <y> <z>` / `limpiarmesa` — registra o borra la mesa de crafteo.
- `craftear <pico|pala|hacha>` — craftea una herramienta de hierro manualmente.
- `cama <x> <y> <z>` — da clic derecho en la cama para guardar spawn.
- `escanear <y_piso> [y_max]` — cuenta bloques por capa dentro del polígono.
- `aplanar <y_piso> [y_max]` — aplana de arriba hacia abajo (`y_max` hasta `y_piso + 1`).
- `recolectar <material> [cantidad] [radio]` — recolecta cualquier material (`arena`, `madera`, `roble`, `piedra`, `hierro`, `oro`, `diamante`, `netherita`, o cualquier ID de Minecraft).
- `minar <diamante|netherita|oro> [cantidad] [n|s|e|o]` — strip-mining inteligente (túnel 1×2 con evasión de lava, puentes en huecos, antorchas en Overworld, validación estricta de tier de pico, armadura de oro y protección anti-Piglin en el Nether).
- `horno [x y z]` / `hornos` / `limpiarhornos` — registra, lista o borra hornos (si no hay registrados, busca cerca).
- `cocinar <material> [cantidad]` — funde materiales en hornos usando combustible de inventario/cofres (ej: `cocinar arena` -> cristal).
- `panal [x y z]` / `panales` / `limpiarpanales` — registra, lista o borra panales/colmenas (si no hay registrados, auto-detecta en 32 bloques).
- `miel` — cosecha miel de panales con `honey_level=5` usando botellas de cristal (o craftea botellas con cristal) y craftea `honey_block`.
- `lodo [cantidad]` — llena botellas de agua en un bloque de agua cercano, convierte `dirt` en `mud` (o coloca tierra de cofres), pica el lodo y lo guarda en cofres.
- `poner <bloque> <x1> <y1> <z1> <x2> <y2> <z2>` — coloca bloques en línea o caja (ej: `poner arena ...`, `poner vidrio ...`).
- `plantar <cultivo> <x1> <y1> <z1> <x2> <y2> <z2>` — planta cultivos como `caña` (`sugar_cane`) sobre arena/tierra en una línea o zona.
- `tunel <x1> <y1> <z1> <x2> <y2> <z2> [ancho] [alto]` — mina un túnel/corredor recto o en pendiente para raíles.
- `railes <x1> <y1> <z1> <x2> <y2> <z2> [cada_powered]` — coloca `rail` (y `powered_rail` cada N bloques) a lo largo de la ruta.
- `depositar` — vacía el inventario en los cofres.
- `decir <mensaje>` — envía un mensaje al chat del juego como el bot.
- `pausa` — detiene la tarea actual.
- `estado` — muestra estado, puntos, cofres, mesa, herramientas y espacios libres.
- `bots` — lista los bots activos.
- `exit` / `quit` / `Ctrl+C` — cierra todos los bots y ViaProxy.

### Para un bot específico
Puedes añadir el número al final del comando **o** al principio:
- `punto3 100 200` o `3 punto 100 200`
- `aplanar2 64 75` o `2 aplanar 64 75`
- `ir4 120 64 200` o `4 ir 120 64 200`
- `pausa1` o `1 pausa`
- `decir2 hola` o `2 decir hola`
