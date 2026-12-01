/* Caboo client */
const socket = io();
const $ = id => document.getElementById(id);
const AVATARS = ['🦊', '🐼', '🐯', '🐸', '🦁', '🐵', '🐨', '🐙', '🦄', '🐧', '🐻', '🐶'];

function store(k, v) { try { if (v === undefined) return localStorage.getItem(k); localStorage.setItem(k, v); } catch (e) { return null; } }
// Player identity is per browser TAB (sessionStorage), so two tabs/windows on the
// same device are two different players. It survives a refresh of that tab.
function tabStore(k, v) { try { if (v === undefined) return sessionStorage.getItem(k); sessionStorage.setItem(k, v); } catch (e) { return null; } }
let token = tabStore('caboo_token');
if (!token) { token = Math.random().toString(36).slice(2) + Date.now().toString(36); tabStore('caboo_token', token); }

let avatar = store('caboo_avatar') || AVATARS[0];
let S = null;                 // latest state from server
let revealed = {};            // "pid:slot" -> {card, until}
let snapMode = false;
let flipDiscard = false;      // animate the starting card flipping face up
let sel = { own: null, opp: null };

// ---------- Home ----------
function renderAvatars() {
  $('avatars').innerHTML = '';
  AVATARS.forEach(a => {
    const d = document.createElement('div');
    d.className = 'av' + (a === avatar ? ' sel' : '');
    d.textContent = a;
    d.onclick = () => { avatar = a; store('caboo_avatar', a); renderAvatars(); };
    $('avatars').appendChild(d);
  });
}
renderAvatars();
$('name').value = store('caboo_name') || '';

const params = new URLSearchParams(location.search);
if (params.get('room')) $('code').value = params.get('room').toUpperCase();

function getName() {
  const n = $('name').value.trim();
  if (!n) { $('homeErr').textContent = 'Please enter your name'; $('name').focus(); return null; }
  store('caboo_name', n);
  return n;
}
$('createBtn').onclick = () => { const name = getName(); if (name) socket.emit('create', { name, avatar, token }); };
$('botBtn').onclick = () => { const name = getName(); if (name) socket.emit('create', { name, avatar, token, vsBot: true }); };
$('joinBtn').onclick = () => {
  const name = getName(); const code = $('code').value.trim().toUpperCase();
  if (!name) return;
  if (code.length !== 5) { $('homeErr').textContent = 'Enter the 5-letter room code'; return; }
  socket.emit('join', { code, name, avatar, token });
};

// Auto-rejoin after refresh / reconnect
socket.on('connect', () => {
  const last = tabStore('caboo_room');
  if (last) socket.emit('join', { code: last, name: store('caboo_name') || 'Player', avatar, token });
});

socket.on('joined', ({ code }) => {
  tabStore('caboo_room', code);
  history.replaceState(null, '', '?room=' + code);
  $('home').classList.add('hidden');
  $('game').classList.remove('hidden');
});
socket.on('errorMsg', msg => {
  if (!$('home').classList.contains('hidden')) $('homeErr').textContent = msg;
  else toast(msg);
  if (msg === 'Room not found') tabStore('caboo_room', '');
});

$('restartBtn').onclick = () => {
  if (confirm('Restart the game? Scores reset to 0 and new cards are dealt.')) socket.emit('restart');
};
$('leaveBtn').onclick = () => {
  if (!confirm('Exit this room?')) return;
  socket.emit('leave');
  tabStore('caboo_room', '');
  S = null;
  history.replaceState(null, '', location.pathname);
  $('game').classList.add('hidden');
  $('results').classList.add('hidden');
  $('home').classList.remove('hidden');
};
$('shareBtn').onclick = async () => {
  const url = location.origin + '/?room=' + S.code;
  try {
    if (navigator.share) await navigator.share({ title: 'Join my Caboo game', text: `Room code ${S.code}`, url });
    else { await navigator.clipboard.writeText(url); toast('Invite link copied!'); }
  } catch (e) { }
};
document.querySelectorAll('[data-rules]').forEach(b => b.onclick = () => $('rules').classList.remove('hidden'));
$('rulesClose').onclick = () => $('rules').classList.add('hidden');

