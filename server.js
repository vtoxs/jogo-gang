// Jogo estilo Gang Beasts com servidor — salas por código, física no servidor.
// Rode com: npm install && npm start
const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer } = require('ws');

const PORT = process.env.PORT || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

// ---------- Servidor HTTP (entrega a página do jogo) ----------
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.svg': 'image/svg+xml',
};

const server = http.createServer((req, res) => {
  let urlPath = decodeURIComponent(req.url.split('?')[0]);
  if (urlPath === '/') urlPath = '/index.html';
  const filePath = path.join(PUBLIC_DIR, urlPath);
  // Não deixa sair da pasta public
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); return res.end('Proibido');
  }
  fs.readFile(filePath, (err, data) => {
    if (err) { res.writeHead(404); return res.end('Não encontrado'); }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(filePath)] || 'application/octet-stream' });
    res.end(data);
  });
});

// ---------- Constantes do jogo ----------
const WORLD_W = 1300;
const WORLD_H = 600;
const ARENA = { left: 140, right: 1160, top: 450 }; // plataforma maior, bordas abertas
const GRAVITY = 1900;        // px/s²
const MOVE_SPEED = 300;      // px/s
const JUMP_SPEED = 780;      // px/s
const PUNCH_RANGE = 85;      // alcance do soco
const PUNCH_COOLDOWN = 0.45; // segundos
const KICK_RANGE = 100;      // alcance do chute
const KICK_COOLDOWN = 1.1;   // chute é forte, mas demora pra usar de novo
const GRAB_RANGE = 95;       // alcance do agarrar
const GRAB_COOLDOWN = 1.6;   // segundos
const GRAB_HOLD_TIME = 0.65; // tempo segurando antes de arremessar
const MAX_PLAYERS = 4;
const COLORS = ['#ff5a5a', '#4da3ff', '#ffd23f', '#7be382'];
const SPAWNS = [380, 560, 740, 920];

// Mapas sorteados a cada rodada. friction = quanto a velocidade fica ao parar
// (perto de 1 = escorrega mais). Neve é escorregadia de propósito!
const MAPS = [
  { id: 'ilha',   name: 'Ilha 🌳',   friction: 0.7 },
  { id: 'praia',  name: 'Praia 🏖️',  friction: 0.7 },
  { id: 'vulcao', name: 'Vulcão 🌋', friction: 0.7 },
  { id: 'neve',   name: 'Neve ❄️',   friction: 0.94 },
];

function pickMap(room) {
  // Sorteia um mapa diferente do atual (não repete duas rodadas seguidas)
  let map;
  do {
    map = MAPS[Math.floor(Math.random() * MAPS.length)];
  } while (room.map && map.id === room.map.id && MAPS.length > 1);
  room.map = map;
  return map;
}

const rooms = new Map(); // código -> sala
let nextId = 1;

function makeCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let code;
  do {
    code = Array.from({ length: 4 }, () => letters[Math.floor(Math.random() * letters.length)]).join('');
  } while (rooms.has(code));
  return code;
}

function cleanName(name) {
  const n = String(name || '').trim().slice(0, 14);
  return n || 'Jogador';
}

function newPlayer(ws, name, room) {
  const slot = room.players.size;
  return {
    id: nextId++,
    ws,
    name: cleanName(name),
    color: COLORS[slot % COLORS.length],
    x: SPAWNS[slot % SPAWNS.length],
    y: ARENA.top - 90,
    vx: 0, vy: 0,
    facing: slot % 2 === 0 ? 1 : -1,
    onGround: false,
    alive: true,
    wins: 0,
    input: { left: false, right: false, jump: false, punch: false, kick: false, grab: false },
    punchTimer: 0,   // tempo restante da animação do soco
    punchCooldown: 0,
    kickTimer: 0,    // tempo restante da animação do chute
    kickCooldown: 0,
    grabTimer: 0,    // tempo restante da animação de agarrar
    grabCooldown: 0,
    grabbingId: null, // quem este jogador está segurando
    grabbedById: null, // quem está segurando este jogador
    throwTimer: 0,   // tempo até arremessar quem está agarrado
    stun: 0,         // tempo sem controle depois de apanhar
    wobble: Math.random() * Math.PI * 2,
  };
}

function resetRound(room, message) {
  const map = pickMap(room); // mapa novo (aleatório) a cada rodada
  let i = 0;
  for (const p of room.players.values()) {
    p.x = SPAWNS[i % SPAWNS.length];
    p.y = ARENA.top - 90;
    p.vx = 0; p.vy = 0;
    p.alive = true;
    p.stun = 0;
    p.grabbingId = null;
    p.grabbedById = null;
    p.throwTimer = 0;
    p.facing = i % 2 === 0 ? 1 : -1;
    i++;
  }
  room.phase = 'playing';
  room.message = message || `Mapa: ${map.name} — Empurra todo mundo! 💪`;
  room.messageTimer = 2.5;
}

function alivePlayers(room) {
  return [...room.players.values()].filter((p) => p.alive);
}

