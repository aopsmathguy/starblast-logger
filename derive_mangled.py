#!/usr/bin/env python3
"""Derive a fresh mangled.js from the prettified starblast.io bundle in
starblast_dump/.

Run AFTER extract_starblast_js.py (which dumps + beautifies the page's last
<script> block into starblast_dump/). This script reads
starblast_dump/last_script.js and extracts the current mangled symbol names by
anchoring on STABLE READABLE patterns that starblast keeps un-mangled across
builds: real field names like `ships`, `lasers`, `projectiles`, `aliens`,
`stations`, `status`, `x`, `y`, and the readable class names it constructs
(`new Scene`, `new Weapons`, `new Names`), plus the network-read shape
`this.x = t.getFloat32(...), this.y = ..., this.<vx> = ..., this.<vy> = ...`.

The two velocity fields (`IOllO`, `OIOl1` in the current build) are the only
per-entity fields we truly need that are mangled — everything else (position,
speed, damage, the entity arrays) starblast leaves readable. We still capture
the object-graph field names (screen/local/world/shipById/ship) so inject.js
can navigate directly, with shape-based fallbacks.

If any anchor fails to match, the script aborts naming the specific field that
broke — that's the signal starblast changed the bundle in a way the current
anchor doesn't cover, and a new fallback needs to be added below.
"""

from __future__ import annotations

import json
import re
import shutil
import sys
from collections import Counter
from pathlib import Path

HERE = Path(__file__).parent
DUMP = HERE / "starblast_dump" / "last_script.js"
MANGLED_JS = HERE / "mangled.js"
BACKUP_JS = HERE / "mangled.js.bak"

# starblast mangles to identifiers built from I/l/O/0/1 (e.g. `IOllO`, `OIOl1`,
# `lII0O`), but readable names survive too. Match any plausible JS identifier.
IDENT = r"[A-Za-z_$][A-Za-z0-9_$]*"


class DeriveError(RuntimeError):
    pass


# ---------------------------------------------------------------------------
# Match helpers
# ---------------------------------------------------------------------------

def must_match(label: str, text: str, pattern: str, group: int = 1) -> str:
    m = re.search(pattern, text)
    if not m:
        raise DeriveError(
            f"anchor for {label!r} did not match. The bundle's structure may "
            f"have changed — update the anchor in derive_mangled.py.\n"
            f"  pattern: {pattern}"
        )
    return m.group(group)


def majority_value(label: str, values: list[str], min_count: int = 2,
                   exclude: set[str] | None = None) -> str:
    exclude = exclude or set()
    values = [v for v in values if v not in exclude]
    if not values:
        raise DeriveError(f"{label}: no candidates found (after exclusions)")
    counts = Counter(values)
    top = counts.most_common(2)
    winner, n = top[0]
    if n < min_count:
        raise DeriveError(
            f"{label}: top candidate {winner!r} only appeared {n}x "
            f"(need >= {min_count}). Distribution: {dict(counts)}"
        )
    if len(top) > 1 and top[1][1] == n:
        raise DeriveError(
            f"{label}: tie between {winner!r} and {top[1][0]!r} ({n}x each). "
            f"Distribution: {dict(counts)}"
        )
    return winner


# ---------------------------------------------------------------------------
# Mangled object-graph names
# ---------------------------------------------------------------------------

def derive_velocity(text: str) -> tuple[str, str]:
    """The network read for every moving entity (ship, alien, station, mine)
    is a run of getFloat32 reads:
        this.x = t.getFloat32(a), this.y = t.getFloat32(b),
        this.<vx> = t.getFloat32(c), this.<vy> = t.getFloat32(d)
    x/y are readable; the next two floats are the velocity components. We
    majority-vote across every entity read so a stray class can't poison it.
    """
    pat = (
        rf"this\.x\s*=\s*{IDENT}\.getFloat32\([^)]*\),\s*"
        rf"this\.y\s*=\s*{IDENT}\.getFloat32\([^)]*\),\s*"
        rf"this\.({IDENT})\s*=\s*{IDENT}\.getFloat32\([^)]*\),\s*"
        rf"this\.({IDENT})\s*=\s*{IDENT}\.getFloat32"
    )
    pairs = re.findall(pat, text)
    if not pairs:
        raise DeriveError("velocity: no getFloat32 x/y/vx/vy read found")
    vx = majority_value("entity.vx", [p[0] for p in pairs], min_count=2)
    vy = majority_value("entity.vy", [p[1] for p in pairs], min_count=2)
    return vx, vy


