// Caboo multiplayer server
const express = require('express');
const http = require('http');
const path = require('path');
const { Server } = require('socket.io');

const app = express();
const server = http.createServer(app);
const io = new Server(server);
app.use(express.static(path.join(__dirname, 'public')));

const PORT = process.env.PORT || 3000;
const MAX_PLAYERS = 6;
const rooms = new Map();

// ---------- Cards ----------
const SUITS = ['♠', '♥', '♦', '♣'];
const RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];

function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

let cardIdSeq = 0;
function makeDeck() {
  const d = [];
  let id = cardIdSeq; cardIdSeq += 54;
  for (const s of SUITS) for (const r of RANKS) d.push({ id: id++, rank: r, suit: s, red: s === '♥' || s === '♦' });
  d.push({ id: id++, rank: 'JK', suit: '★', red: false });
  d.push({ id: id++, rank: 'JK', suit: '★', red: true });
  return shuffle(d);
}

// A = 1, 2-10 = face value, J/Q/black K = 10, red K = -1, Joker = -2
function cardValue(c) {
  if (c.rank === 'JK') return -2;
  if (c.rank === 'A') return 1;
  if (c.rank === 'K') return c.red ? -1 : 10;
  if (c.rank === 'J' || c.rank === 'Q') return 10;
  return Number(c.rank);
}

function cardPower(c) {
  switch (c.rank) {
    case '7': case '8': return 'peek';
    case '9': case '10': return 'spy';
    case 'J': return 'blind';
    case 'Q': return 'queen';
    case 'K': return 'king';
    default: return null;
  }
}

// ---------- Helpers ----------
function genCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let c;
  do { c = Array.from({ length: 5 }, () => chars[Math.floor(Math.random() * chars.length)]).join(''); }
  while (rooms.has(c));
  return c;
}
const genId = () => Math.random().toString(36).slice(2, 10);

function log(room, msg) {
  room.log.push(msg);
  if (room.log.length > 40) room.log.shift();
}

// The deck never runs out: when it's empty a fresh shuffled deck is added
function drawFromDeck(room) {
  if (room.deck.length === 0) {
    room.deck = makeDeck();
    log(room, '🃏 New deck shuffled in.');
  }
  return room.deck.pop();
}

// A hand position sent by a client must be a real index into that hand
const okSlot = (hand, s) => Number.isInteger(s) && s >= 0 && s < hand.length;

function playerByToken(room, token) { return room.players.find(p => p.token === token); }
function idx(room, p) { return room.players.indexOf(p); }

function emitTo(p, ev, data) {
  if (p.bot) return p.bot.receive(ev, data);
  if (p.socketId) io.to(p.socketId).emit(ev, data);
}

// Tell every client in the room about a card movement so it can animate it
function anim(room, a) { io.to(room.code).emit('anim', a); }

function reveal(p, items) {
  // items: [{pid, slot, card}]
  emitTo(p, 'reveal', items);
}

// ---------- State view ----------
function viewFor(room, me) {
  const isTurn = room.phase === 'play' && room.players[room.turn] === me;
  return {
    code: room.code,
    phase: room.phase,
    round: room.round,
    hostId: room.hostId,
    myId: me.id,
    turnId: room.players[room.turn] ? room.players[room.turn].id : null,
    caboCallerId: room.caboCaller != null ? room.players[room.caboCaller].id : null,
    deckCount: room.deck.length,
    discardTop: room.discard.length ? (room.phase === 'peek' ? { hidden: true } : room.discard[room.discard.length - 1]) : null,
    mustGive: me.mustGive ? { toId: me.mustGive.toId } : null,
    looks: (room.looks || []).map(l => ({ byId: l.by, pid: l.pid, slot: l.slot })),
    marks: (room.marks || []).map(m => ({ pid: m.pid, slot: m.slot })),
    caboWhy: room.phase === 'play' ? (room.caboCaller != null ? 'Caboo has already been called' : caboBlocked(room, me)) : null,
    noSnap: room.noSnap === me.id,
    canCabo: room.phase === 'play' && room.caboCaller == null && !caboBlocked(room, me),
    firstLapDone: firstLapDone(room),
    powerPending: room.phase === 'play' && room.players[room.turn] === me && !!room.pending,
    snap: room.snap ?{ byId: room.snap.by, count: room.snap.count, closed: room.snap.closed } : null,
    // A card drawn from the deck stays face down: the player either replaces one of
    // their cards with it unseen, or flips it and must discard it.
    drawn: isTurn && room.drawn ? (room.drawnFrom === 'discard' ? room.drawn : { hidden: true }) : null,
    drawnFrom: room.drawn ? room.drawnFrom : null,
    someoneDrew: !!room.drawn,
    pending: room.pending ? { type: room.pending.type, step: room.pending.step || 'choose' } : null,
    players: room.players.map(p => ({
      id: p.id, name: p.name, avatar: p.avatar, score: p.score,
      connected: !!p.socketId, ready: p.ready, bot: !!p.isBot,
      slots: p.hand.map(c => !!c),
    })),
    results: room.results,
    log: room.log.slice(-12),
  };
}

function broadcast(room) {
  for (const p of room.players) emitTo(p, 'state', viewFor(room, p));
  for (const p of room.players) if (p.bot) p.bot.schedule();
}

