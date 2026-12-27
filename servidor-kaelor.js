#!/usr/bin/env node
/* ============================================================
   KAELOR: O REINO DOS CRISTAIS — Servidor relay multiplayer v3.3
   Sala para até 4 jogadores (você + irmãos + esposa).
   SINCRONIZADO: o anfitrião manda o retrato do mundo (inimigos,
   mapa, fase/onda) e todos veem o mesmo jogo; o dano dos
   convidados volta pro anfitrião validar.

   COMO RODAR (sem instalar nada, só Node.js):
     node servidor-kaelor.js
   Ele escuta na porta 8080 (ou na porta da variável PORT,
   que as hospedagens na nuvem definem sozinhas).

   NO JOGO (menu > Multiplayer):
     - Mesmo Wi-Fi de casa:  ws://IP-DO-PC:8080
       (ex.: ws://192.168.0.10:8080 — descubra o IP do PC
        com "ipconfig" no Windows ou "ip a" no Linux/Mac)
     - Pela internet: publique este arquivo numa hospedagem
       Node (Render, Railway, Fly.io, VPS...) e use o endereço
       seguro dela: wss://seu-servidor.exemplo.com

   O servidor NÃO roda o jogo: ele só repassa as mensagens
   entre os 4 aparelhos da sala (posição, herói, vida, ataques,
   habilidades, ultimate, inimigos/mapa/fase do anfitrião e o
   dano dos convidados). Funciona igual no Wi-Fi de casa
   (ws://IP:8080) e na internet/Render (wss://...onrender.com).
   ============================================================ */
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = process.env.PORT || 8080;
const MAX_PLAYERS = 4;
const MAX_PAYLOAD = 32768; /* retrato do mundo cabe folgado; maior que isso é descartada */
const SERVER_VERSION = '3.3';

/* salas: codigo -> Map<socket, jogador> (com room._world = ultimo
   retrato do mundo do anfitriao, p/ quem entrar atrasado) */
const rooms = new Map();

