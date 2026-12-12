# grannyminner

Swarm de bots de **Mineflayer** (con **TUI** en terminal) para aplanar zonas irregulares en Minecraft, pensado para correr múltiples bots independientes (1 proceso Node.js por bot) coordinados por IPC y compatibles con **Minecraft 26.3** vía **ViaProxy**.

## Características
- **Multi-bot en procesos separados** (`granny-swarm.js` + `granny-worker.js`): cada bot corre en su propio hilo de Node.js y comparten un registro de bloques reservados (`claimedBlocks`) para que nunca piquen el mismo bloque.
- **TUI en terminal** (sin dependencias extra): tabla de estado en vivo (`ONLINE`/`PICANDO`/`IDLE`, posición, vida, hambre, herramientas, puntos, cofres, espacios libres), logs por color e historial de comandos (↑/↓).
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
   git clone https://github.com/<tu-usuario>/grannyminner.git
   cd grannyminner
   npm install
   # o con Yarn en Node 20:
   yarn install --ignore-engines
   ```
   *(El script `postinstall` aplica automáticamente el parche a `prismarine-block`.)*
2. Copia la configuración de ejemplo:
   ```bash
   cp config.example.json config.json
   ```
   Edita `config.json` con tus `botNames` y preferencias.
3. Descarga `ViaProxy-3.5.0.jar` desde los releases de `ViaVersion/ViaProxy` y guárdalo en:
   ```text
   viaproxy/ViaProxy-3.5.0.jar
   ```

## Uso
### Linux / macOS
```bash
./granny.sh <ip> <puerto>
```
### Windows (CMD / PowerShell / terminal de VS Code)
```cmd
granny.bat <ip> <puerto>
```
Al iniciar te pregunta cuántos bots quieres levantar (por defecto hasta 4: `GrannyDestroyer`, `GrannyDigger`, `GrannyKisser`, `GrannyHugger`).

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