// ---------- Game flow ----------
function startRound(room) {
  room.round += 1;
  room.deck = makeDeck();
  room.discard = [];
  room.drawn = null;
  room.pending = null;
  room.caboCaller = null;
  room.results = null;
  for (const p of room.players) {
    p.hand = [drawFromDeck(room), drawFromDeck(room), drawFromDeck(room), drawFromDeck(room)];
    p.ready = false;
    if (p.bot) p.bot.known.clear();
  }
  // Starting discard stays face down during the peek phase; it flips for
  // everyone at once when play begins, so snapping is fair.
  room.discard.push(drawFromDeck(room));
  resetSnap(room);
  room.looks = [];
  for (const p of room.players) { p.mustGive = null; p.turnsPlayed = 0; }
  room.turn = (room.round - 1) % room.players.length;
  room.marks = []; room.turnNo = 0;
  room.phase = 'peek';
  log(room, `Round ${room.round} — memorise your bottom two cards!`);
  for (const p of room.players) sendPeek(room, p);
}

// ---------- Snap claim ----------
// Each card that lands on the discard pile opens one snap chance. The first
// player to hit Snap owns it: no cancelling, they must snap at least one card
// (they may snap several matching cards), then press Done. Nobody else can
// snap that card, and turns pause while the snap is in progress.
const SNAP_MS = 15000;
function snapping(room) { return !!(room.snap && !room.snap.closed); }
// Power vs snap on the same discard: use the power → you can't snap that card
// (room.noSnap); snap while your power is pending → the power is lost and your
// turn ends when the snap finishes (snap.endsTurnOf).
// (also called whenever a new card lands on top of the discard pile)
function resetSnap(room) { if (room.snap) clearTimeout(room.snap.timer); room.snap = null; room.noSnap = null; room.lastDiscardAt = Date.now(); }
function closeSnap(room) {
  const s = room.snap;
  if (!s || s.closed) return;
  clearTimeout(s.timer);
  s.closed = true;
  const cur = room.players[room.turn];
  if (s.endsTurnOf && room.phase === 'play' && cur && cur.id === s.endsTurnOf) endTurn(room);
}

const slotName = i => String.fromCharCode(65 + i);
// Highlight a hand slot that just changed, so everyone can see what moved
function mark(room, pid, slot) {
  room.marks = (room.marks || []).filter(m => !(m.pid === pid && m.slot === slot));
  room.marks.push({ pid, slot, t: room.turnNo || 0 });
}

function giveCard(room, giver, slot) {
  const card = giver.hand[slot];
  const target = room.players.find(p => p.id === giver.mustGive.toId);
  if (!card || !target) { giver.mustGive = null; return; }
  let to = giver.mustGive.slot;              // fill the gap the snapped card left
  if (target.hand[to]) { to = target.hand.indexOf(null); if (to < 0) to = target.hand.length; }
  anim(room, { type: 'give', from: { pid: giver.id, slot }, to: { pid: target.id, slot: to } });
  dropLooks(room, target.id, to);
  moveLooks(room, { pid: giver.id, slot }, { pid: target.id, slot: to });
  giver.hand[slot] = null;
  target.hand[to] = card;
  mark(room, target.id, to);
  giver.mustGive = null;
  log(room, `${giver.name} gave ${target.name} a card (into slot ${slotName(to)}).`);
}

function snapTimeout(room, s) {
  if (room.snap !== s || s.closed) return;
  const p = room.players.find(x => x.id === s.by);
  if (!p) return closeSnap(room);
  if (p.mustGive) giveCard(room, p, p.hand.findIndex(Boolean));
  if (checkOutOfCards(room)) return broadcast(room);
  if (s.count === 0) {
    const pen = drawFromDeck(room);
    if (pen) { p.hand.push(pen); mark(room, p.id, p.hand.length - 1); }
    log(room, `⏱ ${p.name} hit Snap but snapped nothing — ${pen ? `penalty card (slot ${slotName(p.hand.length - 1)})` : 'no cards left for a penalty'}.`);
  } else {
    log(room, `⏱ ${p.name}'s snap is over.`);
  }
  closeSnap(room);
  broadcast(room);
}

// ---------- "Being looked at" stamps ----------
// When someone spies on (9/10) or King-looks at an opponent's card, everyone
// sees a stamp on that card until the looker presses "Done — flip back".
function dropLooks(room, pid, slot) { room.looks = (room.looks || []).filter(l => !(l.pid === pid && l.slot === slot)); }
function moveLooks(room, from, to) {
  for (const l of room.looks || []) {
    if (l.pid === from.pid && l.slot === from.slot) { l.pid = to.pid; l.slot = to.slot; l._moved = true; }
    else if (l.pid === to.pid && l.slot === to.slot && !l._moved) { l.pid = from.pid; l.slot = from.slot; l._moved = true; }
  }
  for (const l of room.looks || []) delete l._moved;
}

function beginPlay(room) {
  room.phase = 'play';
  resetSnap(room);
  const top = room.discard[room.discard.length - 1];
  if (top) log(room, `Starting card flipped: ${label(top)} — snap if you can!`);
  if (!room.players[room.turn].socketId) room.turn = nextActiveIndex(room, room.turn);
  log(room, `${room.players[room.turn].name} goes first.`);
}

function sendPeek(room, p) {
  reveal(p, [2, 3].map(s => ({ pid: p.id, slot: s, card: p.hand[s], sticky: true })));
}

function nextActiveIndex(room, from) {
  const n = room.players.length;
  for (let k = 1; k <= n; k++) {
    const i = (from + k) % n;
    // Never skip the Cabo caller (that ends the round), skip disconnected players otherwise
    if (room.players[i].socketId || i === room.caboCaller) return i;
  }
  return (from + 1) % n;
}