function toast(msg) {
  const t = $('toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('show'), 2500);
}

// ---------- Reveals ----------
// Seen cards stay face up until the player presses "Done — flip back"
// (the start-of-round peek uses the "I'm ready" button instead).
socket.on('reveal', items => {
  if (items.some(i => i.sticky)) revealed = {}; // new round peek: forget old knowledge
  items.forEach(i => { revealed[i.pid + ':' + i.slot] = { card: i.card, sticky: !!i.sticky }; });
  render();
  paintSignals();
});
function revealedCard(pid, slot) {
  const r = revealed[pid + ':' + slot];
  return r ? r.card : null;
}
const hasOpenReveal = () => Object.values(revealed).some(r => !r.sticky);
function flipBack() {
  for (const k in revealed) if (!revealed[k].sticky) delete revealed[k];
  socket.emit('doneLooking'); // removes the "being looked at" stamp for everyone
  render();
  paintSignals();
}
// Stamp text for a card someone else is currently looking at
const isMoved = (pid, slot) => (S.marks || []).some(m => m.pid === pid && m.slot === slot);
function lookStamp(pid, slot) {
  const looks = (S.looks || []).filter(l => l.pid === pid && l.slot === slot && l.byId !== S.myId);
  if (!looks.length) return null;
  return '👁 ' + looks.map(l => { const p = S.players.find(x => x.id === l.byId); return p ? p.name : '?'; }).join(', ');
}

// When cards move, keep what you've seen attached to the right card
function trackMoves(a) {
  const k = (pid, slot) => pid + ':' + slot;
  if (a.type === 'swap' || a.type === 'snap') delete revealed[k(a.pid, a.slot)];
  if (a.type === 'give') {
    const kf = k(a.from.pid, a.from.slot), kt = k(a.to.pid, a.to.slot);
    const r = revealed[kf];
    delete revealed[kf]; delete revealed[kt];
    if (r) revealed[kt] = r;
  }
  if (a.type === 'exchange') {
    const ka = k(a.a.pid, a.a.slot), kb = k(a.b.pid, a.b.slot);
    const ra = revealed[ka], rb = revealed[kb];
    delete revealed[ka]; delete revealed[kb];
    if (ra) revealed[kb] = ra;
    if (rb) revealed[ka] = rb;
  }
}

// ---------- State ----------
// Each state update is queued together with the card movements that led to it.
// Movements are played first (on the old screen), then the new state is shown,
// so players can follow where cards go.
let pendingAnims = [], stateQueue = [], pumping = false;
socket.on('anim', a => { pendingAnims.push(a); trackMoves(a); });
socket.on('state', st => { stateQueue.push({ anims: pendingAnims, st }); pendingAnims = []; pump(); });
let pumpGen = 0, pumpStart = 0, pumpCurrent = null;
async function pump() {
  if (pumping) return;
  pumping = true; pumpStart = Date.now();
  const gen = ++pumpGen;
  try {
    while (stateQueue.length && gen === pumpGen) {
      const { anims, st } = stateQueue.shift();
      pumpCurrent = st;
      // Only animate when we're up to date: if more updates are already waiting,
      // skip straight to them so the screen never lags behind the game.
      const show = () => gen === pumpGen && S && S.phase === 'play' && document.visibilityState === 'visible' && stateQueue.length === 0;
      for (const a of anims) if (a.type !== 'draw' && show()) await safeAnim(a);
      if (gen !== pumpGen) return; // the watchdog took over
      applyState(st);
      for (const a of anims) if (a.type === 'draw' && show()) await safeAnim(a);
    }
  } finally {
    if (gen === pumpGen) pumping = false;
  }
}
// Watchdog: if the screen is ever held up for more than 6 s, jump to the latest state
setInterval(() => {
  if (!pumping || Date.now() - pumpStart < 6000) return;
  pumpGen++; pumping = false;
  document.querySelectorAll('.card.flying').forEach(f => f.remove());
  document.querySelectorAll('[style*="visibility: hidden"]').forEach(el => { el.style.visibility = ''; });
  const latest = stateQueue.length ? stateQueue[stateQueue.length - 1].st : pumpCurrent;
  stateQueue = [];
  if (latest && latest !== S) applyState(latest);
}, 2000);
// An animation can never hold up the game for more than a few seconds
const safeAnim = a => Promise.race([playAnim(a), wait(2500)]).then(cleanupFlying);
function cleanupFlying() { if (stateQueue.length) document.querySelectorAll('.card.flying').forEach(f => f.remove()); }
// Coming back to the tab/app: show the latest state right away
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') pump(); });

// ---------- Ping / signal bars ----------
// Every 3 s each client times a round trip to the server and reports it; the
// server shares everyone's ping with the room.
let pings = {};
setInterval(() => {
  if (!socket.connected) return;
  const t0 = performance.now();
  socket.timeout(5000).emit('ping2', err => { if (!err) socket.emit('myPing', performance.now() - t0); });
}, 3000);
socket.on('pings', p => { pings = p; paintSignals(); });
socket.on('disconnect', () => { if (S) { pings[S.myId] = 'away'; paintSignals(); } });
const sigSpan = id => `<span class="sig" data-sig="${id}"></span>`;
function paintSignals() {
  document.querySelectorAll('[data-sig]').forEach(el => {
    const v = pings[el.dataset.sig];
    let lvl, cls, tip, txt = '';
    if (v === 'bot') { el.innerHTML = ''; el.title = 'Computer player'; return; }
    if (v === 'away') { lvl = 0; cls = 'off'; tip = 'Disconnected'; txt = 'offline'; }
    else if (typeof v !== 'number') { lvl = 0; cls = 'wait'; tip = 'Measuring…'; }
    else {
      lvl = v < 80 ? 4 : v < 150 ? 3 : v < 300 ? 2 : 1;
      cls = lvl >= 3 ? 'good' : lvl === 2 ? 'ok' : 'bad';
      tip = `Ping ${v} ms`; txt = `${v}ms`;
    }
    el.className = 'sig ' + cls; el.title = tip;
    el.innerHTML = `<i class="${lvl >= 1 ? 'on' : ''}"></i><i class="${lvl >= 2 ? 'on' : ''}"></i><i class="${lvl >= 3 ? 'on' : ''}"></i><i class="${lvl >= 4 ? 'on' : ''}"></i><b>${txt}</b>`;
  });
}

// ---------- Card movement animations ----------
const MOVE_MS = 750;
const wait = ms => new Promise(r => setTimeout(r, ms));
const slotEl = (pid, slot) => document.querySelector(`.hand [data-pid="${pid}"][data-slot="${slot}"]`);
const drawnSpot = pid => pid === S.myId ? document.querySelector('#myDrawnCard .card') : document.querySelector(`[data-drawn="${pid}"]`);

function fly(card, fromEl, toEl, { hideFrom = false, hideTo = false } = {}) {
  return new Promise(res => {
    if (!fromEl || !toEl) return res();
    const a = fromEl.getBoundingClientRect(), b = toEl.getBoundingClientRect();
    const f = cardEl(card);
    f.classList.add('flying');
    Object.assign(f.style, { left: a.left + 'px', top: a.top + 'px', width: a.width + 'px', height: a.height + 'px' });
    document.body.appendChild(f);
    if (hideFrom) fromEl.style.visibility = 'hidden';
    if (hideTo) toEl.style.visibility = 'hidden';
    f.getBoundingClientRect(); // commit start position before transitioning
    f.style.transition = `left ${MOVE_MS}ms ease-in-out, top ${MOVE_MS}ms ease-in-out, width ${MOVE_MS}ms, height ${MOVE_MS}ms`;
    Object.assign(f.style, { left: b.left + 'px', top: b.top + 'px', width: b.width + 'px', height: b.height + 'px' });
    setTimeout(() => { f.remove(); if (hideTo) toEl.style.visibility = ''; res(); }, MOVE_MS + 40);
  });
}

async function playAnim(a) {
  try {
    if (a.type === 'draw') {
      // Deck/discard -> next to the player who drew
      await fly(a.card, $(a.from === 'discard' ? 'discard' : 'deck'), drawnSpot(a.pid), { hideTo: true });
    } else if (a.type === 'swap') {
      // Drawn card goes into the hand slot, then the old card goes to the discard pile
      const slot = slotEl(a.pid, a.slot);
      if (slot) slot.classList.add('lifted');
      await fly(a.card, drawnSpot(a.pid), slot, { hideFrom: true });
      await wait(150);
      await fly(a.old, slot, $('discard'));
      await wait(150);
    } else if (a.type === 'discardDrawn') {
      await fly(a.card, drawnSpot(a.pid), $('discard'), { hideFrom: true });
      await wait(150);
    } else if (a.type === 'exchange') {
      const x = slotEl(a.a.pid, a.a.slot), y = slotEl(a.b.pid, a.b.slot);
      await Promise.all([fly(null, x, y, { hideFrom: true }), fly(null, y, x, { hideFrom: true })]);
      await wait(150);
    } else if (a.type === 'snap') {
      await fly(a.card, slotEl(a.pid, a.slot), $('discard'), { hideFrom: true });
    } else if (a.type === 'give') {
      await fly(null, slotEl(a.from.pid, a.from.slot), slotEl(a.to.pid, a.to.slot), { hideFrom: true });
    }
  } catch (e) { console.warn('animation skipped', e); }
}

// Big full-screen "CABOO!" when someone calls it
function showCabooSmash(name, isMe) {
  const el = $('smash');
  $('smashSub').textContent = isMe ? 'You called Caboo — everyone else gets one last turn!' : `${name} called Caboo — last turn for everyone else!`;
  el.classList.remove('hidden');
  // restart animations if it was already showing
  el.style.animation = 'none'; el.offsetHeight; el.style.animation = '';
  clearTimeout(showCabooSmash.t);
  showCabooSmash.t = setTimeout(() => el.classList.add('hidden'), 2700);
  if (navigator.vibrate) try { navigator.vibrate([120, 60, 220]); } catch (e) { }
}

function applyState(st) {
  const prevPhase = S && S.phase;
  const prevCaller = S ? S.caboCallerId : null;
  if (S && st.phase === 'play' && st.caboCallerId && st.caboCallerId !== prevCaller) {
    const c = st.players.find(p => p.id === st.caboCallerId);
    showCabooSmash(c ? c.name : 'Someone', st.caboCallerId === st.myId);
  }
  const prevPending = S && S.pending && S.pending.type;
  S = st;
  if (st.phase === 'peek' && prevPhase !== 'peek') { /* reveal arrives separately */ }
  if (st.phase !== 'peek' && prevPhase === 'peek') { clearSticky(); flipDiscard = true; }
  if (!st.pending || st.pending.type !== prevPending) sel = { own: null, opp: null };
  // Snap mode comes from the server: on only while *I* own the current snap
  snapMode = st.phase === 'play' && !!st.snap && st.snap.byId === st.myId && !st.snap.closed;
  render();
  paintSignals();
}
function clearSticky() { for (const k in revealed) if (revealed[k].sticky) delete revealed[k]; }

// ---------- Card element ----------
const VAL = c => c.rank === 'JK' ? -2 : c.rank === 'A' ? 1 : c.rank === 'K' ? (c.red ? -1 : 10) : (c.rank === 'J' || c.rank === 'Q') ? 10 : +c.rank;
function cardEl(card, opts = {}) {
  const d = document.createElement('div');
  if (opts.pid != null) { d.dataset.pid = opts.pid; d.dataset.slot = opts.slot; }
  if (opts.slot != null) placeSlot(d, opts.slot);
  if (opts.empty) { d.className = 'card empty' + (opts.moved ? ' moved' : ''); addSlotTag(d, opts.slot); return d; }
  if (!card || card.hidden) { d.className = 'card back'; }
  else {
    d.className = 'card' + (card.red ? ' red' : '');
    d.innerHTML = card.rank === 'JK'
      ? `<span>🃏</span><span class="s">JKR</span><span class="v">${VAL(card)}</span>`
      : `<span>${card.rank}</span><span class="s">${card.suit}</span><span class="v">${VAL(card)}</span>`;
  }
  if (opts.peeked) d.classList.add('peeked');
  if (opts.moved) d.classList.add('moved');
  if (opts.stamp) {
    d.classList.add('watched');
    d.appendChild(Object.assign(document.createElement('span'), { className: 'stamp', textContent: opts.stamp }));
  }
  if (opts.selectable) d.classList.add('selectable');
  if (opts.chosen) d.classList.add('chosen');
  if (opts.onClick) { d.classList.add('click'); d.onclick = opts.onClick; }
  addSlotTag(d, opts.slot);
  return d;
}

// Each slot has a fixed spot and letter for the whole round: A B on top, C D below,
// extra (penalty) cards E, F, G… go in new columns to the right. Gaps stay put.
const slotName = i => String.fromCharCode(65 + i);
function placeSlot(d, i) {
  const col = i < 4 ? (i % 2) + 1 : 3 + Math.floor((i - 4) / 2);
  const row = i < 4 ? Math.floor(i / 2) + 1 : ((i - 4) % 2) + 1;
  d.style.gridColumn = col; d.style.gridRow = row;
}
function addSlotTag(d, i) {
  if (i == null) return;
  d.appendChild(Object.assign(document.createElement('span'), { className: 'slotTag', textContent: slotName(i) }));
}

// ---------- Interaction ----------
function me() { return S.players.find(p => p.id === S.myId); }
function myTurn() { return S.phase === 'play' && S.turnId === S.myId; }
const NEED = { peek: ['own'], spy: ['opp'], blind: ['own', 'opp'], queen: ['own', 'opp'], king: ['own', 'opp'] };
function powerActive() { return myTurn() && S.pending && S.pending.step === 'choose'; }

function clickOwn(slot) {
  if (S.mustGive) { socket.emit('give', { slot }); return; }
  if (snapMode) { socket.emit('snap', { pid: S.myId, slot }); return; }
  if (!myTurn()) return;
  if (S.drawn && !S.pending) { socket.emit('swap', { slot }); return; }
  if (powerActive() && NEED[S.pending.type].includes('own')) { sel.own = slot; tryPower(); }
}
function clickOpp(pid, slot) {
  if (snapMode) {
    if (pid === S.caboCallerId) return toast('That hand is locked (Caboo called)');
    socket.emit('snap', { pid, slot }); return;
  }
  if (!powerActive() || !NEED[S.pending.type].includes('opp')) return;
  if (pid === S.caboCallerId) return toast('That hand is locked (Caboo called)');
  sel.opp = { pid, slot }; tryPower();
}
function tryPower() {
  const need = NEED[S.pending.type];
  if (need.every(n => sel[n] != null)) {
    socket.emit('usePower', { own: sel.own, opp: sel.opp });
    sel = { own: null, opp: null };
  }
  render();
  paintSignals();
}

$('deck').onclick = () => { if (myTurn() && !S.drawn && !S.pending) socket.emit('draw', { from: 'deck' }); };
$('discard').onclick = () => { if (myTurn() && !S.drawn && !S.pending && S.discardTop) socket.emit('draw', { from: 'discard' }); };
// Only the first player to hit Snap may snap the current card. No cancelling:
// they must snap at least one card, may snap more matching ones, then press Done.
socket.on('snapResult', ({ ok }) => {
  toast(ok ? '⚡ Snapped! Tap another matching card, or press Done' : '❌ Wrong snap — penalty card');
});
$('snapBtn').onclick = () => {
  if (!S || S.phase !== 'play') return;
  if (snapMode) {
    if (S.snap.count >= 1) socket.emit('snapDone');
    else toast('Tap a card matching the top discard — you must snap at least one');
    return;
  }
  if (S.powerPending && !confirmSnapOverPower()) return;
  socket.emit('snapStart');
};
// Snapping now means giving up your power. confirm() is blocked in some embedded
// browsers, so fall back to a second tap.
let powerSnapArmed = 0;
function confirmSnapOverPower() {
  if (Date.now() - powerSnapArmed < 4000) return true;
  powerSnapArmed = Date.now();
  toast('Snapping now loses your power — tap Snap again to confirm');
  return false;
}

function btn(label, fn, cls = '') {
  const b = document.createElement('button');
  b.className = 'btn ' + cls; b.textContent = label; b.onclick = fn;
  $('actions').appendChild(b);
}

// ---------- Render ----------
function render() {
  if (!S) return;
  $('roomCode').textContent = S.code;
  const lobby = S.phase === 'lobby';
  $('restartBtn').classList.toggle('hidden', lobby || S.hostId !== S.myId);
  $('lobby').classList.toggle('hidden', !lobby);
  $('table').classList.toggle('hidden', lobby);
  if (lobby) return renderLobby();
  renderTable();
  renderResults();
}

function renderLobby() {
  $('lobbyCode').textContent = S.code;
  $('lobbyList').innerHTML = S.players.map(p =>
    `<li><span style="font-size:28px">${p.avatar}</span>${esc(p.name)}${sigSpan(p.id)}${p.id === S.hostId ? ' <span class="tag">HOST</span>' : ''}${p.id === S.myId ? ' <span class="tag">YOU</span>' : ''}${p.bot ? ' <span class="tag">COMPUTER</span>' : ''}${p.bot && S.hostId === S.myId ? ` <button class="ghost small rmBot" data-id="${p.id}">✕</button>` : ''}</li>`).join('');
  const host = S.hostId === S.myId;
  $('lobbyList').querySelectorAll('.rmBot').forEach(b => { b.onclick = () => socket.emit('removeBot', { id: b.dataset.id }); });
  $('addBotBtn').classList.toggle('hidden', !host || S.players.length >= 6);
  $('addBotBtn').onclick = () => socket.emit('addBot');
  $('startBtn').classList.toggle('hidden', !host);
  $('startBtn').disabled = S.players.length < 2;
  $('startBtn').onclick = () => socket.emit('start');
  $('lobbyWait').textContent = host ? (S.players.length < 2 ? 'Need at least 2 players' : '') : 'Waiting for host to start…';
}

function renderTable() {
  const my = me();
  const turnP = S.players.find(p => p.id === S.turnId);
  const power = powerActive() ? S.pending.type : null;
  const kingDecide = myTurn() && S.pending && S.pending.step === 'decide';

  // Opponents
  const opps = $('opponents'); opps.innerHTML = '';
  S.players.filter(p => p.id !== S.myId).forEach(p => {
    const box = document.createElement('div');
    box.className = 'opp' + (S.phase === 'play' && p.id === S.turnId ? ' turn' : '') + (p.connected ? '' : ' off');
    box.innerHTML = `<div class="ophead"><span>${p.avatar} ${esc(p.name)}${sigSpan(p.id)}</span><span>
      ${p.id === S.caboCallerId ? '<span class="badge cabo">CABOO</span>' : ''}
      ${p.connected ? '' : '<span class="badge" title="Left — turns skipped until they rejoin">away</span>'}
      ${S.phase === 'peek' ? `<span class="badge">${p.ready ? 'ready' : 'peeking'}</span>` : ''}
      <span class="badge">${p.score}</span></span></div>`;
    const hand = document.createElement('div');
    hand.className = 'hand' + (p.slots.length > 4 ? ' many' : '');
    const canPick = ((power && NEED[power].includes('opp')) || snapMode) && p.id !== S.caboCallerId;
    p.slots.forEach((has, i) => {
      if (!has) return hand.appendChild(cardEl(null, { empty: true, pid: p.id, slot: i, moved: isMoved(p.id, i) }));
      const rc = revealedCard(p.id, i);
      hand.appendChild(cardEl(rc, {
        pid: p.id, slot: i, stamp: lookStamp(p.id, i), moved: isMoved(p.id, i),
        peeked: !!rc, selectable: canPick,
        chosen: sel.opp && sel.opp.pid === p.id && sel.opp.slot === i,
        onClick: canPick ? () => clickOpp(p.id, i) : null,
      }));
    });
    box.appendChild(hand);
    // Card this opponent is holding (face down), shown next to them
    if (S.phase === 'play' && S.someoneDrew && p.id === S.turnId) {
      const hw = document.createElement('div'); hw.className = 'oppDrawn';
      const c = cardEl(null); c.dataset.drawn = p.id;
      hw.append(c, Object.assign(document.createElement('small'), { textContent: 'drew' }));
      box.appendChild(hw);
    }
    opps.appendChild(box);
  });

  // Center
  $('deckCount').textContent = S.deckCount;
  const dz = $('discard');
  dz.replaceWith(Object.assign(cardEl(S.discardTop, S.discardTop ? {} : { empty: true }), { id: 'discard', onclick: $('discard').onclick }));
  if (flipDiscard) { flipDiscard = false; $('discard').classList.add('flipIn'); }
  $('deck').classList.toggle('click', myTurn() && !S.drawn && !S.pending);
  $('discard').classList.toggle('click', myTurn() && !S.drawn && !S.pending && !!S.discardTop);

  // My hand
  $('meName').innerHTML = `${my.avatar} ${esc(my.name)} (you)${sigSpan(my.id)}`;
  $('meScore').innerHTML = `${S.caboCallerId === S.myId ? '<span class="badge cabo">CABOO</span> ' : ''}Score: ${my.score}`;
  document.querySelector('.mine').classList.toggle('turn', S.phase === 'play' && myTurn());
  const mh = $('myHand'); mh.innerHTML = '';
  mh.className = 'hand big' + (my.slots.length > 4 ? ' many' : '');
  const canOwn = !!S.mustGive || snapMode || (myTurn() && S.drawn && !S.pending) || (power && NEED[power].includes('own'));
  my.slots.forEach((has, i) => {
    if (!has) return mh.appendChild(cardEl(null, { empty: true, pid: S.myId, slot: i, moved: isMoved(S.myId, i) }));
    const rc = revealedCard(S.myId, i);
    mh.appendChild(cardEl(rc, {
      pid: S.myId, slot: i, stamp: lookStamp(S.myId, i), moved: isMoved(S.myId, i),
      peeked: !!rc, selectable: canOwn, chosen: sel.own === i,
      onClick: canOwn ? () => clickOwn(i) : null,
    }));
  });
  // Drawn card shown right next to my hand, with the two choices
  const holding = myTurn() && S.drawn && !S.pending;
  $('myDrawn').classList.toggle('hidden', !holding);
  if (holding) {
    $('myDrawnCard').replaceChildren(cardEl(S.drawn, { peeked: !S.drawn.hidden }));
    const bb = $('myDrawnBtns'); bb.innerHTML = '';
    const hint = document.createElement('span');
    hint.textContent = S.drawn.hidden ? '👈 Tap one of your cards to replace it (unseen)' : '👈 Tap one of your cards to replace it';
    bb.appendChild(hint);
    if (S.drawn.hidden) {
      const or = document.createElement('span'); or.textContent = 'or'; bb.appendChild(or);
      const b = document.createElement('button');
      b.className = 'btn warn';
      b.textContent = 'Flip & discard';
      b.onclick = () => socket.emit('discardDrawn');
      bb.appendChild(b);
    }
  }

  // Snap button: free → "⚡ Snap"; mine → must snap, then "Done";
  // someone else's or already used → disabled
  const sb = $('snapBtn');
  const snapper = S.snap && S.players.find(p => p.id === S.snap.byId);
  const snapVisible = S.phase === 'play' && S.caboCallerId !== S.myId && !!S.discardTop;
  sb.classList.toggle('hidden', !snapVisible);
  sb.classList.toggle('on', snapMode);
  sb.disabled = false;
  if (snapMode) {
    sb.textContent = S.mustGive ? 'Give a card first' : S.snap.count >= 1 ? '✓ Done snapping' : 'Tap a matching card…';
    sb.disabled = !!S.mustGive || S.snap.count < 1;
  } else if (S.snap && !S.snap.closed) {
    sb.textContent = `${snapper ? snapper.name : 'Someone'} is snapping…`; sb.disabled = true;
  } else if (S.snap && S.snap.closed) {
    sb.textContent = 'Snap used — wait for next discard'; sb.disabled = true;
  } else if (S.noSnap) {
    sb.textContent = 'Power used — no snap on this card'; sb.disabled = true;
  } else if (S.powerPending && S.pending && S.pending.step === 'decide') {
    sb.textContent = 'Using power — no snap'; sb.disabled = true;
  } else if (S.powerPending) {
    sb.textContent = '⚡ Snap (lose power)';
  } else {
    sb.textContent = '⚡ Snap';
  }

  // Caboo button: always visible during play; only works right after your
  // turn while the next player is playing (server sends the reason otherwise)
  const cb = $('caboBtn');
  cb.classList.toggle('hidden', S.phase !== 'play');
  const armed = S.canCabo && caboTapActive();
  cb.textContent = S.caboCallerId ? (S.caboCallerId === S.myId ? '📣 You called Caboo' : '📣 Caboo called')
    : armed ? '📣 Tap again to call Caboo!' : '📣 Call Caboo';
  cb.classList.toggle('dim', !S.canCabo);
  cb.classList.toggle('armed', armed);
  cb.title = S.canCabo ? 'Call Caboo now' : (S.caboWhy || '');

  // Status + actions
  $('actions').innerHTML = '';
  let msg = '';
  if (S.phase === 'peek') {
    if (my.ready) msg = 'Waiting for others to finish peeking…';
    else { msg = 'Memorise your bottom two cards!'; btn("I'm ready", () => socket.emit('ready')); }
  } else if (S.phase === 'play') {
    if (S.mustGive) {
      const to = S.players.find(p => p.id === S.mustGive.toId);
      msg = `Snapped! Tap one of your cards to give to ${to ? to.name : 'them'}`;
    } else if (snapMode) msg = S.snap.count >= 1
      ? `Snap another ${S.discardTop.rank}, or press Done`
      : `Your snap! Tap any card (yours or an opponent's) matching ${label(S.discardTop)}`;
    else if (S.snap && !S.snap.closed) {
      const sp = S.players.find(p => p.id === S.snap.byId);
      msg = `⚡ ${sp ? sp.name : 'Someone'} is snapping — wait…`;
    }
    else if (myTurn()) {
      if (kingDecide) {
        msg = 'King: swap these two cards?';
        btn('Swap', () => socket.emit('kingDecide', { swap: true }));
        btn("Don't swap", () => socket.emit('kingDecide', { swap: false }), 'alt');
      } else {
        msg = 'Your turn';
        if (S.pending) btn('Skip power', () => socket.emit('skipPower'), 'alt');
      }
    } else {
      msg = turnP ? `${turnP.name}'s turn${S.someoneDrew ? ' (holding a card)' : ''}` : '';
      if (S.caboCallerId) msg += ' · final turns!';
    }
  }
  if (S.phase === 'play' && hasOpenReveal()) btn('👁 Done — flip back', flipBack, 'alt');
  $('status').textContent = msg;

  // Power card just discarded: one line at the bottom saying what it does
  const ph = $('powerHint');
  const pc = S.phase === 'play' && S.pending && S.pending.step !== 'decide' ? S.discardTop : null;
  if (pc && POWER_INFO[S.pending.type]) {
    const who = myTurn() ? 'Your' : (turnP ? turnP.name + "'s" : 'Their');
    ph.textContent = `🔮 ${who} ${label(pc)} — ${POWER_INFO[S.pending.type]}`;
    ph.classList.remove('hidden');
  } else if (S.phase === 'play' && kingDecide) {
    ph.textContent = '🔮 King — swap these two cards?'; ph.classList.remove('hidden');
  } else ph.classList.add('hidden');

  // Latest action (one line)
  $('lastMove').textContent = S.phase === 'play' && S.log.length ? S.log[S.log.length - 1] : '';
}

$('caboBtn').onclick = () => {
  if (!S || S.phase !== 'play') return;
  if (!S.canCabo) return toast(S.caboWhy || "You can't call Caboo now");
  confirmCabo();
};

// Calling Caboo can't be undone, so ask for a second tap (confirm() is blocked in some browsers)
let caboTapAt = 0;
const caboTapActive = () => Date.now() - caboTapAt < 3000;
function confirmCabo() {
  if (caboTapActive()) { caboTapAt = 0; return socket.emit('cabo'); }
  caboTapAt = Date.now();
  render();
  setTimeout(() => { if (S) render(); }, 3050);
}

const POWER_INFO = {
  peek: 'peek at one of your own cards',
  spy: "spy on one opponent's card",
  blind: "blind swap one of yours with an opponent's",
  queen: "swap with an opponent and see your new card",
  king: "look at one of yours and an opponent's, then choose to swap",
};
const POWER_LABEL = { '7': 'Peek', '8': 'Peek', '9': 'Spy', '10': 'Spy', J: 'Blind swap', Q: 'Queen swap', K: 'King look' };
function label(c) { return !c ? '' : c.rank === 'JK' ? 'Joker' : c.rank + c.suit; }
function esc(s) { return String(s).replace(/[&<>"']/g, m => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m])); }

function renderResults() {
  const show = S.phase === 'roundEnd' || S.phase === 'gameOver';
  $('results').classList.toggle('hidden', !show);
  if (!show || !S.results) return;
  const over = S.phase === 'gameOver';
  const best = Math.min(...S.results.map(r => r.score));
  $('resTitle').textContent = over
    ? `🏆 ${S.results.filter(r => r.score === best).map(r => r.name).join(' & ')} wins!`
    : `Round ${S.round} results`;
  const body = $('resBody'); body.innerHTML = '';
  S.results.forEach(r => {
    const row = document.createElement('div'); row.className = 'res';
    row.innerHTML = `<span class="nm">${r.avatar} ${esc(r.name)}</span>`;
    const cards = document.createElement('div'); cards.className = 'cards';
    r.hand.forEach(c => cards.appendChild(cardEl(c)));
    row.appendChild(cards);
    row.insertAdjacentHTML('beforeend', `<span class="pts">hand ${r.total} → ${r.added >= 0 ? '+' : '−'}${Math.abs(r.added)}<br><b>Total ${r.score}</b></span>${r.note ? `<span class="note">${esc(r.note)}</span>` : ''}`);
    body.appendChild(row);
  });
  const host = S.hostId === S.myId;
  $('resBtn').classList.toggle('hidden', !host);
  $('resBtn').textContent = over ? 'New game' : 'Next round';
  $('resBtn').onclick = () => socket.emit(over ? 'newGame' : 'nextRound');
  $('resWait').textContent = host ? '' : 'Waiting for host…';
}