def derive_game_screen(text: str) -> str:
    """Game.screen — the top game object builds the render scene with the
    readable class `Scene`: `this.<screen> = new Scene(this)`. (Other classes
    reuse the field for `new THREE.Scene`, so we anchor specifically on the
    bare `new Scene(` construction.)"""
    return must_match("game.screen", text,
                      rf"this\.({IDENT})\s*=\s*new Scene\(this")


def derive_game_local(text: str) -> str:
    """Game.local — the local player controller. In the game constructor it is
    the first `this.<X> = new <Ctor>(this)` right after `new Weapons(this)`.
    Its class is mangled, so we anchor on the readable Weapons that precedes
    it."""
    return must_match("game.local", text,
                      rf"new Weapons\(this\),\s*this\.({IDENT})\s*=\s*new\s+{IDENT}\(this")


def derive_game_weapons(text: str) -> str:
    return must_match("game.weapons", text,
                      rf"this\.({IDENT})\s*=\s*new Weapons\(this")


def derive_game_names(text: str) -> str:
    return must_match("game.names", text,
                      rf"this\.({IDENT})\s*=\s*new Names\(this")


def derive_screen_world(text: str) -> str:
    """Screen.world — the entities container. It is accessed everywhere as
    `<screen>.<world>.projectiles` / `.ships` / `.aliens`. Those array names
    are readable, so we majority-vote the field that precedes them."""
    cands = (
        re.findall(rf"\.({IDENT})\.projectiles\b", text)
        + re.findall(rf"\.({IDENT})\.aliens\b", text)
        + re.findall(rf"\.({IDENT})\.stations\b", text)
    )
    return majority_value("screen.world", cands, min_count=3)


def derive_world_game(text: str) -> str:
    """World.game — back-reference to the game, the first ctor assignment:
    `this.<game> = t, this.ships = []`."""
    return must_match("world.game", text,
                      rf"this\.({IDENT})\s*=\s*{IDENT},\s*this\.ships\s*=\s*\[\]")


def derive_world_ship_by_id(text: str) -> str:
    """World.shipById — the id-indexed ship-entry map, declared in the world
    ctor between the readable `lasers` and `stations` arrays:
    `this.lasers = [], this.<shipById> = [], this.stations = []`."""
    return must_match("world.shipById", text,
                      rf"this\.lasers\s*=\s*\[\],\s*this\.({IDENT})\s*=\s*\[\],\s*this\.stations")


def derive_freshness(text: str) -> tuple[str, str]:
    """The world frame counter and the per-ship last-update stamp. The game
    decides whether a ship is real/visible with the exact test:
        <frame> - <ship>.status.<lastUpdate> < 90
    (world.l0O01 minus status.l0I0O). A ship that hasn't had a server update in
    90+ frames is just being dead-reckoned at constant velocity, so this single
    anchor gives us both the frame field and the freshness stamp we need to
    drop stale ghost entries."""
    m = re.search(rf"\.({IDENT})\s*-\s*[\w.$]+\.status\.({IDENT})\s*<\s*90", text)
    if not m:
        raise DeriveError(
            "freshness: '<frame> - <x>.status.<lastUpdate> < 90' anchor not found. "
            "starblast's ship-visibility test may have changed."
        )
    return m.group(1), m.group(2)


def derive_ship_entry(text: str, local_name: str) -> str:
    """ShipEntry.ship — on each shipById entry, the ship object carrying
    `.status`. Accessed as `<entry>.<ship>.status.x`. The local controller
    (game.local) shares the `.status.x` shape, and a readable `.ship` field on
    the screen does too, so we exclude both and take the top remaining."""
    cands = (
        re.findall(rf"\.({IDENT})\.status\.x\b", text)
        + re.findall(rf"\.({IDENT})\.status\.y\b", text)
        + re.findall(rf"\.({IDENT})\.status\.alive\b", text)
    )
    return majority_value("shipEntry.ship", cands, min_count=3,
                          exclude={local_name, "ship"})


# ---------------------------------------------------------------------------
# Static catalogs: weapon + ship-laser projectile speed & damage
# ---------------------------------------------------------------------------