// Caboo can't be called during the first round of turns: everyone (still
// connected) must have finished at least one turn.
function firstLapDone(room) {
  return room.players.every(p => (p.turnsPlayed || 0) >= 1 || !p.socketId);
}

// Why a player can't call Caboo right now (null = they can)
function caboBlocked(room, p) {
  if (!firstLapDone(room)) return "Caboo can't be called in the first round";
  if (room.players[room.turn] === p) return 'Finish your turn first — call Caboo after you play';
  if (!(p.turnsPlayed >= 1)) return 'Play a turn first';
  if (room.players[nextActiveIndex(room, idx(room, p))] !== room.players[room.turn]) return 'Call Caboo right after your turn, while the next player is playing';
  if (p.mustGive || (room.snap && !room.snap.closed && room.snap.by === p.id)) return 'Finish your snap first';
  return null;
}

function endTurn(room) {
  const cur = room.players[room.turn];
  if (cur) {
    cur.turnsPlayed = (cur.turnsPlayed || 0) + 1;
  }
  room.pending = null;
  room.drawn = null;
  room.drawnFrom = null;
  room.turnNo = (room.turnNo || 0) + 1;
  room.marks = (room.marks || []).filter(m => m.t >= room.turnNo - 1);
  room.turn = nextActiveIndex(room, room.turn);
  if (room.caboCaller != null && room.turn === room.caboCaller) endRound(room);
}

// Anyone left with no cards (after snapping / giving) wins the round on the spot
function checkOutOfCards(room) {
  if (room.phase !== 'play' || room.players.some(p => p.mustGive)) return false;
  const out = room.players.filter(p => !p.hand.some(Boolean));
  if (!out.length) return false;
  room.outWinners = out.map(p => p.id);
  log(room, `🏆 ${out.map(p => p.name).join(' & ')} ${out.length > 1 ? 'are' : 'is'} out of cards and ${out.length > 1 ? 'win' : 'wins'} the round!`);
  endRound(room);
  return true;
}

function endRound(room) {
  resetSnap(room);
  for (const p of room.players) p.mustGive = null;
  room.phase = 'roundEnd';
  const totals = room.players.map(p => p.hand.filter(Boolean).reduce((s, c) => s + cardValue(c), 0));
  const min = Math.min(...totals);
  const results = room.players.map((p, i) => {
    let added = totals[i];
    let note = (room.outWinners || []).includes(p.id) ? '🏆 Out of cards — wins the round!' : '';
    if (i === room.caboCaller && !(room.outWinners || []).includes(p.id)) {
      if (totals[i] <= min) { added = 0; note = 'Called Caboo and won — 0 points!'; }
      else { added = totals[i] + 10; note = 'Called Caboo but was not lowest — +10 penalty'; }
    }
    p.score += added;
    if (p.score === 100) { p.score = 50; note += (note ? ' · ' : '') + 'Hit exactly 100 → back to 50!'; }
    return { id: p.id, name: p.name, avatar: p.avatar, hand: p.hand.filter(Boolean), total: totals[i], added, score: p.score, note };
  });
  const over = room.players.some(p => p.score > 100);
  if (over) {
    room.phase = 'gameOver';
    const best = Math.min(...room.players.map(p => p.score));
    const winners = room.players.filter(p => p.score === best).map(p => p.name);
    log(room, `Game over! Winner: ${winners.join(' & ')}`);
  } else {
    log(room, `Round ${room.round} finished.`);
  }
  room.results = results;
  room.outWinners = null;
}

function validOpp(room, me, opp) {
  if (!opp) return null;
  const target = room.players.find(p => p.id === opp.pid);
  if (!target || target === me) return null;
  if (idx(room, target) === room.caboCaller) return null; // caller's hand is locked
  if (!okSlot(target.hand, opp.slot) || !target.hand[opp.slot]) return null;
  return target;
}

// ---------- Socket handlers ----------
io.on('connection', socket => setupClient(socket));