function endRound(room, winner) {
  room.phase = 'roundEnd';
  room.roundTimer = 3;
  if (winner) {
    winner.wins++;
    room.message = `${winner.name} venceu a rodada! 🏆`;
  } else {
    room.message = 'Ninguém sobrou! Empate 😅';
  }
  room.messageTimer = 3;
}

// ---------- Física (roda no servidor, ~30x por segundo) ----------
function tickRoom(room, dt) {
  if (room.messageTimer > 0) {
    room.messageTimer -= dt;
    if (room.messageTimer <= 0 && room.phase === 'playing') room.message = '';
  }

  if (room.phase === 'roundEnd') {
    room.roundTimer -= dt;
    if (room.roundTimer <= 0) resetRound(room);
    return;
  }

  const friction = room.map ? room.map.friction : 0.7;
  const slippery = friction > 0.85; // neve: acelera e freia devagar

  for (const p of room.players.values()) {
    if (!p.alive) continue;
    if (p.punchCooldown > 0) p.punchCooldown -= dt;
    if (p.punchTimer > 0) p.punchTimer -= dt;
    if (p.kickCooldown > 0) p.kickCooldown -= dt;
    if (p.kickTimer > 0) p.kickTimer -= dt;
    if (p.grabCooldown > 0) p.grabCooldown -= dt;
    if (p.grabTimer > 0) p.grabTimer -= dt;
    if (p.stun > 0) p.stun -= dt;

    // Está agarrado: fica preso na frente de quem agarrou, sem controle
    if (p.grabbedById !== null) {
      const grabber = room.players.get(p.grabbedById);
      if (!grabber || !grabber.alive || grabber.y > WORLD_H + 40) {
        p.grabbedById = null;
        if (grabber) grabber.grabbingId = null;
      } else {
        p.x = grabber.x + grabber.facing * 58;
        p.y = grabber.y - 14;
        p.vx = 0; p.vy = 0;
        p.onGround = false;
        p.stun = Math.max(p.stun, 0.2);
        continue;
      }
    }

    // Está segurando alguém: conta o tempo e arremessa
    if (p.grabbingId !== null) {
      const victim = room.players.get(p.grabbingId);
      p.throwTimer -= dt;
      if (!victim || !victim.alive) {
        p.grabbingId = null;
      } else if (p.throwTimer <= 0) {
        victim.grabbedById = null;
        victim.vx = p.facing * 780;
        victim.vy = -460;
        victim.onGround = false;
        victim.stun = 0.55;
        p.grabbingId = null;
        room.message = `${p.name} arremessou ${victim.name}! 🤾`;
        room.messageTimer = 2;
      }
    }

    const canControl = p.stun <= 0; // pode andar segurando alguém, pra levar até a borda!
    const canAttack = canControl && p.grabbingId === null;
    // Andar (na neve, acelera escorregando)
    if (canControl && (p.input.left || p.input.right)) {
      const dir = p.input.left ? -1 : 1;
      p.facing = dir;
      if (slippery && p.onGround) {
        p.vx += (dir * MOVE_SPEED - p.vx) * Math.min(1, dt * 4);
      } else {
        p.vx = dir * MOVE_SPEED;
      }
    } else if (p.onGround) p.vx *= friction; // atrito no chão (neve escorrega!)

    // Pular
    if (canControl && p.input.jump && p.onGround) {
      p.vy = -JUMP_SPEED;
      p.onGround = false;
    }

    // Acha o oponente na frente, dentro do alcance
    const targetInFront = (range) => {
      let best = null;
      for (const other of room.players.values()) {
        if (other === p || !other.alive || other.grabbedById !== null) continue;
        const dx = other.x - p.x;
        const dy = Math.abs(other.y - p.y);
        const inFront = Math.sign(dx) === p.facing || Math.abs(dx) < 25;
        if (inFront && Math.abs(dx) <= range && dy < 85) {
          if (!best || Math.abs(dx) < Math.abs(best.x - p.x)) best = other;
        }
      }
      return best;
    };

    // Soco / empurrão
    if (canAttack && p.input.punch && p.punchCooldown <= 0) {
      p.punchCooldown = PUNCH_COOLDOWN;
      p.punchTimer = 0.22;
      const other = targetInFront(PUNCH_RANGE);
      if (other) {
        other.vx = p.facing * 560;
        other.vy = -300;
        other.onGround = false;
        other.stun = 0.45;
      }
    }

    // Chute: empurrão bem mais forte, mas demora pra usar de novo
    if (canAttack && p.input.kick && p.kickCooldown <= 0) {
      p.kickCooldown = KICK_COOLDOWN;
      p.kickTimer = 0.32;
      const other = targetInFront(KICK_RANGE);
      if (other) {
        other.vx = p.facing * 900;
        other.vy = -420;
        other.onGround = false;
        other.stun = 0.65;
      }
    }

    // Agarrar: segura o oponente e arremessa na direção que está olhando
    if (canAttack && p.input.grab && p.grabCooldown <= 0) {
      p.grabCooldown = GRAB_COOLDOWN;
      p.grabTimer = GRAB_HOLD_TIME + 0.15;
      const other = targetInFront(GRAB_RANGE);
      if (other) {
        p.grabbingId = other.id;
        p.throwTimer = GRAB_HOLD_TIME;
        other.grabbedById = p.id;
        other.vx = 0; other.vy = 0;
        other.onGround = false;
        other.stun = GRAB_HOLD_TIME + 0.4;
      }
    }

    // Gravidade e movimento
    p.vy += GRAVITY * dt;
    p.x += p.vx * dt;
    p.y += p.vy * dt;

    // Chão da arena (só dentro das bordas; fora, cai!)
    p.onGround = false;
    if (p.x > ARENA.left && p.x < ARENA.right && p.y >= ARENA.top - 45 && p.vy >= 0) {
      p.y = ARENA.top - 45;
      p.vy = 0;
      p.onGround = true;
    }

    // Caiu fora da arena
    if (p.y > WORLD_H + 80) {
      p.alive = false;
      const rest = alivePlayers(room);
      if (room.players.size >= 2 && rest.length <= 1) {
        endRound(room, rest[0] || null);
      } else if (room.players.size === 1) {
        room.message = `${p.name} caiu! Treinando sozinho 😄`;
        room.messageTimer = 2.5;
        p.x = SPAWNS[0]; p.y = ARENA.top - 90; p.vx = 0; p.vy = 0; p.alive = true;
      } else {
        room.message = `${p.name} caiu! 😱`;
        room.messageTimer = 2.5;
      }
    }
  }
}

