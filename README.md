# starblast-logger

Chrome extension that injects into [starblast.io](https://starblast.io), reads
the live in-memory game state, and logs — for **you and every enemy ship** —
position, velocity, and each ship's weapon projectile **speed and damage**.
Weapon stats are read live off each ship, so it works for **custom/modded
ships** too, not just the default fleet.

## What it logs

Every ~100 ms it snapshots (see `sample.json` for the full schema):

- **self / enemies** — `id`, `name`, position (`x`, `y`), velocity
  (`vx`, `vy`), `angle`, `alive`, `hue`, `shipType`/`shipName`/`shipLevel`,
  and a `weapons[]` list with each laser's **actual** `damage`/`speed` (at that
  ship's exact upgrade level) plus the `[base, fullyUpgraded]` `damageRange`/
  `speedRange`, `bullets`, and `rate`.
- **self.secondaryWeapons** — your equipped rockets/mines/pods (speed, damage,
  ammo). Only ever available for yourself — the server never sends enemy
  secondary loadouts.
- **projectiles** — every laser / rocket / mine currently in flight, with its
  exact `speed`, `damage`, position, velocity, and the `ownerId` of the ship
  that fired it (matches `self.id` / `enemies[].id`). This is ground-truth
  per-shot data for everyone on screen.

Velocity is read directly from the network state (`IOllO`/`OIOl1`) — starblast
transmits it, so no position-differencing is needed.

## Install

1. Open `chrome://extensions`
2. Enable **Developer mode**
3. Click **Load unpacked** and select this folder
4. Open starblast.io and join a game. Click the toolbar icon to export the log
   as JSON.

## Architecture

Four layers, wired up by `manifest.json`:

| File | World | Role |
| --- | --- | --- |
| `mangled.js` | MAIN | Dictionary mapping semantic names (`entity.vx`, `game.local`, `world.shipById`, …) to the bundle's current mangled identifiers, plus static weapon/ship catalogs used only as fallback. Auto-generated. |
| `inject.js` | MAIN | All logic. Captures the game, walks the object graph, builds samples. Reads every mangled name through `window.__STARBLAST_MANGLED__`. |
| `content.js` | Isolated | Bridges `window.postMessage` from inject.js to the service worker. |
| `background.js` | Service worker | Buffers samples, drives the toolbar badge, handles JSON export (click the icon). |

`mangled.js` runs before `inject.js` in the same content-script entry, so the
dictionary is on `window` by the time inject.js reads it.

## How inject.js finds the game

starblast keeps its game object in a module-private `var`, unreachable from
`window`. inject.js installs an `Object.prototype` setter trap on the readable
`aliens` field — the entities container (`world`) assigns `this.aliens = []`
last of its entity arrays in its constructor, so when the trap fires, the
object already has `ships`/`lasers`/`projectiles`/`stations` arrays and a shape
check confirms it's the world. From the world, inject.js walks to the game
(`world.<game>`), the local player (`game.<local>`), the id-indexed ship map
(`world.<shipById>`), and the name registry — using the mangled names, each
with a shape-based fallback.

## Why weapon stats survive custom ships

Rather than trust a static table, inject.js reads each ship's weapons **live**:

- `ship.type` is the ship-type def the game itself resolved for that ship from
  the per-mode registry — the same registry **mods populate with custom
  ships**. It carries `lasers[]` with `[base, fullyUpgraded]` damage/speed
  ranges.
- `ship.instance.lasers[i]` holds the **actual current** `damage`/`speed`,
  recomputed by the game (`ShipInstance.updateParameters`) from the ship's exact
  upgrade level via `min*(1-i) + max*i`, `i = level / shipLevel`.

Both hang off every ship (yours and enemies') under readable field names, so a
custom ship with a code the default game never had still logs correct weapon
stats. The static `weaponTypes`/`shipTypes` catalogs in `mangled.js` are only a
fallback for the brief window before a ship's live def/instance is populated.

## Updating when starblast redeploys

starblast re-mangles its bundle on every deploy: a handful of fields we depend
on (velocity `IOllO`/`OIOl1`, the object-graph links `l0000`/`I0Il1`/`O0I0I`/…)
get new opaque names. When that happens, regenerate `mangled.js`:

```sh
pip install jsbeautifier          # one-time
python extract_starblast_js.py    # dumps + beautifies the page's JS into starblast_dump/
python derive_mangled.py          # re-derives mangled.js from the dump
# reload the extension in chrome://extensions
```

`derive_mangled.py` never pins to mangled names; it anchors every entry on
*stable readable patterns* starblast keeps un-mangled — the `getFloat32`
x/y/vx/vy network-read run, the readable class names it constructs
(`new Scene`, `new Weapons`, `new Names`), the entity-array field names
(`ships`, `lasers`, `projectiles`, `aliens`, `stations`), and the `.status.x`
access shape. If any anchor stops matching, the script aborts naming the entry
that broke — that's the signal a regex needs a new fallback. It prints an
old → new diff and writes `mangled.js.bak` before overwriting.

## Files

- `extract_starblast_js.py` — fetch starblast.io and dump + beautify the last
  `<script>` block into `starblast_dump/` (the game bundle).
- `derive_mangled.py` — re-derive `mangled.js` from the dump.
- `mangled.js` / `inject.js` / `content.js` / `background.js` / `manifest.json`
  — the extension.
- `sample.json` — example exported snapshot (schema reference).