// One client connection (a real socket, or a computer player's fake socket)
function setupClient(socket) {
  let room = null;
  let me = null;

  const fail = msg => socket.emit('errorMsg', msg);
  // Register a handler whose payload is always an object and whose errors are contained
  const on = (ev, fn) => socket.on(ev, d => {
    try { fn(d && typeof d === 'object' ? d : {}); }
    catch (e) { console.error(`handler ${ev} failed:`, e); }
  });
  const done = () => broadcast(room);

  function attach(r, p) {
    room = r; me = p;
    p.socketId = socket.id;
    const host = r.players.find(x => x.id === r.hostId);
    if (!p.isBot && (!host || !host.socketId)) r.hostId = p.id;
    socket.join(r.code);
    socket.emit('joined', { code: r.code });
    if (r.phase === 'peek' && !p.ready) sendPeek(r, p);
    else if (r.phase === 'play' && !p.ready) {
      // Missed the peek phase while disconnected: show bottom two briefly
      reveal(p, [2, 3].filter(s => p.hand[s]).map(s => ({ pid: p.id, slot: s, card: p.hand[s] })));
      p.ready = true;
    }
    broadcast(r);
  }

  on('create', ({ name, avatar, token, vsBot }) => {
    name = String(name || '').trim().slice(0, 16);
    if (!name) return fail('Please enter your name');
    const code = genCode();
    const r = {
      code, players: [], phase: 'lobby', deck: [], discard: [], turn: 0, round: 0,
      drawn: null, drawnFrom: null, pending: null, caboCaller: null, results: null, log: [], hostId: null,
    };
    const p = { id: genId(), token, socketId: null, name, avatar, hand: [], score: 0, ready: false };
    r.players.push(p);
    r.hostId = p.id;
    rooms.set(code, r);
    log(r, `${name} created the room.`);
    attach(r, p);
    if (vsBot) new Bot(r);
  });

  // Host adds / removes computer players in the lobby
  on('addBot', () => {
    if (!room || me.id !== room.hostId || room.phase !== 'lobby') return;
    if (room.players.length >= MAX_PLAYERS) return fail('Room is full');
    new Bot(room);
  });
  on('removeBot', ({ id }) => {
    if (!room || me.id !== room.hostId || room.phase !== 'lobby') return;
    const b = room.players.find(p => p.id === id && p.isBot);
    if (!b) return;
    b.bot.stop();
    room.players = room.players.filter(p => p !== b);
    log(room, `${b.name} left.`);
    done();
  });

  on('join', ({ code, name, avatar, token }) => {
    code = String(code || '').trim().toUpperCase();
    const r = rooms.get(code);
    if (!r) return fail('Room not found');
    const existing = playerByToken(r, token);
    if (existing) { log(r, `${existing.name} reconnected.`); return attach(r, existing); }
    name = String(name || '').trim().slice(0, 16);
    if (!name) return fail('Please enter your name');
    if (r.phase !== 'lobby') {
      // Rejoin a game in progress (new tab, phone, browser…) by using the same
      // name: you take back your seat, cards and score.
      const seat = r.players.find(p => !p.isBot && !p.socketId && p.name.toLowerCase() === name.toLowerCase());
      if (seat) {
        seat.token = token;
        log(r, `${seat.name} rejoined.`);
        return attach(r, seat);
      }
      const away = r.players.filter(p => !p.isBot && !p.socketId).map(p => p.name);
      return fail(away.length
        ? `Game in progress — to rejoin, enter the exact name you played with (${away.join(', ')})`
        : 'Game already in progress');
    }
    if (r.players.length >= MAX_PLAYERS) return fail('Room is full');
    const p = { id: genId(), token, socketId: null, name, avatar, hand: [], score: 0, ready: false };
    r.players.push(p);
    log(r, `${name} joined.`);
    attach(r, p);
  });

  on('leave', () => {
    if (!room) return;
    if (room.phase === 'lobby') {
      room.players = room.players.filter(p => p !== me);
      log(room, `${me.name} left.`);
      const human = room.players.find(p => !p.isBot);
      if (room.hostId === me.id && human) room.hostId = human.id;
      if (!human) { room.players.forEach(p => p.bot && p.bot.stop()); rooms.delete(room.code); }
      else broadcast(room);
    } else {
      log(room, `${me.name} left the game — they can rejoin with the room code and the same name.`);
      playerGone(); // same as a disconnect: their turn is skipped until they're back
    }
    socket.leave(room.code);
    room = null; me = null;
  });

  on('start', () => {
    if (!room || me.id !== room.hostId) return;
    if (room.phase !== 'lobby') return;
    if (room.players.length < 2) return fail('Need at least 2 players');
    startRound(room); done();
  });

  on('ready', () => {
    if (!room || room.phase !== 'peek') return;
    me.ready = true;
    if (room.players.every(p => p.ready || !p.socketId)) beginPlay(room);
    done();
  });

  const myTurn = () => room && room.phase === 'play' && room.players[room.turn] === me;
  // Turns pause while someone is snapping
  const snapWait = () => {
    if (!snapping(room)) return false;
    const p = room.players.find(x => x.id === room.snap.by);
    fail(`Wait — ${p ? p.name : 'someone'} is snapping`);
    return true;
  };

  on('draw', ({ from }) => {
    if (!myTurn() || room.drawn || room.pending || snapWait()) return;
    if (from === 'discard') {
      if (!room.discard.length) return;
      if (!me.hand.some(Boolean)) return fail('You have no cards to swap with — draw from the deck');
      room.drawn = room.discard.pop();
      // The card underneath already had its snap chance: no second chance
      resetSnap(room);
      if (room.discard.length) room.snap = { by: null, count: 0, closed: true };
      room.drawnFrom = 'discard';
      for (const p of room.players) if (p.bot) p.bot.known.add(room.drawn.id); // everyone saw it
      log(room, `${me.name} took the ${label(room.drawn)} from the discard pile.`);
    } else {
      room.drawn = drawFromDeck(room);
      if (!room.drawn) return fail('No cards left to draw');
      room.drawnFrom = 'deck';
      log(room, `${me.name} drew from the deck.`);
    }
    anim(room, { type: 'draw', pid: me.id, from: room.drawnFrom, card: room.drawnFrom === 'discard' ? room.drawn : null });
    done();
  });

  on('swap', ({ slot }) => {
    if (!myTurn() || !room.drawn || room.pending || snapWait()) return;
    if (!okSlot(me.hand, slot)) return;
    const old = me.hand[slot];
    if (!old) return;
    anim(room, { type: 'swap', pid: me.id, slot, card: room.drawnFrom === 'discard' ? room.drawn : null, old });
    me.hand[slot] = room.drawn;
    mark(room, me.id, slot);
    room.discard.push(old);
    resetSnap(room);
    dropLooks(room, me.id, slot);
    log(room, room.drawnFrom === 'deck'
      ? `${me.name} swapped in the drawn card unseen and discarded ${label(old)}.`
      : `${me.name} swapped in the ${label(me.hand[slot])} and discarded ${label(old)}.`);
    // House rule: discarding a power card from your hand also gives you its power
    const pw = cardPower(old);
    if (pw) { room.drawn = null; room.pending = { type: pw }; }
    else endTurn(room);
    done();
  });

  on('discardDrawn', () => {
    if (!myTurn() || !room.drawn || room.pending || snapWait()) return;
    if (room.drawnFrom !== 'deck') return fail('A card taken from the discard pile must be swapped in');
    const c = room.drawn;
    anim(room, { type: 'discardDrawn', pid: me.id, card: c });
    room.discard.push(c);
    resetSnap(room);
    room.drawn = null;
    const pw = cardPower(c);
    log(room, `${me.name} flipped the drawn card: ${label(c)} — discarded.`);
    if (pw) { room.pending = { type: pw }; }
    else endTurn(room);
    done();
  });

  on('skipPower', () => {
    if (!myTurn() || !room.pending || snapWait()) return;
    log(room, `${me.name} skipped the power.`);
    endTurn(room); done();
  });

  on('usePower', ({ own, opp }) => {
    if (!myTurn() || !room.pending || room.pending.step === 'decide' || snapWait()) return;
    const t = room.pending.type;
    const ownOk = okSlot(me.hand, own) && !!me.hand[own];
    // Once you use a power you can't snap the card that gave it to you
    const markUsed = () => { room.noSnap = me.id; };
    if (t === 'peek') {
      if (!ownOk) return;
      reveal(me, [{ pid: me.id, slot: own, card: me.hand[own] }]);
      room.looks.push({ by: me.id, pid: me.id, slot: own });
      log(room, `${me.name} peeked at one of their own cards.`);
      markUsed();
      endTurn(room);
    } else if (t === 'spy') {
      const target = validOpp(room, me, opp);
      if (!target) return;
      reveal(me, [{ pid: target.id, slot: opp.slot, card: target.hand[opp.slot] }]);
      room.looks.push({ by: me.id, pid: target.id, slot: opp.slot });
      log(room, `${me.name} spied on ${target.name}'s card.`);
      markUsed();
      endTurn(room);
    } else if (t === 'blind' || t === 'queen') {
      const target = validOpp(room, me, opp);
      if (!target || !ownOk) return;
      anim(room, { type: 'exchange', a: { pid: me.id, slot: own }, b: { pid: target.id, slot: opp.slot } });
      moveLooks(room, { pid: me.id, slot: own }, { pid: target.id, slot: opp.slot });
      const mine = me.hand[own];
      me.hand[own] = target.hand[opp.slot];
      target.hand[opp.slot] = mine;
      mark(room, me.id, own); mark(room, target.id, opp.slot);
      if (t === 'queen') {
        reveal(me, [{ pid: me.id, slot: own, card: me.hand[own] }]);
        room.looks.push({ by: me.id, pid: me.id, slot: own });
      }
      log(room, `${me.name} ${t === 'blind' ? 'blind-swapped' : 'swapped (Queen)'} a card with ${target.name}.`);
      markUsed();
      endTurn(room);
    } else if (t === 'king') {
      const target = validOpp(room, me, opp);
      if (!target || !ownOk) return;
      reveal(me, [
        { pid: me.id, slot: own, card: me.hand[own] },
        { pid: target.id, slot: opp.slot, card: target.hand[opp.slot] },
      ]);
      room.looks.push({ by: me.id, pid: target.id, slot: opp.slot }, { by: me.id, pid: me.id, slot: own });
      markUsed();
      room.pending = { type: 'king', step: 'decide', own, opp };
      log(room, `${me.name} is looking at a card of theirs and one of ${target.name}'s (King).`);
    }
    done();
  });

  on('kingDecide', ({ swap }) => {
    if (!myTurn() || !room.pending || room.pending.step !== 'decide' || snapWait()) return;
    const { own, opp } = room.pending;
    const target = validOpp(room, me, opp);
    if (swap && target && me.hand[own]) {
      anim(room, { type: 'exchange', a: { pid: me.id, slot: own }, b: { pid: target.id, slot: opp.slot } });
      moveLooks(room, { pid: me.id, slot: own }, { pid: target.id, slot: opp.slot });
      const mine = me.hand[own];
      me.hand[own] = target.hand[opp.slot];
      target.hand[opp.slot] = mine;
      mark(room, me.id, own); mark(room, target.id, opp.slot);
      log(room, `${me.name} swapped with ${target.name} (King).`);
    } else {
      log(room, `${me.name} decided not to swap.`);
    }
    endTurn(room); done();
  });

  // Call Caboo AFTER playing your turn, while others are playing. Everyone else
  // finishes their turns, and the round ends when play comes back to you.
  on('cabo', () => {
    if (!room || room.phase !== 'play' || room.caboCaller != null) return;
    const why = caboBlocked(room, me);
    if (why) return fail(why);
    room.caboCaller = idx(room, me);
    log(room, `📣 ${me.name} called CABOO! Everyone else gets one last turn.`);
    done();
  });

  // Snap any card (yours or an opponent's) matching the top discard's rank.
  // Snapping an opponent's card: it's discarded and you give them one of yours.
  // Hit the Snap button: first player claims the snap for the current top card
  on('snapStart', () => {
    if (!room || room.phase !== 'play' || !room.discard.length) return;
    if (idx(room, me) === room.caboCaller) return fail('Your hand is locked after calling Caboo');
    if (room.snap) {
      const p = room.players.find(x => x.id === room.snap.by);
      return fail(room.snap.closed ? 'This card was already snapped — wait for the next discard'
        : `${p ? p.name : 'Someone'} hit Snap first!`);
    }
    if (room.noSnap === me.id) return fail("You used this card's power — you can't snap it");
    if (myTurn() && room.drawn && room.drawnFrom === 'discard') return fail('Swap in the card you took first');
    const s = { by: me.id, count: 0, closed: false };
    // Snapping while your own power is waiting: the power is lost
    if (myTurn() && room.pending) {
      if (room.pending.step === 'decide') return fail("You're using your King power — you can't snap now");
      room.pending = null;
      s.endsTurnOf = me.id;
      log(room, `${me.name} chose to snap instead — power lost.`);
    }
    s.timer = setTimeout(() => snapTimeout(room, s), SNAP_MS);
    room.snap = s;
    log(room, `⚡ ${me.name} hit SNAP!`);
    done();
  });

  // Finish snapping (only after at least one correct snap)
  on('snapDone', () => {
    if (!room || !snapping(room) || room.snap.by !== me.id) return;
    if (room.snap.count < 1) return fail('You must snap at least one card');
    if (me.mustGive) return fail('Give a card to your opponent first');
    closeSnap(room);
    log(room, `${me.name} finished snapping.`);
    done();
  });

  on('snap', ({ pid, slot }) => {
    if (!room || room.phase !== 'play') return;
    if (!snapping(room) || room.snap.by !== me.id) return fail('Hit Snap first');
    if (me.mustGive) return fail('Give a card to your opponent first');
    const target = pid && pid !== me.id ? room.players.find(p => p.id === pid) : me;
    if (!target) return;
    if (target !== me && idx(room, target) === room.caboCaller) return fail('That hand is locked (Caboo called)');
    if (!okSlot(target.hand, slot)) return;
    const card = target.hand[slot];
    const top = room.discard[room.discard.length - 1];
    if (!card || !top) return;
    socket.emit('snapResult', { ok: card.rank === top.rank });
    if (card.rank === top.rank) {
      anim(room, { type: 'snap', pid: target.id, slot, card });
      target.hand[slot] = null;
      mark(room, target.id, slot);
      room.discard.push(card);
      room.snap.count += 1;
      dropLooks(room, target.id, slot);
      if (target === me) {
        log(room, `⚡ ${me.name} snapped a ${label(card)} (slot ${slotName(slot)})!`);
        if (checkOutOfCards(room)) return done();
      } else {
        log(room, `⚡ ${me.name} snapped ${target.name}'s ${label(card)} (slot ${slotName(slot)})!`);
        if (me.hand.some(Boolean)) {
          me.mustGive = { toId: target.id, slot };
          log(room, `${me.name} must give ${target.name} one of their cards.`);
        }
        if (checkOutOfCards(room)) return done();
      }
    } else {
      // Wrong snap: the card stays where it is, snapper takes a penalty card
      const pen = drawFromDeck(room);
      if (pen) { me.hand.push(pen); mark(room, me.id, me.hand.length - 1); }
      const pTxt = pen ? `takes a penalty card (slot ${slotName(me.hand.length - 1)})` : 'no cards left for a penalty';
      log(room, target === me
        ? `❌ ${me.name} snapped wrong (${label(card)}) and ${pTxt}.`
        : `❌ ${me.name} snapped ${target.name}'s card wrong (${label(card)}) and ${pTxt}.`);
      closeSnap(room); // a wrong snap ends your snap
    }
    done();
  });

  // Looker pressed "Done — flip back": remove their stamps
  on('doneLooking', () => {
    if (!room || !room.looks) return;
    const before = room.looks.length;
    room.looks = room.looks.filter(l => l.by !== me.id);
    if (room.looks.length !== before) done();
  });

  on('give', ({ slot }) => {
    if (!room || room.phase !== 'play' || !me.mustGive || !okSlot(me.hand, slot) || !me.hand[slot]) return;
    giveCard(room, me, slot);
    checkOutOfCards(room);
    done();
  });

  on('nextRound', () => {
    if (!room || me.id !== room.hostId || room.phase !== 'roundEnd') return;
    startRound(room); done();
  });

  on('newGame', () => {
    if (!room || me.id !== room.hostId || room.phase !== 'gameOver') return;
    room.round = 0;
    for (const p of room.players) p.score = 0;
    startRound(room); done();
  });

  // Host can restart the whole game at any point after it has started
  on('restart', () => {
    if (!room || me.id !== room.hostId || room.phase === 'lobby') return;
    room.round = 0;
    room.log = [];
    for (const p of room.players) p.score = 0;
    log(room, `${me.name} restarted the game.`);
    startRound(room); done();
  });

  // Connection quality: the client times a round trip and reports it
  socket.on('ping2', ack => { if (typeof ack === 'function') ack(); });
  socket.on('myPing', ms => {
    if (!me || typeof ms !== 'number' || !isFinite(ms)) return;
    me.ping = Math.max(0, Math.min(9999, Math.round(ms)));
    me.pingAt = Date.now();
  });

  socket.on('disconnect', () => playerGone());

  // A player left or lost connection mid-game: keep their seat for a rejoin
  function playerGone() {
    if (!room || !me) return;
    if (me.socketId !== socket.id) return; // they already reconnected elsewhere
    me.socketId = null;
    if (room.hostId === me.id) {
      const other = room.players.find(p => p.socketId && !p.isBot);
      if (other) room.hostId = other.id;
    }
    if (room.looks) room.looks = room.looks.filter(l => l.by !== me.id);
    // A snapper who leaves ends their snap
    if (room.snap && room.snap.by === me.id && !room.snap.closed) {
      me.mustGive = null;
      closeSnap(room);
      checkOutOfCards(room);
    }
    // If the disconnected player was holding up the turn, move on
    if (room.phase === 'play' && room.players[room.turn] === me && room.caboCaller !== room.turn) {
      if (room.drawn) {
        if (snapping(room)) snapTimeout(room, room.snap); // settle the other player's snap first
        room.discard.push(room.drawn);
        resetSnap(room);
      }
      endTurn(room);
    }
    if (room.phase === 'peek' && room.players.every(p => p.ready || !p.socketId)) beginPlay(room);
    broadcast(room);
    const r = room;
    const empty = () => r.players.every(p => p.isBot || !p.socketId);
    if (empty()) {
      setTimeout(() => { if (empty()) { rooms.delete(r.code); r.players.forEach(p => p.bot && p.bot.stop()); } }, 30 * 60 * 1000);
    }
  }
}