def balanced_object(text: str, open_idx: int) -> tuple[str, int]:
    """Given the index of a `{`, return (substring including braces, end_idx)
    respecting nested braces/brackets and skipping string/array contents."""
    depth = 0
    i = open_idx
    n = len(text)
    while i < n:
        c = text[i]
        if c == '{':
            depth += 1
        elif c == '}':
            depth -= 1
            if depth == 0:
                return text[open_idx:i + 1], i + 1
        i += 1
    raise DeriveError("unbalanced object literal while parsing a catalog block")


def _scalar(block: str, key: str, cast):
    m = re.search(rf"(?<![\w$])\b{key}\s*:\s*(-?[\d.]+)", block)
    if not m:
        return None
    try:
        return cast(m.group(1))
    except ValueError:
        return None


def _string(block: str, key: str):
    m = re.search(rf'(?<![\w$])\b{key}\s*:\s*"([^"]*)"', block)
    return m.group(1) if m else None


def _range(block: str, key: str):
    """Parse `key:[a,b]` (used by ship laser damage/speed) → [a, b]."""
    m = re.search(rf"(?<![\w$])\b{key}\s*:\s*\[\s*(-?[\d.]+)\s*,\s*(-?[\d.]+)\s*\]", block)
    if not m:
        return None
    return [float(m.group(1)), float(m.group(2))]


def _num(v):
    if v is None:
        return None
    return int(v) if float(v).is_integer() else v


def parse_weapon_types(text: str) -> dict[int, dict]:
    """Every `WEAPON_TYPES.add({...})` block. These are the secondary weapons
    (rockets, missiles, mines, pods). speed/damage/damage_area/ammo are all
    readable top-level scalars."""
    out: dict[int, dict] = {}
    for m in re.finditer(r"WEAPON_TYPES\.add\(", text):
        brace = text.index('{', m.end())
        block, _ = balanced_object(text, brace)
        code = _scalar(block, "code", int)
        if code is None:
            continue
        entry = {
            "name": _string(block, "name"),
            "type": _string(block, "type"),
            "speed": _num(_scalar(block, "speed", float)),
            "damage": _num(_scalar(block, "damage", float)),
            "damage_area": _num(_scalar(block, "damage_area", float)),
            "ammo": _num(_scalar(block, "ammo", float)),
        }
        out[int(code)] = {k: v for k, v in entry.items() if v is not None}
    if not out:
        raise DeriveError("weaponTypes: no WEAPON_TYPES.add(...) blocks parsed")
    return out


def parse_ship_lasers(text: str) -> dict[int, dict]:
    """Every `O0IOI.add({...})` ship-type block. We keep the ship's primary
    laser projectile spec: damage/speed are `[min,max]` ranges scaled by the
    ship's weapon level. `O0IOI` is the ship-type registry; we anchor on the
    `.add(` call whose block contains a readable `lasers:[{...}]` array."""
    # Find the ship-type registry variable: the one whose .add() blocks carry
    # a `lasers:` array and a `code:`. It's `O0IOI` this build; don't pin it.
    registries = Counter(re.findall(rf"({IDENT})\.add\(\{{", text))
    ship_reg = None
    for name, _ in registries.most_common():
        # Probe the first .add block for this registry.
        m = re.search(rf"{re.escape(name)}\.add\(", text)
        brace = text.index('{', m.end())
        block, _ = balanced_object(text, brace)
        if "lasers" in block and re.search(r"\bcode\s*:", block):
            ship_reg = name
            break
    if not ship_reg:
        raise DeriveError("shipTypes: could not identify the ship-type registry")

    out: dict[int, dict] = {}
    for m in re.finditer(rf"{re.escape(ship_reg)}\.add\(", text):
        brace = text.index('{', m.end())
        block, _ = balanced_object(text, brace)
        code = _scalar(block, "code", int)
        if code is None:
            continue
        entry = {
            "name": _string(block, "name"),
            "level": _num(_scalar(block, "level", int)),
        }
        # First laser sub-block: `lasers:[{ ... damage:[a,b] ... speed:[a,b] ... }]`
        # Some ships (e.g. unarmed variants) carry an empty `lasers:[]`.
        lm = re.search(r"lasers\s*:\s*\[\s*\{", block)
        if lm:
            lbrace = block.index('{', lm.end() - 1)
            laser_block, _ = balanced_object(block, lbrace)
            dmg = _range(laser_block, "damage")
            spd = _range(laser_block, "speed")
            laser = {
                "damage": [_num(dmg[0]), _num(dmg[1])] if dmg else None,
                "speed": [_num(spd[0]), _num(spd[1])] if spd else None,
                "number": _num(_scalar(laser_block, "number", int)),
                "rate": _num(_scalar(laser_block, "rate", float)),
                "type": _num(_scalar(laser_block, "type", int)),
            }
            entry["laser"] = {k: v for k, v in laser.items() if v is not None}
        out[int(code)] = {k: v for k, v in entry.items() if v is not None}
    if not out:
        raise DeriveError("shipTypes: no ship-type blocks parsed")
    return out