function broadcast(room) {
  const state = JSON.stringify({
    type: 'state',
    code: room.code,
    phase: room.phase,
    message: room.message,
    map: room.map ? room.map.id : 'ilha',
    mapName: room.map ? room.map.name : 'Ilha 🌳',
    arena: ARENA,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, color: p.color,
      x: Math.round(p.x), y: Math.round(p.y),
      vx: Math.round(p.vx), vy: Math.round(p.vy),
      facing: p.facing, alive: p.alive, wins: p.wins,
      punching: p.punchTimer > 0,
      kicking: p.kickTimer > 0,
      grabbing: p.grabbingId !== null || p.grabTimer > 0,
      grabbed: p.grabbedById !== null,
      wobble: p.wobble,
    })),
  });
  for (const p of room.players.values()) {
    if (p.ws.readyState === 1) p.ws.send(state);
  }
}

setInterval(() => {
  const dt = 1 / 30;
  for (const [code, room] of rooms) {
    if (room.players.size === 0) { rooms.delete(code); continue; }
    tickRoom(room, dt);
    broadcast(room);
  }
}, 1000 / 30);

// ---------- WebSocket (salas e controles) ----------
const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  let room = null;
  let player = null;

  const send = (obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };

  function enterRoom(targetRoom, name) {
    room = targetRoom;
    player = newPlayer(ws, name, room);
    room.players.set(player.id, player);
    send({ type: 'joined', code: room.code, youId: player.id });
    room.message = `${player.name} entrou na sala!`;
    room.messageTimer = 2.5;
  }

  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }

    if (msg.type === 'create' && !room) {
      const code = makeCode();
      const newRoom = { code, players: new Map(), phase: 'playing', message: '', messageTimer: 0, roundTimer: 0, map: null };
      pickMap(newRoom); // mapa da primeira rodada
      rooms.set(code, newRoom);
      enterRoom(newRoom, msg.name);
    } else if (msg.type === 'join' && !room) {
      const code = String(msg.code || '').trim().toUpperCase();
      const target = rooms.get(code);
      if (!target) return send({ type: 'error', message: 'Sala não encontrada. Confere o código!' });
      if (target.players.size >= MAX_PLAYERS) return send({ type: 'error', message: 'Essa sala já tá cheia (máx. 4 jogadores).' });
      enterRoom(target, msg.name);
    } else if (msg.type === 'input' && player) {
      player.input.left = !!msg.left;
      player.input.right = !!msg.right;
      player.input.jump = !!msg.jump;
      player.input.punch = !!msg.punch;
      player.input.kick = !!msg.kick;
      player.input.grab = !!msg.grab;
    }
  });

  ws.on('close', () => {
    if (room && player) {
      for (const p of room.players.values()) {
        if (p.grabbingId === player.id) p.grabbingId = null;
        if (p.grabbedById === player.id) p.grabbedById = null;
      }
      room.players.delete(player.id);
      room.message = `${player.name} saiu da sala.`;
      room.messageTimer = 2.5;
      // Se sobrou só um no meio da rodada, ele vence
      const rest = alivePlayers(room);
      if (room.phase === 'playing' && room.players.size >= 1 && rest.length === 1 && room.players.size === 1) {
        resetRound(room, 'Esperando outro jogador entrar…');
      }
    }
  });
});

server.listen(PORT, () => {
  console.log(`🎮 Jogo rodando em http://localhost:${PORT}`);
  console.log('Compartilhe esse endereço (ou o link da hospedagem) com seus amigos!');
});