// ---------- Computer players ----------
// A bot is a fake client: it sends the same actions a human's browser does, so
// it obeys every rule. It only "knows" cards it has actually seen (its peek,
// powers, cards taken from the discard pile), tracked by card id so its memory
// follows cards when they're swapped around.
const BOT_NAMES = ['Robo', 'Chip', 'Byte', 'Pixel', 'Bolt', 'Sparky'];
const UNKNOWN_EST = 6; // what an unseen card is probably worth
const BOT_SNAP_GRACE = 5000; // ms after a discard before a computer starts its turn
const BOT_SNAP_REACT = 2800; // ms after a discard before a computer may hit Snap

class Bot {
  constructor(room) {
    this.code = room.code;
    this.token = 'bot-' + genId();
    this.known = new Set();
    this.timer = null;
    this.h = {};
    this.sock = { id: 'bot:' + genId(), on: (ev, fn) => { this.h[ev] = fn; }, emit() {}, join() {}, leave() {} };
    setupClient(this.sock);
    const used = new Set(room.players.map(p => p.name));
    const name = BOT_NAMES.find(n => !used.has(n)) || `Bot ${room.players.length}`;
    this.do('join', { code: room.code, name, avatar: '🤖', token: this.token });
    this.p = playerByToken(room, this.token);
    if (this.p) { this.p.isBot = true; this.p.bot = this; broadcast(room); }
  }

