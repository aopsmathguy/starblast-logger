(() => {
  const SOURCE = 'starblast-combat-logger';

  // Mangled-name dictionary from mangled.js (runs before us via the manifest's
  // content_scripts ordering). Every starblast identifier we depend on flows
  // through this object — when starblast re-mangles, mangled.js is the only
  // file that needs regenerating (python derive_mangled.py).
  const M = window.__STARBLAST_MANGLED__;
  if (!M) {
    console.error(`[${SOURCE}] mangled.js did not run before inject.js — aborting`);
    return;
  }

  // Semantic aliases (left = stable meaning, right = current mangled key).
  const E_VX = M.entity.vx;
  const E_VY = M.entity.vy;
  const G_SCREEN = M.game.screen;
  const G_LOCAL = M.game.local;
  const G_WEAPONS = M.game.weapons;
  const G_NAMES = M.game.names;
  const S_WORLD = M.screen.world;
  const W_GAME = M.world.game;
  const W_SHIPBYID = M.world.shipById;
  const W_SHIPS = M.world.ships;
  const W_LASERS = M.world.lasers;
  const W_PROJECTILES = M.world.projectiles;
  const ENTRY_SHIP = M.shipEntry.ship;
  const STATUS = M.status;
  const W_FRAME = M.world.frame;
  const ST_LASTUPDATE = M.statusFields.lastUpdate;
  const WEAPON_TYPES = M.weaponTypes;
  const SHIP_TYPES = M.shipTypes;

  const SAMPLE_MS = 100;
  const STATUS_MS = 3000;
  // A ship is "trustworthy" only if it received a server update within this
  // many frames; past that it's a stale entry being dead-reckoned at constant
  // velocity (an old sighting), so we drop it. starblast's own visibility test
  // uses 90 (~1.5s at 60fps); we use 70 (~1.2s). Tunable at runtime via
  // window.__sblog.freshFrames.
  let FRESH_FRAMES = 70;
  let lastSignature = '';
  let lastStatusAt = 0;
  let capturedWorld = null;

  function post(type, payload) {
    try { window.postMessage({ source: SOURCE, type, payload }, '*'); } catch {}
  }

  // ---- Shape predicates ---------------------------------------------------

  // The entities container declares readable arrays for every entity kind. If
  // an object carries all of them, it's the world — no reliance on the
  // (mangled) class name.
  function looksLikeWorld(obj) {
    try {
      return !!obj && typeof obj === 'object' &&
        Array.isArray(obj[W_SHIPS]) &&
        Array.isArray(obj[W_LASERS]) &&
        Array.isArray(obj[W_PROJECTILES]) &&
        Array.isArray(obj.aliens) &&
        Array.isArray(obj.stations);
    } catch { return false; }
  }

  // A ship status object: readable x/y numbers plus the mangled velocity pair.
  function looksLikeStatus(obj) {
    return !!obj && typeof obj === 'object' &&
      typeof obj.x === 'number' && typeof obj.y === 'number' &&
      typeof obj[E_VX] === 'number';
  }

  // ---- Object-graph navigation (mangled name first, shape fallback) -------

  function getGame(world) {
    const direct = world?.[W_GAME];
    if (direct && typeof direct === 'object') return direct;
    // Fallback: the back-ref is the own-prop object whose screen.world === world.
    try {
      for (const k of Object.getOwnPropertyNames(world)) {
        const v = world[k];
        if (v && typeof v === 'object' && v[G_SCREEN]?.[S_WORLD] === world) return v;
      }
    } catch {}
    return null;
  }

  // Find the ship object on a shipById entry: the derived field, else the
  // first own-prop object carrying a status.
  function entryShip(entry) {
    if (!entry || typeof entry !== 'object') return null;
    const direct = entry[ENTRY_SHIP];
    if (direct && looksLikeStatus(direct[STATUS])) return direct;
    try {
      for (const k of Object.getOwnPropertyNames(entry)) {
        const v = entry[k];
        if (v && typeof v === 'object' && looksLikeStatus(v[STATUS])) return v;
      }
    } catch {}
    return null;
  }

  // A ship is a teammate if, in a team mode (mode.friendly_colors set), it
  // shares the local player's team colour. starblast encodes team by hue;
  // enemies — including anonymous-mode ships, which are hue-shifted by 180° —
  // never match the local hue. In non-team modes (FFA/survival) nobody is a
  // teammate, so we don't filter (distinct hues there could be real targets).
  function isTeammate(status, selfStatus, game) {
    try {
      if (!status || !selfStatus) return false;
      if (!Number.isFinite(status.hue) || !Number.isFinite(selfStatus.hue)) return false;
      const mode = game && game.mode;
      if (!mode) return false;
      const opt = mode.options && mode.options.friendly_colors;
      const fc = opt != null ? opt : mode.friendly_colors;
      if (!fc) return false; // not a team mode -> no teammates
      return Math.abs(status.hue - selfStatus.hue) < 2;
    } catch { return false; }
  }

  // ---- Readers ------------------------------------------------------------

  const r2 = (n) => (typeof n === 'number' && isFinite(n) ? Number(n.toFixed(2)) : null);
  const r4 = (n) => (typeof n === 'number' && isFinite(n) ? Number(n.toFixed(4)) : null);

  // A ship-type stat is either a scalar or a `[base, fullyUpgraded]` range
  // (starblast interpolates by upgrade level). Normalize to [min, max].
  function rangeOf(v) {
    if (Array.isArray(v) && v.length >= 2) return [v[0], v[1]];
    if (typeof v === 'number') return [v, v];
    return null;
  }

  // Every weapon's projectile speed & damage for one ship — read LIVE off the
  // ship, so it works for custom/modded ships with no reliance on the static
  // catalog or on ship codes matching the default game:
  //
  //   ship.instance.lasers[i].damage / .speed  -> the ACTUAL current values,
  //       recomputed by the game from this ship's exact upgrade level
  //       (ShipInstance.updateParameters). Present for self AND enemies.
  //   ship.instance.lasers[i].type.{damage,speed,number,rate} -> the def,
  //       where damage/speed are `[base, fullyUpgraded]` ranges.
  //   ship.type -> the live ship-type def the game resolved for this ship
  //       (game.mode registry, which mods populate with custom ships).
  //
  // Falls back to ship.type.lasers ranges (no live instance yet), then to the
  // static catalog keyed by the numeric status.type code.
  function readWeapons(shipObj) {
    const inst = shipObj && shipObj.instance;
    const def = shipObj && shipObj.type;
    const out = [];

    const liveLasers = inst && Array.isArray(inst.lasers) ? inst.lasers : null;
    if (liveLasers && liveLasers.length) {
      for (const l of liveLasers) {
        const ldef = (l && l.type) || {};
        out.push({
          damage: r2(l.damage),          // actual, at this ship's upgrade level
          speed: r2(l.speed),
          damageRange: rangeOf(ldef.damage),  // [base, fullyUpgraded]
          speedRange: rangeOf(ldef.speed),
          bullets: ldef.number ?? null,
          rate: ldef.rate ?? null,
          source: 'live'
        });
      }
      return out;
    }

    const defLasers = def && Array.isArray(def.lasers) ? def.lasers : null;
    if (defLasers && defLasers.length) {
      for (const ldef of defLasers) {
        out.push({
          damage: null, speed: null,
          damageRange: rangeOf(ldef.damage),
          speedRange: rangeOf(ldef.speed),
          bullets: ldef.number ?? null,
          rate: ldef.rate ?? null,
          source: 'type-def'
        });
      }
      return out;
    }

    // Static-catalog fallback (default ships only).
    const code = shipObj && shipObj.status && shipObj.status.type;
    const st = SHIP_TYPES[code] ?? SHIP_TYPES[String(code)];
    if (st && st.laser) {
      out.push({
        damage: null, speed: null,
        damageRange: rangeOf(st.laser.damage),
        speedRange: rangeOf(st.laser.speed),
        bullets: st.laser.number ?? null,
        rate: st.laser.rate ?? null,
        source: 'catalog'
      });
    }
    return out;
  }

  // Read one ship (the object carrying `.status`, `.type`, `.instance` — the
  // same shape for the local player and every enemy).
  function readShip(shipObj, id, name) {
    const status = shipObj && shipObj[STATUS];
    const def = shipObj && shipObj.type;
    return {
      id: id != null ? id : (Number.isFinite(status.id) ? status.id : null),
      name: name || null,
      x: r2(status.x),
      y: r2(status.y),
      vx: r2(status[E_VX]),
      vy: r2(status[E_VY]),
      angle: r4(status.r ?? status.angle),
      alive: status.alive !== undefined ? Boolean(status.alive) : null,
      hue: Number.isFinite(status.hue) ? status.hue : null,
      shipType: Number.isFinite(status.type) ? status.type : null,
      shipName: (def && def.name) || null,
      shipLevel: (def && def.level) ?? null,
      // "all weapons projectile speed and damage" — live, custom-ship-aware.
      weapons: readWeapons(shipObj)
    };
  }

  // The local player's equipped secondary weapons (rockets/mines/pods). We
  // only ever have this for ourselves — the server never sends enemy
  // secondary loadouts.
  function selfSecondaries(game) {
    try {
      const mgr = game?.[G_WEAPONS];
      const list = mgr && mgr.weapons;
      if (!Array.isArray(list)) return [];
      return list.filter(Boolean).map((w) => {
        const def = w.type || {};
        return {
          name: def.name || null,
          type: def.type || null,
          speed: def.speed ?? null,
          damage: def.damage ?? null,
          damageArea: def.damage_area ?? null,
          ammo: w.ammo ?? null
        };
      });
    } catch { return []; }
  }

  // Every projectile/laser currently in flight, with its real speed & damage
  // and the id of the ship that fired it. This is the ground-truth "all
  // weapons projectile speed and damage" for self AND every enemy.
  function readProjectiles(world) {
    const out = [];
    const push = (p, kind) => {
      if (!p || p.killed) return;
      const def = p.type && typeof p.type === 'object' ? p.type : null;
      const speed = p.speed ?? def?.speed;
      const damage = p.damage ?? def?.damage;
      out.push({
        ownerId: Number.isFinite(p.shipid) ? p.shipid : null,
        kind,
        name: def?.name || (kind === 'laser' ? 'laser' : null),
        x: r2(p.x),
        y: r2(p.y),
        vx: r2(p[E_VX]),
        vy: r2(p[E_VY]),
        speed: r2(speed),
        damage: typeof damage === 'number' ? damage : null
      });
    };
    try {
      const lasers = world[W_LASERS];
      if (Array.isArray(lasers)) for (const l of lasers) push(l, 'laser');
      const projs = world[W_PROJECTILES];
      if (Array.isArray(projs)) for (const p of projs) push(p, 'projectile');
    } catch {}
    return out;
  }

  // ---- Sample -------------------------------------------------------------

  function buildSample(world) {
    const game = getGame(world);
    if (!game) return { reason: 'no-game' };

    const localShip = game[G_LOCAL];
    const selfStatus = localShip && localShip[STATUS];
    if (!looksLikeStatus(selfStatus)) return { reason: 'no-player' };
    const selfId = Number.isFinite(selfStatus.id) ? selfStatus.id : null;

    const nameOf = (id) => {
      try { return game[G_NAMES]?.get?.(id) ?? null; } catch { return null; }
    };

    const self = readShip(localShip, selfId, nameOf(selfId));
    self.secondaryWeapons = selfSecondaries(game);

    const frame = world[W_FRAME];
    const enemies = [];
    let stale = 0;
    const shipById = world[W_SHIPBYID];
    if (shipById) {
      for (const key of Object.keys(shipById)) {
        const entry = shipById[key];
        const ship = entryShip(entry);
        const status = ship && ship[STATUS];
        if (!looksLikeStatus(status)) continue;
        const id = Number.isFinite(status.id) ? status.id : Number(key);
        if (selfId != null && id === selfId) continue;
        if (isTeammate(status, selfStatus, game)) continue;

        // Trustworthiness gate: only keep ships the server has actually updated
        // recently. A large `frame - lastUpdate` means we haven't heard from
        // this ship — it's an old sighting being interpolated at constant
        // velocity, so drop it. If either field is unavailable we keep the
        // ship (fail-open) rather than silently hiding real ones.
        const last = status[ST_LASTUPDATE];
        if (Number.isFinite(frame) && Number.isFinite(last) &&
            (frame - last) >= FRESH_FRAMES) {
          stale++;
          continue;
        }

        const e = readShip(ship, id, nameOf(id));
        e.staleFrames = (Number.isFinite(frame) && Number.isFinite(last)) ? (frame - last) : null;
        enemies.push(e);
      }
    }
    enemies.sort((a, b) => (a.id ?? 0) - (b.id ?? 0));

    return {
      ts: Date.now(),
      url: location.href,
      self,
      enemies,
      // How many ship entries we dropped as stale (old sightings being
      // dead-reckoned) — for transparency, so a low enemy count is explained.
      staleFiltered: stale,
      // Live projectiles carry each shot's exact speed & damage, attributed to
      // the firing ship by ownerId (matches self.id / enemies[].id).
      projectiles: readProjectiles(world)
    };
  }

  // ---- Game capture (Object.prototype setter trap) ------------------------

  // The world (`new l1l0l`, module-private) is unreachable from window, so we
  // trap assignment of its readable `aliens` field on Object.prototype. The
  // world ctor assigns `aliens` last of its entity arrays, so by the time the
  // trap fires ships/lasers/projectiles/stations are already set and the
  // shape check passes immediately. Any non-world object that also sets
  // `aliens` (e.g. a scoreboard) just fails the shape check and keeps its own
  // property — harmless.
  const trapState = { installed: false, original: null, pending: [] };

  function swapWorld(world) {
    if (!world || world === capturedWorld) return;
    capturedWorld = world;
    lastSignature = '';
    try {
      window.__sblog = {
        world,
        get game() { return getGame(world); },
        get freshFrames() { return FRESH_FRAMES; },
        set freshFrames(n) { if (Number.isFinite(n) && n > 0) FRESH_FRAMES = n; },
        get laserSpeed() { return lastLaserSpeed; },
        get muzzleSpeed() { return lastLaserSpeed / 120; },
        get calibrate() { return AIM_CALIBRATE; },
        set calibrate(v) { AIM_CALIBRATE = !!v; },
        cam: CAM
      };
    } catch {}
  }

  function installTrap() {
    const name = 'aliens';
    if (trapState.installed) return;
    try {
      trapState.original = Object.getOwnPropertyDescriptor(Object.prototype, name) || null;
      Object.defineProperty(Object.prototype, name, {
        configurable: true,
        enumerable: false,
        set(value) {
          Object.defineProperty(this, name, {
            value, writable: true, configurable: true, enumerable: true
          });
          if (this === capturedWorld) return;
          if (looksLikeWorld(this)) { swapWorld(this); return; }
          // Ctor may not have finished; re-check after the microtask.
          try {
            const ref = typeof WeakRef === 'function' ? new WeakRef(this) : this;
            trapState.pending.push(ref);
            queueMicrotask(flushPending);
          } catch {}
        },
        get() { return undefined; }
      });
      trapState.installed = true;
    } catch (err) {
      console.error(`[${SOURCE}] failed to install capture trap`, err);
    }
  }

  function flushPending() {
    const keep = [];
    for (const ref of trapState.pending) {
      const obj = ref && ref.deref ? ref.deref() : ref;
      if (!obj) continue;
      if (obj === capturedWorld) continue;
      if (looksLikeWorld(obj)) { swapWorld(obj); continue; }
      keep.push(ref);
    }
    trapState.pending = keep;
  }

  installTrap();

  // ---- Scroll-wheel camera zoom -------------------------------------------
  // starblast hardcodes the camera distance from the game plane to
  // `camera.position.z = 70` (140 on the title screen) EVERY render frame, so
  // a value we write is overwritten within ~16ms. Instead we redefine `z` on
  // the camera's position vector as an accessor: the game's per-frame
  // `= 70` write lands in `base`, and every read (THREE's matrix compose)
  // returns `base * factor`. Scrolling just changes `factor`, and it takes
  // effect on the very next frame. Plain wheel is normally the game's control
  // wheel; we capture it so scroll = camera distance as requested.

  const CAM = {
    factor: 1,        // multiplies the game's base camera distance
    base: 70,         // last distance the game wrote (auto-tracked)
    min: 0.35,        // closest  (~0.35*70 ≈ 24 units)
    max: 4.0,         // farthest (~4*70   = 280 units)
    step: 1.05,       // per wheel notch (smaller = less sensitive)
    hookedPos: null   // the position Vector3 we've installed the accessor on
  };
  let cameraRef = null;  // the live THREE camera (for world->screen projection)

  function looksLikeCamera(o) {
    return !!o && typeof o === 'object' &&
      typeof o.fov === 'number' && typeof o.aspect === 'number' &&
      typeof o.updateProjectionMatrix === 'function' &&
      o.position && typeof o.position === 'object';
  }

  // Install the scaling accessor on the active camera's position vector.
  // Re-hooks automatically when the game swaps the camera (e.g. on resize).
  function hookCamera(screen) {
    if (!screen || typeof screen !== 'object') return;
    let cam = null;
    try {
      for (const k of Object.getOwnPropertyNames(screen)) {
        if (looksLikeCamera(screen[k])) { cam = screen[k]; break; }
      }
    } catch {}
    if (!cam) return;
    cameraRef = cam;
    const pos = cam.position;
    if (CAM.hookedPos === pos) return;
    let base = typeof pos.z === 'number' ? pos.z : 70;
    try {
      Object.defineProperty(pos, 'z', {
        configurable: true,
        enumerable: true,
        get() { return base * CAM.factor; },
        set(v) { base = v; CAM.base = v; }
      });
      CAM.hookedPos = pos;
    } catch {}
  }

  window.addEventListener('wheel', (e) => {
    // Only hijack the wheel once we're in a captured game; otherwise let the
    // page scroll normally.
    if (!CAM.hookedPos || !capturedWorld) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    // Scroll up (deltaY < 0) zooms in (closer); down zooms out (farther).
    const dir = e.deltaY > 0 ? CAM.step : 1 / CAM.step;
    CAM.factor = Math.min(CAM.max, Math.max(CAM.min, CAM.factor * dir));
  }, { capture: true, passive: false });

  // ---- Tactical canvas overlay --------------------------------------------
  // A full-viewport canvas that circles every live enemy in red and draws a
  // red line from your ship to each circle. Because the camera is NOT always
  // centered on your ship, we can't assume the ship sits at screen center —
  // we project BOTH your ship and each enemy through the live game camera
  // (its position, fov and our zoom-scaled z), so the line starts at your
  // ship's true on-screen position. The world is toroidal, so each point is
  // first shifted to the periodic image nearest the camera. Runs on
  // requestAnimationFrame (reads live state each frame) for smooth tracking.
  // Toggle with the `]` key.

  let tacticalOn = true;
  let tacticalCv = null;

  function ensureCanvas() {
    if (tacticalCv) return tacticalCv;
    if (!document.body) return null;
    const cv = document.createElement('canvas');
    cv.id = '__sb_tactical';
    Object.assign(cv.style, {
      position: 'fixed', left: '0', top: '0',
      pointerEvents: 'none', zIndex: '2147483646'
    });
    document.body.appendChild(cv);
    cv._ctx = cv.getContext('2d');
    tacticalCv = cv;
    return cv;
  }

  // The game's WebGL render surface. Its client box — not the window — is what
  // the camera's projection aspect is built from, so we must project into and
  // align to exactly this rect. Pick the largest <canvas> (the UI has smaller
  // ones); ignore our own overlay.
  function findGameCanvas() {
    let best = null, area = -1;
    const list = document.getElementsByTagName('canvas');
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (c === tacticalCv) continue;
      const r = c.getBoundingClientRect();
      const a = r.width * r.height;
      if (a > area) { area = a; best = c; }
    }
    return best;
  }

  // Closed-form world->screen for starblast's top-down camera. The main render
  // path only ever sets the camera's position (x, y, z) and fov = 45*zoom — no
  // rotation — so the camera looks straight down -Z with +Y up. We build the
  // projection directly from the LIVE camera each frame (its `position.z` is
  // our zoom-scaled getter, `fov` is what the game just rendered with), which
  // keeps us perfectly consistent with the rendered frame and sidesteps any
  // stale THREE matrix. Depth uses `camZ - wz`, and ships sit at wz = -radius
  // (see below), not on the z=0 plane — the source of the earlier slight
  // distance-scaling error.
  function makeProjector(cam, W, H) {
    const fovRad = (cam.fov || 45) * Math.PI / 180;
    const tanHalf = Math.tan(fovRad / 2);
    const aspect = W / H;
    const camX = cam.position.x, camY = cam.position.y, camZ = cam.position.z;
    const fx = 0.5 * W / (tanHalf * aspect);
    const fy = 0.5 * H / tanHalf;
    return {
      camX, camY,
      project(wx, wy, wz) {
        const d = camZ - (wz || 0);
        if (d <= 1e-3) return { x: 0, y: 0, vis: false };
        return {
          x: (wx - camX) / d * fx + 0.5 * W,
          y: 0.5 * H - (wy - camY) / d * fy,
          vis: true
        };
      }
    };
  }

  // Shift v to the periodic image nearest ref on a toroidal world of `size`.
  function wrapNear(v, ref, size) {
    if (!size) return v;
    let d = v - ref;
    d -= size * Math.round(d / size);
    return ref + d;
  }

  // ---- Aim-lock (Shift) ---------------------------------------------------
  // While Shift is held we ignore the real mouse and steer the ship onto a
  // predicted intercept for the enemy whose circle is nearest the cursor.
  let shiftHeld = false;
  let lockedId = null;
  let lastMouseX = window.innerWidth / 2;
  let lastMouseY = window.innerHeight / 2;

  const num = (v) => (typeof v === 'number' && isFinite(v) ? v : 0);

  // TRUE bullet model, confirmed in the client (laser particle renderer sets
  // `speedratio = t.speed / 100`, line ~2771). The bullet travels
  //   D(t_sec) = speed * (1 - e^(-0.5*t_sec))          [world units]
  // so its muzzle speed is speed/120 u/tick and it decelerates, capping at a
  // ~63-unit range. `speed` is the laser's own per-bullet speed — it rises with
  // the bullet-speed upgrade — read live from me.instance.lasers[i].speed
  // (highest-damage laser). Time to close a directional gap G:
  //   t_ticks = -120 * ln(1 - G/speed).
  let lastLaserSpeed = 100; // for display / __sblog
  // Damage-weighted average of the ship's laser speeds: each laser contributes
  // in proportion to its total damage (per-bullet damage x bullet count), so
  // higher-damage guns dominate. Single-laser ships just get that laser's speed.
  function myLaserSpeed(me) {
    try {
      const lasers = me && me.instance && me.instance.lasers;
      if (Array.isArray(lasers) && lasers.length) {
        let sw = 0, ssp = 0;
        for (const l of lasers) {
          if (!l || typeof l.speed !== 'number' || l.speed <= 0) continue;
          const def = l.type || {};
          const w = Math.max(0.001, num(l.damage) * (num(def.number) || 1));
          sw += w;
          ssp += w * l.speed;
        }
        if (sw > 0) { lastLaserSpeed = ssp / sw; return lastLaserSpeed; }
      }
    } catch {}
    return 100;
  }
  // Directional muzzle speed (world units/tick) for display.
  function myMuzzleSpeed(me) { return myLaserSpeed(me) / 120; }
  // Max travel before the bullet dies (server kills it at l11O1 ~ 63 units for
  // speed>=100; for slower lasers it dies at 120 frames = 0.632*speed units).
  function maxLaserRange(speed) { return speed >= 100 ? 63 : 0.632 * speed; }
  // Ticks for a bullet of this speed to close a directional gap G (null = OOR).
  function laserTimeToHit(G, speed) {
    if (G <= 0) return 0;
    if (G >= maxLaserRange(speed) || G >= speed) return null;
    return -120 * Math.log(1 - G / speed);
  }

  // Find the laser's position-over-time method (mangled `l0l0I`): it takes
  // (frame, outObj) and writes outObj.x/y. We identify it as the only 2-arg
  // prototype method whose output CHANGES with the frame argument. Cached.
  let laserPosMethod = null;
  function findLaserPosMethod(laser, frame) {
    if (laserPosMethod && typeof laser[laserPosMethod] === 'function') return laserPosMethod;
    let proto;
    try { proto = Object.getPrototypeOf(laser); } catch { return null; }
    for (const name of Object.getOwnPropertyNames(proto)) {
      if (name === 'constructor') continue;
      const fn = proto[name];
      if (typeof fn !== 'function' || fn.length !== 2) continue;
      try {
        // Sample near the laser's real age so the trajectory is still changing
        // (large frames saturate the curve to a constant).
        const a = { x: NaN, y: NaN }, b = { x: NaN, y: NaN };
        fn.call(laser, frame, a);
        fn.call(laser, frame + 30, b);
        if (Number.isFinite(a.x) && Number.isFinite(b.x) && (a.x !== b.x || a.y !== b.y)) {
          laserPosMethod = name; return name;
        }
      } catch {}
    }
    return null;
  }

  // Calibration logging: for each new laser WE fire, measure its REAL per-tick
  // world velocity by sampling its position method at frame f and f+1, subtract
  // the inherited ship velocity to get the directional speed, and compare to
  // my expected bullet speed. trueFactor = realDirSpeed / rawLaserSpeed is the
  // number that confirms the muzzle speed. Toggle via window.__sblog.calibrate.
  const loggedLaserIds = new Set();
  let AIM_CALIBRATE = true;
  function logBulletCalibration(world, me, meSt) {
    try {
      const lasers = world && world[W_LASERS];
      if (!Array.isArray(lasers) || !meSt) return;
      const frame = world[W_FRAME];
      if (!Number.isFinite(frame)) return;
      const myId = meSt.id;
      const svx = num(meSt[E_VX]), svy = num(meSt[E_VY]);
      const myMuz = myMuzzleSpeed(me); // derived muzzle speed for my ship
      for (const l of lasers) {
        if (!l || l.shipid !== myId) continue;
        const lid = l.id;
        if (lid == null || loggedLaserIds.has(lid)) continue;
        loggedLaserIds.add(lid);
        if (!AIM_CALIBRATE) continue;

        // TRUE model: the particle renderer uses speedratio = t.speed/100, so
        // muzzle = t.speed/120. Also sample the l0l0I sprite (the uniform ~0.83)
        // for contrast — verify t.speed / muzzle rise with the speed upgrade
        // while the sprite stays put.
        const raw = num(l.speed);
        const muzzle = raw / 120;
        let sprite = null;
        const m = findLaserPosMethod(l, frame);
        if (m) {
          const p0 = { x: 0, y: 0 }, p1 = { x: 0, y: 0 };
          l[m](frame, p0); l[m](frame + 1, p1);
          sprite = Math.hypot((p1.x - p0.x) - svx, (p1.y - p0.y) - svy);
        }
        console.log(
          `[sblog TRUE] laser#${lid} dmg=${num(l.damage)} | t.speed=${raw.toFixed(1)} ` +
          `=> muzzle=${muzzle.toFixed(4)} u/tick (speedratio=${(raw / 100).toFixed(3)}) | ` +
          `range≈${maxLaserRange(raw).toFixed(0)}u | ship.instance muzzle=${myMuz.toFixed(4)} | ` +
          `sprite(l0l0I)=${sprite != null ? sprite.toFixed(4) : 'n/a'}`
        );
      }
      if (loggedLaserIds.size > 1000) loggedLaserIds.clear();
    } catch {}
  }

  // Damage-weighted average laser mount, reduced to how far FORWARD of the ship
  // centre it sits. Each ship-type laser has a ship-local mount (x, y) — y is
  // longitudinal with -y = forward (e.g. Fly y = -1.365) — and fires `number`
  // bullets from it. We weight each mount by its total damage (per-bullet
  // damage x bullet count), average the positions, and return the forward
  // component (-avgY). Bullets leave from here, ~this many units nearer the
  // target than the ship centre.
  function mountForwardOffset(me) {
    const pf = (v) => { const n = parseFloat(v); return isFinite(n) ? n : 0; };
    try {
      const lasers = me && me.instance && me.instance.lasers;
      if (!Array.isArray(lasers) || !lasers.length) return 0;
      let sw = 0, sy = 0;
      for (const l of lasers) {
        const def = (l && l.type) || {};
        const w = Math.max(0, num(l.damage)) * (num(def.number) || 1);
        if (w <= 0) continue;
        sw += w;
        sy += w * pf(def.y);
      }
      return sw > 0 ? -(sy / sw) : 0; // forward is -y
    } catch { return 0; }
  }

  // Iterative lead solver: time-to-hit = distance / bulletSpeed, extrapolate
  // BOTH ships by their velocities over that time, then aim at the extrapolated
  // relative positions. Refined over 3 rounds for accuracy. Feeds the result to
  // the ship by dispatching a synthetic mouse move at the aim point (the game
  // aims toward the cursor's world position).
  function aimAtIntercept(me, meSt, enSt, P, rect, canvas, size) {
    const speed = myLaserSpeed(me);
    // Bullets leave from the damage-weighted mount, `foff` units forward of the
    // ship centre (roughly toward the target), so the gap the laser must close
    // is (ship-to-target distance - foff).
    const foff = mountForwardOffset(me);
    const myX = meSt.x, myY = meSt.y;
    const myVx = num(meSt[E_VX]), myVy = num(meSt[E_VY]);
    const enX = wrapNear(enSt.x, myX, size), enY = wrapNear(enSt.y, myY, size);
    const enVx = num(enSt[E_VX]), enVy = num(enSt[E_VY]);

    // 3-round intercept using the real decelerating laser trajectory
    // D(t) = speed*(1 - e^(-0.5*t_sec)); both ships extrapolated (inheritance).
    let t = 0;
    for (let i = 0; i < 3; i++) {
      const mxE = myX + myVx * t, myE = myY + myVy * t;
      const exE = enX + enVx * t, eyE = enY + enVy * t;
      const G = Math.hypot(exE - mxE, eyE - myE) - foff;
      const tt = laserTimeToHit(G, speed);
      if (tt == null) break; // out of range: keep last t (best effort)
      t = tt;
    }
    const mxF = myX + myVx * t, myF = myY + myVy * t;
    const exF = enX + enVx * t, eyF = enY + enVy * t;

    // Aim direction = enemyExtrap - myExtrap. The game derives aim from the
    // SCREEN CENTRE (the camera look-at point = camX/camY), not the ship's
    // screen position, so we place the synthetic cursor at camCentre + dir.
    const aimX = P.camX + (exF - mxF);
    const aimY = P.camY + (eyF - myF);
    const s = P.project(aimX, aimY, 0); // cursor unprojects to the z=0 plane
    if (!s.vis || !canvas) return;
    try {
      canvas.dispatchEvent(new MouseEvent('mousemove', {
        clientX: rect.left + s.x, clientY: rect.top + s.y,
        bubbles: true, cancelable: true, view: window
      }));
    } catch {}
  }

  window.addEventListener('keydown', (e) => { if (e.key === 'Shift') shiftHeld = true; }, true);
  window.addEventListener('keyup', (e) => {
    if (e.key === 'Shift') { shiftHeld = false; lockedId = null; }
  }, true);
  // Track the real cursor; while locked, swallow real moves so they don't fight
  // the aim. Our own synthetic moves are isTrusted=false and pass straight
  // through to the game.
  window.addEventListener('mousemove', (e) => {
    if (!e.isTrusted) return;
    lastMouseX = e.clientX; lastMouseY = e.clientY;
    if (shiftHeld && lockedId != null) { e.preventDefault(); e.stopImmediatePropagation(); }
  }, true);

  // ---- Z = forward thrust (and NOT the screenshot key) --------------------
  // starblast binds Z (keyCode 90) to "take screenshot". We swallow the real Z
  // so that never fires, and synthesize an up-arrow (keyCode 38) key event,
  // which runs the game's own thrust path (sets ship.IOIll.up and calls
  // Oll01() to sync to the server) — identical to holding up-arrow / right
  // click. keyCode is read-only on synthetic KeyboardEvents, so we force it.
  let zHeld = false;
  function dispatchKey(type, keyCode, codeName) {
    const ev = new KeyboardEvent(type, {
      bubbles: true, cancelable: true, view: window, key: 'ArrowUp', code: codeName
    });
    try {
      Object.defineProperty(ev, 'keyCode', { get: () => keyCode });
      Object.defineProperty(ev, 'which', { get: () => keyCode });
    } catch {}
    document.dispatchEvent(ev);
  }
  // The game draws its own white pointer (Cursor widget) at the mouse. We hide
  // it since we render our own crosshair — otherwise the aim-lock drags it onto
  // the target and it's confusing. Reached via game.display.screen -> <HUD>,
  // where the HUD field is mangled, so we find it by shape: the screen child
  // holding a `.cursor` with a boolean `.visible`. Re-scan when the screen
  // object changes (respawn / new round).
  let cursorScreen = null, gameCursor = null;
  function hideGameCursor(game) {
    try {
      const scr = game && game.display && game.display.screen;
      if (!scr) return;
      if (scr !== cursorScreen || !gameCursor) {
        cursorScreen = scr; gameCursor = null;
        for (const k of Object.getOwnPropertyNames(scr)) {
          const v = scr[k];
          if (v && typeof v === 'object' && v.cursor && typeof v.cursor.visible === 'boolean') {
            gameCursor = v.cursor; break;
          }
        }
      }
      if (gameCursor && gameCursor.visible !== false) gameCursor.visible = false;
    } catch {}
  }

  const isZ = (e) => e.code === 'KeyZ' || e.keyCode === 90;
  window.addEventListener('keydown', (e) => {
    if (!e.isTrusted || !isZ(e) || !capturedWorld) return;
    e.preventDefault();
    e.stopImmediatePropagation(); // block the game's Z screenshot
    if (!zHeld) { zHeld = true; dispatchKey('keydown', 38, 'ArrowUp'); }
  }, true);
  window.addEventListener('keyup', (e) => {
    if (!e.isTrusted || !isZ(e)) return;
    if (capturedWorld) { e.preventDefault(); e.stopImmediatePropagation(); }
    if (zHeld) { zHeld = false; dispatchKey('keyup', 38, 'ArrowUp'); }
  }, true);

  function drawTactical() {
    requestAnimationFrame(drawTactical);
    const cv = ensureCanvas();
    if (!cv) return;
    const ctx = cv._ctx;

    // Match the overlay to the game canvas's on-screen box every frame, so our
    // NDC->pixel mapping uses the same width/height/aspect the camera's
    // projection was built with, and the canvas sits exactly over it.
    const gc = findGameCanvas();
    const rect = gc ? gc.getBoundingClientRect()
                    : { left: 0, top: 0, width: window.innerWidth, height: window.innerHeight };
    const W = Math.max(1, rect.width);
    const H = Math.max(1, rect.height);
    const dpr = window.devicePixelRatio || 1;
    const bw = Math.round(W * dpr), bh = Math.round(H * dpr);
    if (cv.width !== bw || cv.height !== bh) { cv.width = bw; cv.height = bh; }
    cv.style.left = rect.left + 'px';
    cv.style.top = rect.top + 'px';
    cv.style.width = W + 'px';
    cv.style.height = H + 'px';
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0); // draw in CSS pixels

    ctx.clearRect(0, 0, W, H);
    if (!capturedWorld) return;

    let game;
    try { game = getGame(capturedWorld); } catch {}
    // Hide the game's own white pointer — we draw our own crosshair.
    if (game) hideGameCursor(game);

    // True mouse position. The aim-lock feeds the game a synthetic cursor at
    // the target, which drags the game's own white cursor away from where you
    // actually point — so draw your real cursor here, always, as a white
    // crosshair (this is also the point the target selection uses).
    {
      const mx = lastMouseX - rect.left, my = lastMouseY - rect.top;
      if (isFinite(mx) && isFinite(my)) {
        ctx.strokeStyle = shiftHeld ? 'rgba(255,255,255,0.95)' : 'rgba(255,255,255,0.6)';
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.arc(mx, my, 6, 0, Math.PI * 2);
        ctx.moveTo(mx - 11, my); ctx.lineTo(mx - 3, my);
        ctx.moveTo(mx + 3, my); ctx.lineTo(mx + 11, my);
        ctx.moveTo(mx, my - 11); ctx.lineTo(mx, my - 3);
        ctx.moveTo(mx, my + 3); ctx.lineTo(mx, my + 11);
        ctx.stroke();
      }
    }

    if (!tacticalOn) return;

    const cam = cameraRef;
    if (!cam || !cam.position || typeof cam.fov !== 'number') return;
    if (!game) return;

    let me, meSt;
    try {
      me = game[G_LOCAL];
      meSt = me && me[STATUS];
    } catch { return; }
    if (!looksLikeStatus(meSt)) return;

    // Log calibration data for each new laser we fire.
    logBulletCalibration(capturedWorld, me, meSt);

    const P = makeProjector(cam, W, H);
    const camX = P.camX, camY = P.camY;
    const size = typeof game.size === 'number' ? game.size : null;
    const selfId = Number.isFinite(meSt.id) ? meSt.id : null;

    // Ships render on the z = -radius plane (this.lI0I1.position.z =
    // -this.type.radius), not z = 0. Projecting at the true plane removes the
    // slight off-center scaling error.
    const zOf = (ship) => -((ship && ship.type && typeof ship.type.radius === 'number') ? ship.type.radius : 0);
    const meP = P.project(wrapNear(meSt.x, camX, size), wrapNear(meSt.y, camY, size), zOf(me));

    const frame = capturedWorld[W_FRAME];
    const shipById = capturedWorld[W_SHIPBYID];
    if (!shipById) return;

    // Collect visible, trustworthy enemies with their projected circles.
    const ents = [];
    for (const key of Object.keys(shipById)) {
      const entry = shipById[key];
      const ship = entryShip(entry);
      const st = ship && ship[STATUS];
      if (!looksLikeStatus(st)) continue;
      const id = Number.isFinite(st.id) ? st.id : Number(key);
      if (selfId != null && id === selfId) continue;
      if (st.alive === false) continue;
      if (isTeammate(st, meSt, game)) continue;

      // Same trustworthiness gate as the logger: skip stale ghosts.
      const last = st[ST_LASTUPDATE];
      if (Number.isFinite(frame) && Number.isFinite(last) && (frame - last) >= FRESH_FRAMES) continue;

      const zw = zOf(ship);
      const ex = wrapNear(st.x, camX, size);
      const ey = wrapNear(st.y, camY, size);
      const c = P.project(ex, ey, zw);
      if (!c.vis) continue;

      // Radius: project the ship's world radius so the circle scales with zoom.
      const R = (ship.type && typeof ship.type.radius === 'number') ? ship.type.radius : 3;
      const edge = P.project(ex + R, ey, zw);
      let rad = edge.vis ? Math.hypot(edge.x - c.x, edge.y - c.y) * 0.8 : 7;
      if (!isFinite(rad) || rad < 4.5) rad = 7;

      ents.push({ id, st, c, rad });
    }

    // Aim-lock: while Shift is held, lock the enemy whose circle is nearest the
    // cursor and steer the ship onto its predicted intercept.
    lockedId = null;
    if (shiftHeld && ents.length) {
      const mx = lastMouseX - rect.left, my = lastMouseY - rect.top;
      let best = null, bestD = Infinity;
      for (const e of ents) {
        const d = Math.hypot(e.c.x - mx, e.c.y - my);
        if (d < bestD) { bestD = d; best = e; }
      }
      if (best) {
        lockedId = best.id;
        aimAtIntercept(me, meSt, best.st, P, rect, gc, size);
      }
    }

    // Draw: the locked enemy in green, everyone else in red.
    for (const e of ents) {
      const locked = e.id === lockedId;
      ctx.lineWidth = locked ? 3 : 2;
      ctx.strokeStyle = locked ? 'rgba(45,230,95,0.95)' : 'rgba(255,45,45,0.92)';
      ctx.fillStyle = locked ? 'rgba(45,230,95,0.16)' : 'rgba(255,45,45,0.14)';

      if (meP.vis) {
        const dx = e.c.x - meP.x, dy = e.c.y - meP.y;
        const d = Math.hypot(dx, dy) || 1;
        ctx.beginPath();
        ctx.moveTo(meP.x, meP.y);
        ctx.lineTo(e.c.x - dx / d * e.rad, e.c.y - dy / d * e.rad);
        ctx.stroke();
      }

      ctx.beginPath();
      ctx.arc(e.c.x, e.c.y, e.rad, 0, Math.PI * 2);
      ctx.fill();
      ctx.stroke();
    }

    // True muzzle bullet speed (u/tick), printed just above your ship.
    if (meP.vis) {
      const label = myMuzzleSpeed(me).toFixed(3);
      const ly = meP.y - 16;
      ctx.font = '12px Menlo,Consolas,monospace';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'bottom';
      ctx.lineWidth = 3;
      ctx.strokeStyle = 'rgba(0,0,0,0.85)';
      ctx.strokeText(label, meP.x, ly);
      ctx.fillStyle = 'rgba(255,255,255,0.95)';
      ctx.fillText(label, meP.x, ly);
    }
  }

  window.addEventListener('keydown', (e) => {
    if (e.key !== ']') return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
    tacticalOn = !tacticalOn;
  }, true);

  requestAnimationFrame(drawTactical);

  // ---- Loop ---------------------------------------------------------------

  function sampleLoop() {
    const now = Date.now();
    if (!capturedWorld || !looksLikeWorld(capturedWorld)) {
      if (trapState.pending.length) flushPending();
      if (now - lastStatusAt > STATUS_MS) {
        post('status', { ok: false, message: 'Waiting to capture the game world. Load a match on starblast.io.', url: location.href });
        lastStatusAt = now;
      }
      return;
    }

    // Keep the scroll-zoom accessor installed on the current camera.
    try { const g = getGame(capturedWorld); if (g) hookCamera(g[G_SCREEN]); } catch {}

    let sample;
    try { sample = buildSample(capturedWorld); }
    catch (err) { sample = { reason: 'error:' + (err && err.message) }; }

    if (!sample || sample.reason) {
      const msg = {
        'no-game': 'World captured, but the game back-reference is missing — the bundle shape may have changed.',
        'no-player': 'World captured — join a match and spawn so the local ship exists.'
      }[sample?.reason] || `Sample failed: ${sample?.reason || 'unknown'}`;
      if (now - lastStatusAt > STATUS_MS) {
        post('status', { ok: false, reason: sample?.reason, message: msg, url: location.href });
        lastStatusAt = now;
      }
      return;
    }

    const signature = JSON.stringify({ self: sample.self, enemies: sample.enemies, projectiles: sample.projectiles });
    if (signature === lastSignature) return;
    lastSignature = signature;

    post('sample', sample);

    if (now - lastStatusAt > STATUS_MS) {
      post('status', {
        ok: true,
        message: 'Logging combat state.',
        selfId: sample.self.id,
        enemiesTracked: sample.enemies.length,
        projectilesInFlight: sample.projectiles.length,
        url: location.href
      });
      lastStatusAt = now;
    }
  }

  setInterval(sampleLoop, SAMPLE_MS);

  window.addEventListener('message', (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== SOURCE) return;
    if (data.type === 'clear-page-log') { lastSignature = ''; }
  });

  console.log(`[${SOURCE}] inject.js ready (MAIN world, ${Object.keys(SHIP_TYPES).length} ship types, ${Object.keys(WEAPON_TYPES).length} weapon types).`);
})();