function cleanCode(v) {
  return String(v || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);
}
function cleanText(v, max) {
  return String(v == null ? '' : v).replace(/[<>&"']/g, '').slice(0, max || 24);
}
function roster(room) {
  return Array.from(room.values()).map(p => ({
    id: p.id, name: p.name, model: p.model, cls: p.cls,
    level: p.level, host: p.host
  }));
}
function send(sock, obj) {
  if (sock.destroyed) return;
  const data = Buffer.from(JSON.stringify(obj));
  let head;
  if (data.length < 126) {
    head = Buffer.from([0x81, data.length]);
  } else if (data.length < 65536) {
    head = Buffer.alloc(4);
    head[0] = 0x81; head[1] = 126; head.writeUInt16BE(data.length, 2);
  } else {
    head = Buffer.alloc(10);
    head[0] = 0x81; head[1] = 127; head.writeBigUInt64BE(BigInt(data.length), 2);
  }
  try { sock.write(Buffer.concat([head, data])); } catch (e) { /* socket morto */ }
}
function broadcast(room, obj, except) {
  room.forEach((p, sock) => { if (sock !== except) send(sock, obj); });
}
function leaveRoom(sock) {
  const code = sock._roomCode;
  if (!code) return;
  sock._roomCode = null;
  const room = rooms.get(code);
  if (!room) return;
  const was = room.get(sock);
  room.delete(sock);
  if (room.size === 0) { rooms.delete(code); return; }
  /* se o anfitrião saiu, o próximo da fila vira anfitrião e o
     retrato antigo some (o novo anfitrião manda o dele) */
  if (was && was.host) {
    room._world = null;
    const next = room.values().next().value;
    if (next) next.host = true;
  }
  broadcast(room, { t: 'roster', room: code, players: roster(room) });
  if (was) broadcast(room, { t: 'left', id: was.id, name: was.name });
}

function handleMessage(sock, msg) {
  if (!msg || typeof msg !== 'object') return;

  if (msg.t === 'create' || msg.t === 'join') {
    leaveRoom(sock);
    const code = cleanCode(msg.room);
    if (code.length < 4) { send(sock, { t: 'error', msg: 'Código da sala precisa de 4 a 8 letras/números.' }); return; }
    let room = rooms.get(code);
    if (msg.t === 'create' && room && room.size > 0) {
      send(sock, { t: 'error', msg: 'Já existe uma sala com esse código. Entre nela ou gere outro código.' });
      return;
    }
    if (msg.t === 'join' && !room) {
      send(sock, { t: 'error', msg: 'Sala ' + code + ' não encontrada. Confira o código e se o anfitrião já criou a sala.' });
      return;
    }
    if (!room) { room = new Map(); rooms.set(code, room); }
    if (room.size >= MAX_PLAYERS) {
      send(sock, { t: 'error', msg: 'Sala cheia: já tem 4 jogadores.' });
      return;
    }
    const p = (msg.player && typeof msg.player === 'object') ? msg.player : {};
    const player = {
      id: cleanText(p.id, 40) || crypto.randomUUID(),
      name: cleanText(p.name, 18) || 'Herói',
      model: cleanText(p.model, 20) || 'assassina',
      cls: cleanText(p.cls, 20) || 'assassino',
      level: Math.max(0, Math.min(99, Math.floor(+p.level) || 0)),
      host: room.size === 0
    };
    /* mesmo aparelho reconectando: troca a conexão antiga */
    room.forEach((old, oldSock) => {
      if (old.id === player.id && oldSock !== sock) {
        player.host = old.host;
        room.delete(oldSock);
        try { oldSock.destroy(); } catch (e) {}
      }
    });
    room.set(sock, player);
    sock._roomCode = code;
    sock._playerId = player.id;
    send(sock, { t: 'joined', room: code, you: player.id, host: player.host, players: roster(room), srv: SERVER_VERSION });
    /* entrou atrasado (jogo ja rolando): recebe o retrato atual
       do mundo na hora e cai no mesmo mapa/fase do grupo */
    if (!player.host && room._world) send(sock, room._world);
    broadcast(room, { t: 'roster', room: code, players: roster(room) }, sock);
    broadcast(room, { t: 'entered', id: player.id, name: player.name }, sock);
    console.log('[' + code + '] ' + player.name + ' entrou (' + room.size + '/4)');
    return;
  }

  const room = rooms.get(sock._roomCode || '');
  if (!room || !room.has(sock)) return;
  const me = room.get(sock);

  if (msg.t === 'profile') {
    const p = (msg.player && typeof msg.player === 'object') ? msg.player : {};
    if (p.name) me.name = cleanText(p.name, 18);
    if (p.model) me.model = cleanText(p.model, 20);
    if (p.cls) me.cls = cleanText(p.cls, 20);
    if (p.level != null) me.level = Math.max(0, Math.min(99, Math.floor(+p.level) || 0));
    broadcast(room, { t: 'roster', room: sock._roomCode, players: roster(room) });
    return;
  }
  if (msg.t === 'ping') { send(sock, { t: 'pong', at: msg.at }); return; }
  if (msg.t === 'world') {
    /* retrato do mundo: SO o anfitriao manda; fica guardado na
       sala p/ quem entrar atrasado e vai pros outros 3 */
    if (!me.host) return;
    msg.from = me.id;
    msg.name = me.name;
    room._world = msg;
    broadcast(room, msg, sock);
    return;
  }
  if (msg.t === 'event' && msg.kind === 'hostmenu') room._world = null;
  if (msg.t === 'state' || msg.t === 'event' || msg.t === 'hit') {
    /* repassa para os outros 3, carimbando quem mandou
       ('hit' = dano do convidado pro anfitriao validar) */
    msg.from = me.id;
    msg.name = me.name;
    broadcast(room, msg, sock);
    return;
  }
  if (msg.t === 'leave') { leaveRoom(sock); }
}

/* ---------- WebSocket mínimo (RFC 6455), sem dependências ---------- */
const server = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Kaelor multiplayer v' + SERVER_VERSION + ' (sincronizado): servidor relay no ar. Salas abertas: ' + rooms.size + '\n');
});
server.on('upgrade', (req, sock) => {
  const key = req.headers['sec-websocket-key'];
  if (!key) { sock.destroy(); return; }
  const accept = crypto.createHash('sha1')
    .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  sock.write(
    'HTTP/1.1 101 Switching Protocols\r\n' +
    'Upgrade: websocket\r\nConnection: Upgrade\r\n' +
    'Sec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  sock.setNoDelay(true);
  let buf = Buffer.alloc(0);
  let frags = [];
  sock.on('data', chunk => {
    buf = Buffer.concat([buf, chunk]);
    for (;;) {
      if (buf.length < 2) return;
      const fin = (buf[0] & 0x80) !== 0;
      const op = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let off = 2;
      if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); off = 4; }
      else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2)); off = 10;
      }
      if (len > MAX_PAYLOAD) { sock.destroy(); return; }
      const maskLen = masked ? 4 : 0;
      if (buf.length < off + maskLen + len) return;
      let payload = buf.slice(off + maskLen, off + maskLen + len);
      if (masked) {
        const mask = buf.slice(off, off + 4);
        payload = Buffer.from(payload);
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4];
      }
      buf = buf.slice(off + maskLen + len);
      if (op === 0x8) { try { sock.end(); } catch (e) {} return; }       /* close */
      if (op === 0x9) {                                                    /* ping -> pong */
        try { sock.write(Buffer.from([0x8a, 0])); } catch (e) {}
        continue;
      }
      if (op === 0x1 || op === 0x0) {                                      /* texto / continuação */
        frags.push(payload);
        if (fin) {
          const text = Buffer.concat(frags).toString('utf8');
          frags = [];
          try { handleMessage(sock, JSON.parse(text)); } catch (e) { /* JSON inválido: ignora */ }
        }
      }
    }
  });
  const bye = () => leaveRoom(sock);
  sock.on('close', bye);
  sock.on('error', bye);
});
/* faxina: sala vazia some; conexão morta cai fora */
setInterval(() => {
  rooms.forEach((room, code) => { if (room.size === 0) rooms.delete(code); });
}, 30000).unref();

server.listen(PORT, () => {
  console.log('⚔️  Kaelor multiplayer v' + SERVER_VERSION + ' sincronizado no ar na porta ' + PORT);
  console.log('   No jogo: menu > Multiplayer > servidor ws://IP-DO-PC:' + PORT);
});