  do(ev, data) { const fn = this.h[ev]; if (fn) fn(data || {}); }
  receive(ev, data) {
    if (ev === 'reveal') for (const it of data) if (it.card) this.known.add(it.card.id);
  }
  stop() { clearTimeout(this.timer); this.timer = null; this.p = null; }
  get room() { return rooms.get(this.code); }

  schedule(ms) {
    if (!this.p || this.timer) return;
    const wait = ms || 1100 + Math.random() * 700; // slow enough for humans to follow
    this.timer = setTimeout(() => {
      this.timer = null;
      try { this.think(); } catch (e) { console.error('bot error', e); }
    }, wait);
  }

  est(c) { return !c ? null : this.known.has(c.id) ? cardValue(c) : UNKNOWN_EST; }
  mySlots() { return this.p.hand.map((c, i) => c ? i : -1).filter(i => i >= 0); }
  // Highest-value card of mine (unknown cards count as ~6; prefer a known bad card)
  worstSlot() {
    let best = -1, bv = -Infinity;
    for (const i of this.mySlots()) {
      const c = this.p.hand[i];
      const v = this.est(c) + (this.known.has(c.id) ? 0.1 : 0);
      if (v > bv) { bv = v; best = i; }
    }
    return best;
  }
  oppCards(room) {
    const out = [];
    for (const p of room.players) {
      if (p === this.p || idx(room, p) === room.caboCaller) continue;
      p.hand.forEach((c, slot) => { if (c) out.push({ pid: p.id, slot, card: c, known: this.known.has(c.id) }); });
    }
    return out;
  }
  pick(arr) { return arr[Math.floor(Math.random() * arr.length)]; }

