# IT Mission Control

Vista espacial para Herdr: cada sesión de agente es un cohete, cada proyecto un planeta
y la Tierra es la base. Incluye el panel **Code** (árbol del proyecto, visor de solo
lectura y cambios de Git con diferencias) y una selección compartida con la barra
lateral, las pestañas y la terminal.

## Dónde vive

Herdr carga los archivos instalados en `~/.config/herdr-app/`. Esta carpeta guarda una
copia de trabajo versionable:

| Aquí | Instalado en |
|---|---|
| `herdr/mods/mission-control/` | `~/.config/herdr-app/mods/mission-control/` |
| `herdr/mods/mc-tabs/` | `~/.config/herdr-app/mods/mc-tabs/` |
| `herdr/mods/mc-files/` | `~/.config/herdr-app/mods/mc-files/` |
| `herdr/layouts/my-mission-control.*` | `~/.config/herdr-app/layouts/` |

## Instalar o actualizar desde aquí

```powershell
$h = "$HOME\.config\herdr-app"
Copy-Item .\herdr\mods\* "$h\mods\" -Recurse -Force
Copy-Item .\herdr\layouts\* "$h\layouts\" -Force
herdr-app check "$h\mods\mission-control"
herdr-app do layout.switch '{"name":"my-mission-control"}'
```

## Módulos

- `adapter.js`: sesiones (agents, terminals, panes) y proyecto de cada carpeta (repo, rama, worktree).
- `selection.js`: la única selección compartida.
- `map.js`: el mapa espacial.
- `code.js` + `git.js`: panel Code; todas las consultas de Git son de solo lectura. Arriba muestra los
  **proyectos recientes**: si el agente sigue abierto, un clic lleva a su terminal; si no, abre una pestaña que
  retoma la última conversación de Claude Code de ese proyecto (`claude --resume <sesión>`).
- `recent.js`: historial de proyectos recientes (shared `mission.recent`, máx. 12, lo actualiza la barra) y la
  búsqueda de la sesión de Claude Code de cada terminal.
- `detail.js`: misión y actividad de la sesión seleccionada.
- `bar.js`: Espacio / Terminal / Git / Costes, resumen de selección, Code y animaciones.
- `costs.js`: vista Costes. Muestra una ficha por agente, agrupada por proyecto, con su coste y su rendimiento. Lee las
  transcripciones locales de Claude Code (`~/.claude/sessions/<pid>.json` → `~/.claude/projects/…/<sessionId>.jsonl`)
  y calcula el coste a precio de lista de la API.

## Files (`mc-files`)

Copia adaptada del panel Files de Herdr. Comparte el panel derecho con Code (pila `side-body` dentro de
`code-panel`); los botones Code y Files de la barra superior alternan entre los dos. Empieza en la carpeta de la
sesión seleccionada (el proyecto asignado o la carpeta de su terminal). **↑ Subir** va a la carpeta superior,
**Inicio** a tu carpeta personal, **Sesión** vuelve a la de la sesión, **→** en una carpeta entra en ella y
**Terminal aquí** abre una pestaña con una terminal en la carpeta mostrada. Las vistas previas son de solo lectura.

## Comandos (para `keys.json`)

`mc-tabs.code` y `mc-tabs.files` muestran u ocultan esos paneles.

`mission-control.project`, `mission-control.changes`, `mission-control.follow`,
`mission-control.next`, `mission-control.assign:<carpeta>` (asigna la carpeta a la
sesión seleccionada; `mission-control.assign:` sin carpeta quita la asignación).
