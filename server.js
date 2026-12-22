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
const WORLD_W = 1000;
const WORLD_H = 600;
const ARENA = { left: 170, right: 830, top: 450 }; // plataforma com bordas abertas
const GRAVITY = 1900;        // px/s²
const MOVE_SPEED = 280;      // px/s
const JUMP_SPEED = 780;      // px/s
const PUNCH_RANGE = 85;      // alcance do soco
const PUNCH_COOLDOWN = 0.45; // segundos
const MAX_PLAYERS = 4;
const COLORS = ['#ff5a5a', '#4da3ff', '#ffd23f', '#7be382'];
const SPAWNS = [300, 450, 600, 720];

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
    input: { left: false, right: false, jump: false, punch: false },
    punchTimer: 0,   // tempo restante da animação do soco
    punchCooldown: 0,
    stun: 0,         // tempo sem controle depois de apanhar
    wobble: Math.random() * Math.PI * 2,
  };
}

function resetRound(room, message) {
  let i = 0;
  for (const p of room.players.values()) {
    p.x = SPAWNS[i % SPAWNS.length];
    p.y = ARENA.top - 90;
    p.vx = 0; p.vy = 0;
    p.alive = true;
    p.stun = 0;
    p.facing = i % 2 === 0 ? 1 : -1;
    i++;
  }
  room.phase = 'playing';
  room.message = message || '';
  room.messageTimer = message ? 2.5 : 0;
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
    if (room.roundTimer <= 0) resetRound(room, 'Nova rodada! Empurra todo mundo! 💪');
    return;
  }

  for (const p of room.players.values()) {
    if (!p.alive) continue;
    if (p.punchCooldown > 0) p.punchCooldown -= dt;
    if (p.punchTimer > 0) p.punchTimer -= dt;
    if (p.stun > 0) p.stun -= dt;

    const canControl = p.stun <= 0;
    // Andar
    if (canControl && p.input.left) { p.vx = -MOVE_SPEED; p.facing = -1; }
    else if (canControl && p.input.right) { p.vx = MOVE_SPEED; p.facing = 1; }
    else if (p.onGround) p.vx *= 0.7; // atrito no chão

    // Pular
    if (canControl && p.input.jump && p.onGround) {
      p.vy = -JUMP_SPEED;
      p.onGround = false;
    }

    // Soco / empurrão
    if (canControl && p.input.punch && p.punchCooldown <= 0) {
      p.punchCooldown = PUNCH_COOLDOWN;
      p.punchTimer = 0.22;
      for (const other of room.players.values()) {
        if (other === p || !other.alive) continue;
        const dx = other.x - p.x;
        const dy = Math.abs(other.y - p.y);
        const inFront = Math.sign(dx) === p.facing || Math.abs(dx) < 25;
        if (inFront && Math.abs(dx) <= PUNCH_RANGE && dy < 80) {
          other.vx = p.facing * 560;
          other.vy = -300;
          other.onGround = false;
          other.stun = 0.45;
        }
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
    arena: ARENA,
    players: [...room.players.values()].map((p) => ({
      id: p.id, name: p.name, color: p.color,
      x: Math.round(p.x), y: Math.round(p.y),
      vx: Math.round(p.vx), vy: Math.round(p.vy),
      facing: p.facing, alive: p.alive, wins: p.wins,
      punching: p.punchTimer > 0, wobble: p.wobble,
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
      const newRoom = { code, players: new Map(), phase: 'playing', message: '', messageTimer: 0, roundTimer: 0 };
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
    }
  });

  ws.on('close', () => {
    if (room && player) {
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