  think() {
    const room = this.room, me = this.p;
    if (!room || !me || !room.players.includes(me)) return;
    if (!room.players.some(p => !p.isBot && p.socketId)) return; // pause while no person is connected
    if (room.phase === 'peek') { if (!me.ready) this.do('ready'); return; }
    if (room.phase !== 'play') return;
    if (me.mustGive) return this.do('give', { slot: this.worstSlot() });
    const myTurn = room.players[room.turn] === me;
    if ((room.looks || []).some(l => l.by === me.id) && !(myTurn && room.pending && room.pending.step === 'decide')) {
      return this.do('doneLooking');
    }
    if (snapping(room)) {
      if (room.snap.by === me.id) this.continueSnap(room);
      return;
    }
    if (this.trySnap(room)) return;
    if (!myTurn && this.shouldCabo(room)) return this.do('cabo');
    if (myTurn && !room.drawn && !room.pending) {
      // Give people a fair chance to snap the card that just landed before the
      // computer starts its turn (and covers it)
      const left = BOT_SNAP_GRACE - (Date.now() - (room.lastDiscardAt || 0));
      if (left > 0) return this.schedule(left + 100);
    }
    if (myTurn) this.takeTurn(room);
  }

  snapTargets(room) {
    const top = room.discard[room.discard.length - 1];
    if (!top) return [];
    const mine = this.mySlots().filter(i => this.known.has(this.p.hand[i].id) && this.p.hand[i].rank === top.rank)
      .map(slot => ({ pid: this.p.id, slot }));
    const theirs = this.oppCards(room).filter(o => o.known && o.card.rank === top.rank);
    return [...mine, ...theirs];
  }