# ---------------------------------------------------------------------------
# Output
# ---------------------------------------------------------------------------

def render_mangled_js(v: dict, weapon_types: dict, ship_types: dict) -> str:
    def q(dotted: str) -> str:
        return f"'{v[dotted]}'"

    weapon_json = json.dumps(weapon_types, separators=(", ", ": "), sort_keys=True)
    ship_json = json.dumps(ship_types, separators=(", ", ": "), sort_keys=True)

    return f"""// Mangled symbol names + static weapon catalogs from the starblast.io bundle.
//
// AUTO-GENERATED by derive_mangled.py from starblast_dump/last_script.js.
// Do not edit by hand — re-run `python derive_mangled.py` after each
// `python extract_starblast_js.py`.
//
// starblast ships its client bundle re-mangled on each deploy: a handful of
// fields we depend on get renamed to opaque I/l/O/0/1 identifiers (`IOllO`,
// `OIOl1`, `l0000`, ...) that change every build. This file maps semantic
// names (what each field MEANS) to the mangled names (what it's CALLED in the
// current bundle). inject.js reads every name through this dictionary and
// falls back to shape-based discovery when a name goes stale.
//
// The anchors used to re-derive each name are documented in derive_mangled.py.

window.__STARBLAST_MANGLED__ = {{
  // ---- Per-entity fields (ship / alien / station network reads) ----
  // Position (x, y) stays readable; velocity is transmitted as the next two
  // float32s after x/y.
  entity: {{
    vx: {q("entity.vx")},   // x velocity  (world units / tick)
    vy: {q("entity.vy")},   // y velocity
  }},

  // ---- Game object (`new IO01l`, held in a module-private var) ----
  game: {{
    screen:  {q("game.screen")},   // -> render scene (`new Scene`)
    local:   {q("game.local")},    // -> local player controller
    weapons: {q("game.weapons")},  // -> local secondary-weapon manager
    names:   {q("game.names")},     // -> player-name registry (.get(id))
  }},

  // ---- Render scene ----
  screen: {{
    world: {q("screen.world")},   // -> entities container
  }},

  // ---- Entities container ----
  // ships / lasers / stations / projectiles / aliens are readable arrays;
  // shipById is the id-indexed ship-entry map; game is the back-reference.
  world: {{
    game:     {q("world.game")},
    shipById: {q("world.shipById")},
    frame:    {q("world.frame")},   // per-step counter (this.<frame>++), for freshness
    ships:       'ships',
    lasers:      'lasers',
    stations:    'stations',
    projectiles: 'projectiles',
    aliens:      'aliens',
  }},

  // ---- A shipById entry -> the ship object carrying `.status` ----
  shipEntry: {{
    ship: {q("shipEntry.ship")},
  }},
  // The per-ship state object is a readable `.status` with readable
  // x / y / hue / alive / type / id / r / angle, plus the mangled vx/vy above.
  status: 'status',

  // ---- Freshness stamp on a ship's status ----
  // The game stamps status.<lastUpdate> = world.<frame> on every server
  // update, and only treats a ship as real/visible while
  // `world.frame - status.lastUpdate < 90`. Entries staler than that are just
  // constant-velocity dead-reckoning — inject.js drops them.
  statusFields: {{
    lastUpdate: {q("status.lastUpdate")},
  }},

  // ---- How inject.js reads weapons (all readable — no mangled names) -------
  // Each ship object (local player and every enemy) exposes, live:
  //   ship.type              -> ship-type def the game resolved for it, from
  //                             the per-mode registry MODS POPULATE WITH CUSTOM
  //                             SHIPS. Fields: name, code, level, lasers[].
  //   ship.type.lasers[i]    -> {{ damage:[base,upgraded], speed:[base,upgraded],
  //                               number, rate, ... }}
  //   ship.instance.lasers[i]-> {{ damage, speed }} = the ACTUAL current values,
  //                             recomputed from this ship's exact upgrade level
  //                             (ShipInstance.updateParameters).
  // This is the primary, custom-ship-robust source. The static catalogs below
  // are only a fallback for when a ship's live def/instance isn't populated
  // yet, and a reference table for the default (non-modded) game.

  // ---- Static weapon catalog (FALLBACK): secondary weapons ----------------
  // rockets/missiles/mines/pods, keyed by weapon code.
  // speed = projectile speed, damage = per-hit damage.
  weaponTypes: {weapon_json},

  // ---- Static ship catalog (FALLBACK): default ships' PRIMARY laser spec ---
  // keyed by ship code. laser.damage / laser.speed are [base, fullyUpgraded]
  // ranges the game interpolates by upgrade level. Does NOT cover custom ships
  // (those are read live off ship.type / ship.instance — see above).
  shipTypes: {ship_json},
}};
"""