  trySnap(room) {
    const me = this.p;
    if (room.snap || room.noSnap === me.id || idx(room, me) === room.caboCaller) return false;
    if (room.pending && (room.players[room.turn] === me || room.pending.step === 'decide')) return false;
    if (!this.snapTargets(room).length) return false;
    // Human-like reaction time: the card has to be visible for a moment first
    const left = BOT_SNAP_REACT - (Date.now() - (room.lastDiscardAt || 0));
    if (left > 0) { this.schedule(left + Math.random() * 800); return true; }
    this.do('snapStart');
    return true;
  }

  continueSnap(room) {
    const t = this.snapTargets(room)[0];
    if (t) return this.do('snap', { pid: t.pid, slot: t.slot });
    if (room.snap.count >= 1) this.do('snapDone');
  }

  shouldCabo(room) {
    if (room.caboCaller != null || caboBlocked(room, this.p)) return false;
    const cards = this.p.hand.filter(Boolean);
    if (!cards.every(c => this.known.has(c.id))) return false;
    const total = cards.reduce((s, c) => s + cardValue(c), 0);
    return total <= 5 || (total <= 8 && (this.p.turnsPlayed || 0) >= 5);
  }

  takeTurn(room) {
    if (room.pending) return this.usePower(room);
    const worst = this.worstSlot();
    const worstVal = this.est(this.p.hand[worst]);
    if (!room.drawn) {
      const top = room.discard[room.discard.length - 1];
      if (top && worst >= 0 && cardValue(top) <= 4 && cardValue(top) < worstVal - 1) return this.do('draw', { from: 'discard' });
      return this.do('draw', { from: 'deck' });
    }
    if (room.drawnFrom === 'discard') return this.do('swap', { slot: worst });
    // Deck card is face down: swap it in blind only to get rid of a known bad card,
    // otherwise flip it (and maybe get a power).
    if (worst >= 0 && this.known.has(this.p.hand[worst].id) && worstVal >= 8) return this.do('swap', { slot: worst });
    this.do('discardDrawn');
  }

  usePower(room) {
    const pend = room.pending;
    const me = this.p;
    const opps = this.oppCards(room);
    const unknownMine = this.mySlots().filter(i => !this.known.has(me.hand[i].id));
    const worst = this.worstSlot();
    const worstVal = worst >= 0 ? this.est(me.hand[worst]) : 0;
    const bestKnownOpp = opps.filter(o => o.known).sort((a, b) => cardValue(a.card) - cardValue(b.card))[0];
    const skip = () => this.do('skipPower');

    if (pend.type === 'peek') {
      if (!unknownMine.length) return skip();
      return this.do('usePower', { own: this.pick(unknownMine) });
    }
    if (pend.type === 'spy') {
      const unk = opps.filter(o => !o.known);
      if (!unk.length) return skip();
      const o = this.pick(unk);
      return this.do('usePower', { opp: { pid: o.pid, slot: o.slot } });
    }
    if (pend.type === 'blind' || pend.type === 'queen') {
      if (worst < 0 || !opps.length) return skip();
      let o = null;
      if (bestKnownOpp && cardValue(bestKnownOpp.card) < worstVal - 1) o = bestKnownOpp;
      else if (this.known.has(me.hand[worst].id) && worstVal >= 8) o = this.pick(opps.filter(x => !x.known)) || null;
      if (!o) return skip();
      return this.do('usePower', { own: worst, opp: { pid: o.pid, slot: o.slot } });
    }
    if (pend.type === 'king') {
      if (pend.step === 'decide') {
        const target = room.players.find(p => p.id === pend.opp.pid);
        const mine = me.hand[pend.own], theirs = target && target.hand[pend.opp.slot];
        return this.do('kingDecide', { swap: !!(mine && theirs && cardValue(theirs) < cardValue(mine)) });
      }
      if (worst < 0 || !opps.length) return skip();
      // Look at my worst (or an unknown) card and their best-known (or a random) card
      const own = unknownMine.length && worstVal < 8 ? this.pick(unknownMine) : worst;
      const o = bestKnownOpp || this.pick(opps);
      return this.do('usePower', { own, opp: { pid: o.pid, slot: o.slot } });
    }
    skip();
  }
}

// Every few seconds, tell each room everyone's ping (a small message, not a full state)
setInterval(() => {
  const now = Date.now();
  for (const room of rooms.values()) {
    const pings = {};
    for (const p of room.players) {
      pings[p.id] = p.isBot ? 'bot' : !p.socketId ? 'away' : (p.pingAt && now - p.pingAt < 12000) ? p.ping : null;
    }
    io.to(room.code).emit('pings', pings);
  }
}, 3000);

function label(c) { return c.rank === 'JK' ? 'Joker' : `${c.rank}${c.suit}`; }

// Test hook (only when CABOO_TEST is set): lets a script set up exact game situations
if (process.env.CABOO_TEST) global.__caboo = { rooms, setupClient, Bot, makeDeck };

server.listen(PORT, () => console.log(`Caboo running on http://localhost:${PORT}`));