# ---------------------------------------------------------------------------
# Diff helper
# ---------------------------------------------------------------------------

def parse_existing_flat() -> dict[str, str] | None:
    if not MANGLED_JS.exists():
        return None
    try:
        text = MANGLED_JS.read_text(encoding="utf-8", errors="replace")
    except Exception:
        return None
    out: dict[str, str] = {}
    for group in ("entity", "game", "screen", "world", "shipEntry", "statusFields"):
        gm = re.search(rf"{group}\s*:\s*\{{([^}}]*)\}}", text)
        if not gm:
            continue
        for kv in re.finditer(rf"({IDENT})\s*:\s*'([^']+)'", gm.group(1)):
            out[f"{group}.{kv.group(1)}"] = kv.group(2)
    return out


def print_diff(old: dict[str, str] | None, new: dict[str, str]) -> None:
    if old is None:
        print("\n(no existing mangled.js — emitting fresh)")
        return
    changed = []
    unchanged = 0
    for k, val in new.items():
        ov = old.get(k)
        if ov is None:
            changed.append((k, "(new)", val))
        elif ov != val:
            changed.append((k, ov, val))
        else:
            unchanged += 1
    if not changed:
        print(f"\nNo changes — all {unchanged} mangled names already match.")
        return
    print(f"\nDiff vs existing mangled.js ({unchanged} unchanged, {len(changed)} changed):")
    width = max(len(k) for k, _, _ in changed)
    for k, ov, nv in changed:
        print(f"  {k:<{width}}  {ov}  ->  {nv}")


# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

def main() -> None:
    if not DUMP.exists():
        sys.exit(f"error: {DUMP} not found — run `python extract_starblast_js.py` first")
    text = DUMP.read_text(encoding="utf-8", errors="replace")
    print(f"Analyzing {DUMP.name} ({len(text):,} chars)")

    v: dict[str, str] = {}
    try:
        v["entity.vx"], v["entity.vy"] = derive_velocity(text)
        v["game.screen"] = derive_game_screen(text)
        v["game.local"] = derive_game_local(text)
        v["game.weapons"] = derive_game_weapons(text)
        v["game.names"] = derive_game_names(text)
        v["screen.world"] = derive_screen_world(text)
        v["world.game"] = derive_world_game(text)
        v["world.shipById"] = derive_world_ship_by_id(text)
        v["world.frame"], v["status.lastUpdate"] = derive_freshness(text)
        v["shipEntry.ship"] = derive_ship_entry(text, v["game.local"])
        weapon_types = parse_weapon_types(text)
        ship_types = parse_ship_lasers(text)
    except DeriveError as e:
        sys.exit(f"error: {e}")

    for k, val in v.items():
        print(f"  {k:18s} -> {val!r}")
    print(f"  {'weaponTypes':18s} -> {len(weapon_types)} weapons")
    print(f"  {'shipTypes':18s} -> {len(ship_types)} ship types")

    print_diff(parse_existing_flat(), v)

    if MANGLED_JS.exists():
        shutil.copy2(MANGLED_JS, BACKUP_JS)
        print(f"\nBackup written to {BACKUP_JS.name}")

    out = render_mangled_js(v, weapon_types, ship_types)
    MANGLED_JS.write_text(out, encoding="utf-8")
    print(f"Wrote {MANGLED_JS.name} ({len(out):,} bytes)")


if __name__ == "__main__":
    main()
