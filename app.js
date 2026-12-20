'use strict';
/* Trap Door Chess web UI. All chess rules (legal moves, the drop of the outer ring, mate...) come
   from the engine itself through the custom "state" command, so the page cannot disagree with it. */

const NET_FILE = 'nn-5af11540bbfe.nnue';
const NET_SIZE_GUESS = 40119326;
const DROP_PLY = 24;
const GLYPH = { k: '\u265A\uFE0E', q: '\u265B\uFE0E', r: '\u265C\uFE0E', b: '\u265D\uFE0E', n: '\u265E\uFE0E', p: '\u265F\uFE0E' };
const FILES = 'abcdefgh';
const $ = (s) => document.querySelector(s);

/* ------------------------------------------------------------------ engine wrapper */
const Engine = {
  mod: null,
  listeners: [],
  searching: false,
  pending: null,
  resolveBest: null,
  onInfo: null,
  errors: [],
  readyPromise: null,
  readyResolve: null,

  handle(line) {
    if (line === 'info string trapdoor ready' && this.readyResolve) this.readyResolve();
    if (line.includes('ERROR')) this.errors.push(line);
    if (line.startsWith('bestmove')) {
      this.searching = false;
      if (this.resolveBest) this.resolveBest(line.split(/\s+/)[1]);
    } else if (line.startsWith('info') && this.onInfo) {
      this.onInfo(line);
    }
    for (const l of this.listeners.slice()) l(line);
  },
  send(cmd) {
    this.mod.ccall('uci_command', null, ['string'], [cmd]);
  },
  wait(prefix) {
    return new Promise((resolve) => {
      const l = (line) => {
        if (line.startsWith(prefix)) {
          this.listeners.splice(this.listeners.indexOf(l), 1);
          resolve(line);
        }
      };
      this.listeners.push(l);
    });
  },
  search(goCmd, onInfo) {
    this.searching = true;
    this.onInfo = onInfo || null;
    this.pending = new Promise((res) => { this.resolveBest = res; });
    this.send(goCmd);
    return this.pending;
  },
  async stop() {
    if (this.searching) {
      this.send('stop');
      await this.pending;
    }
    this.onInfo = null;
  },
};

/* ------------------------------------------------------------------ game state */
const G = {
  base: 'startpos',   // 'startpos' or a FEN
  moves: [],          // UCI moves since base
  st: null,           // last parsed engine state
  board: null,        // 8x8, board[rank][file] = piece char or ''
  prevBoard: null,
  prevDropped: false,
  mode: 'play',       // 'play' | 'analyze'
  human: 'w',
  flipped: false,
  sel: null,
  thinking: false,
  analyzing: true,
  token: 0,
  evalWhite: null,    // {cp} or {mate}
  lines: [],
  justDropped: false,
};

function parseState(line) {
  const parts = line.split(' | ');
  const fen = parts[0].replace(/^state fen /, '');
  const num = (name) => {
    const p = parts.find((x) => x.startsWith(name + ' '));
    return p ? parseInt(p.split(' ')[1], 10) : 0;
  };
  const legalPart = parts.find((x) => x.startsWith('legal')) || 'legal';
  const legal = legalPart.split(' ').slice(1).filter(Boolean);
  return { fen, ply: num('ply'), dropped: num('dropped') === 1, fell: num('fell'), check: num('check') === 1, legal,
           stm: fen.split(' ')[1] };
}

function parseBoard(fen) {
  const rows = fen.split(' ')[0].split('/');
  const b = [];
  for (let i = 0; i < 8; i++) {
    const rank = [];
    for (const ch of rows[i]) {
      if (/\d/.test(ch)) for (let k = 0; k < +ch; k++) rank.push('');
      else rank.push(ch);
    }
    b[7 - i] = rank; // b[0] is rank 1
  }
  return b;
}

const sqName = (f, r) => FILES[f] + (r + 1);
const isRim = (f, r) => f === 0 || f === 7 || r === 0 || r === 7;

function validFen(fen) {
  const p = fen.trim().split(/\s+/);
  if (p.length < 4) return false;
  const rows = p[0].split('/');
  if (rows.length !== 8) return false;
  for (const r of rows) {
    let n = 0;
    for (const ch of r) n += /\d/.test(ch) ? +ch : 1;
    if (n !== 8 || /[^1-8pnbrqkPNBRQK]/.test(r)) return false;
  }
  if ((p[0].match(/K/g) || []).length !== 1 || (p[0].match(/k/g) || []).length !== 1) return false;
  return p[1] === 'w' || p[1] === 'b';
}

/* ------------------------------------------------------------------ result / status helpers */
function gameOver() {
  return G.st && G.st.legal.length === 0;
}
function resultText() {
  const s = G.st;
  if (s.fell === 3) return 'Cả hai vua cùng rơi xuống cùng vòng ngoài: hòa.';
  if (s.fell & 1) return 'Vua Trắng rơi xuống cùng vòng ngoài. Đen thắng!';
  if (s.fell & 2) return 'Vua Đen rơi xuống cùng vòng ngoài. Trắng thắng!';
  if (s.check) return s.stm === 'w' ? 'Chiếu hết. Đen thắng!' : 'Chiếu hết. Trắng thắng!';
  return 'Hết nước đi (bí): hòa.';
}
function humanTurn() {
  if (!G.st || gameOver() || G.thinking) return false;
  if (G.mode === 'analyze') return true;
  return G.st.stm === G.human;
}

/* ------------------------------------------------------------------ rendering */
function render() {
  const boardEl = $('#board');
  boardEl.textContent = '';
  const s = G.st;
  if (!s) return;
  const b = G.board;
  const lastMove = G.moves.length ? G.moves[G.moves.length - 1] : null;
  const lastSqs = lastMove ? [lastMove.slice(0, 2), lastMove.slice(2, 4)] : [];
  const hints = new Map();
  if (G.sel && humanTurn()) {
    for (const m of s.legal) if (m.slice(0, 2) === G.sel) hints.set(m.slice(2, 4), true);
  }
  let kingSq = null;
  if (s.check) {
    outer: for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
      if (b[r][f] === (s.stm === 'w' ? 'K' : 'k')) { kingSq = sqName(f, r); break outer; }
    }
  }
  const warn = !s.dropped && DROP_PLY - s.ply <= 8;

  const ranks = G.flipped ? [0, 1, 2, 3, 4, 5, 6, 7] : [7, 6, 5, 4, 3, 2, 1, 0];
  const files = G.flipped ? [7, 6, 5, 4, 3, 2, 1, 0] : [0, 1, 2, 3, 4, 5, 6, 7];
  for (const r of ranks) {
    for (const f of files) {
      const name = sqName(f, r);
      const piece = b[r][f];
      const el = document.createElement('div');
      let cls = 'sq ' + ((f + r) % 2 === 0 ? 'd' : 'l');
      const rim = isRim(f, r);
      if (rim) cls += ' rim';
      if (rim && s.dropped) cls += ' gone';
      if (rim && s.dropped && G.justDropped) cls += ' justdropped';
      if (rim && warn && piece) cls += ' warn';
      if (lastSqs.includes(name)) cls += ' last';
      if (G.sel === name) cls += ' sel';
      if (hints.has(name)) {
        const selPiece = b[+G.sel[1] - 1][FILES.indexOf(G.sel[0])];
        const enPassant = selPiece.toLowerCase() === 'p' && G.sel[0] !== name[0];
        cls += ' hint' + (piece || enPassant ? ' cap' : '');
      }
      if (kingSq === name) cls += ' check';
      const mineHere = piece && humanTurn() && (piece === piece.toUpperCase() ? 'w' : 'b') === s.stm;
      if (mineHere || hints.has(name)) cls += ' mine';
      el.className = cls;
      el.dataset.sq = name;

      // coordinates on the edge squares of the view
      if (f === files[0]) { const c = document.createElement('span'); c.className = 'coord r'; c.textContent = r + 1; el.appendChild(c); }
      if (r === ranks[7]) { const c = document.createElement('span'); c.className = 'coord f'; c.textContent = FILES[f]; el.appendChild(c); }

      if (piece) {
        const p = document.createElement('span');
        p.className = 'piece ' + (piece === piece.toUpperCase() ? 'w' : 'b');
        p.textContent = GLYPH[piece.toLowerCase()];
        if (rim && s.dropped && piece.toLowerCase() === 'k') p.classList.add('fell');
        el.appendChild(p);
      } else if (rim && s.dropped && G.justDropped && G.prevBoard && G.prevBoard[r][f]) {
        // a piece that just fell: show it sinking
        const pp = G.prevBoard[r][f];
        const p = document.createElement('span');
        p.className = 'piece fell ' + (pp === pp.toUpperCase() ? 'w' : 'b');
        p.textContent = GLYPH[pp.toLowerCase()];
        el.appendChild(p);
      }
      boardEl.appendChild(el);
    }
  }

  // status
  const status = $('#status');
  status.classList.toggle('over', gameOver());
  if (gameOver()) status.textContent = resultText();
  else if (G.thinking) status.textContent = 'Máy đang suy nghĩ…';
  else {
    let t = 'Lượt ' + (s.stm === 'w' ? 'Trắng' : 'Đen');
    if (G.mode === 'play') t += humanTurn() ? ' (đến lượt bạn)' : '';
    if (s.check) t += ' – chiếu!';
    status.textContent = t;
  }

  // countdown
  const cd = $('#countdown');
  if (s.dropped) cd.textContent = 'Vòng ngoài đã rơi. Bàn còn 6x6, tốt phong cấp ở hàng 7/2.';
  else {
    const rem = DROP_PLY - s.ply;
    cd.innerHTML = 'Vòng ngoài rơi sau <b>' + rem + '</b> nước đi (tính cả hai bên). Quân nào còn ở rìa sẽ biến mất.';
  }

  // moves
  const mv = $('#moves');
  if (G.base === 'startpos') {
    const out = [];
    for (let i = 0; i < G.moves.length; i += 2) out.push((i / 2 + 1) + '. ' + G.moves[i] + (G.moves[i + 1] ? ' ' + G.moves[i + 1] : ''));
    mv.textContent = out.join('  ');
  } else mv.textContent = G.moves.join(' ');
  mv.scrollTop = mv.scrollHeight;

  renderEval();
  $('#undoBtn').disabled = G.moves.length === 0;
}

function evalString(e) {
  if (!e) return '';
  if (e.mate !== undefined) return (e.mate > 0 ? '+M' : '-M') + Math.abs(e.mate);
  const v = e.cp / 100;
  return (v > 0 ? '+' : '') + v.toFixed(2);
}

function renderEval() {
  const e = G.evalWhite;
  let pct = 50;
  if (e) {
    if (e.mate !== undefined) pct = e.mate > 0 ? 100 : 0;
    else pct = 100 / (1 + Math.exp(-e.cp / 400));
  }
  $('#evalfill').style.width = pct + '%';
  $('#evalbar').title = e ? 'Đánh giá: ' + evalString(e) + ' (dương = Trắng hơn)' : 'Chưa có đánh giá';
}

function renderLines() {
  const box = $('#lines');
  box.textContent = '';
  for (const l of G.lines) {
    if (!l) continue;
    const d = document.createElement('div');
    const ev = document.createElement('span');
    ev.className = 'ev';
    ev.textContent = evalString(l.e);
    d.appendChild(ev);
    d.appendChild(document.createTextNode(' d' + l.depth + '  ' + l.pv.slice(0, 10).join(' ')));
    box.appendChild(d);
  }
}

/* ------------------------------------------------------------------ engine interaction */
function positionCmd() {
  const b = G.base === 'startpos' ? 'startpos' : 'fen ' + G.base;
  return 'position ' + b + (G.moves.length ? ' moves ' + G.moves.join(' ') : '');
}

function parseInfo(line) {
  const m = line.match(/ depth (\d+) .*?score (cp|mate) (-?\d+).*? pv (.+)$/);
  if (!m) return null;
  const mp = line.match(/ multipv (\d+)/);
  const raw = m[2] === 'cp' ? { cp: +m[3] } : { mate: +m[3] };
  return { depth: +m[1], idx: mp ? +mp[1] : 1, raw, pv: m[4].trim().split(/\s+/) };
}
function toWhite(raw) {
  const sign = G.st && G.st.stm === 'b' ? -1 : 1;
  return raw.mate !== undefined ? { mate: raw.mate * sign } : { cp: raw.cp * sign };
}

// Position + state queries go to the engine strictly one at a time, so answers can never be mixed up.
let queryChain = Promise.resolve();
function queryState(positionCommand) {
  const p = queryChain.then(() => {
    const answer = Engine.wait('state ');
    Engine.send(positionCommand);
    Engine.send('state');
    return answer;
  });
  queryChain = p.catch(() => {});
  return p;
}

async function refresh() {
  const my = ++G.token;
  await Engine.stop();
  if (my !== G.token) return;
  G.sel = null;
  G.thinking = false;
  const line = await queryState(positionCmd());
  if (my !== G.token) return;
  const prevDropped = G.st ? G.st.dropped : false;
  G.prevBoard = G.board;
  G.st = parseState(line);
  G.board = parseBoard(G.st.fen);
  G.justDropped = G.st.dropped && !prevDropped && G.prevBoard !== null;
  G.lines = [];
  if (G.mode === 'analyze') renderLines();
  render();
  G.justDropped = false;
  if (gameOver()) {
    // final result on the evaluation bar
    const blackWins = G.st.fell === 3 ? null : (G.st.fell & 1) ? true : (G.st.fell & 2) ? false : G.st.check ? G.st.stm === 'w' : null;
    G.evalWhite = blackWins === null ? { cp: 0 } : { mate: blackWins ? -1 : 1 };
    renderEval();
    return;
  }
  if (G.mode === 'play' && G.st.stm !== G.human) await engineMove(my);
  else if (G.mode === 'analyze' && G.analyzing) startAnalysis(my);
}

async function engineMove(my) {
  const [skill, ms] = $('#level').value.split(',');
  G.thinking = true;
  render();
  Engine.send('setoption name Skill Level value ' + skill);
  Engine.send('setoption name MultiPV value 1');
  const best = await Engine.search('go movetime ' + ms, (line) => {
    const i = parseInfo(line);
    if (i && my === G.token) { G.evalWhite = toWhite(i.raw); renderEval(); }
  });
  if (my !== G.token) return;
  G.thinking = false;
  if (!best || best === '(none)') { render(); return; }
  G.moves.push(best);
  refresh();
}

function startAnalysis(my) {
  const n = +$('#multipv').value;
  Engine.send('setoption name Skill Level value 20');
  Engine.send('setoption name MultiPV value ' + n);
  G.lines = new Array(n).fill(null);
  Engine.search('go infinite', (line) => {
    if (my !== G.token) return;
    const i = parseInfo(line);
    if (!i || i.idx > n) return;
    const e = toWhite(i.raw);
    G.lines[i.idx - 1] = { e, depth: i.depth, pv: i.pv };
    if (i.idx === 1) { G.evalWhite = e; renderEval(); }
    renderLines();
  });
}

/* ------------------------------------------------------------------ user actions */
function commit(move) {
  G.moves.push(move);
  refresh();
}

function onBoardClick(ev) {
  const el = ev.target.closest('.sq');
  if (!el || !G.st || !humanTurn()) return;
  const name = el.dataset.sq;
  const s = G.st;
  if (G.sel) {
    const cands = s.legal.filter((m) => m.slice(0, 2) === G.sel && m.slice(2, 4) === name);
    if (cands.length === 1) return commit(cands[0]);
    if (cands.length > 1) return askPromotion(cands);
  }
  const f = FILES.indexOf(name[0]), r = +name[1] - 1;
  const piece = G.board[r][f];
  if (piece && (piece === piece.toUpperCase() ? 'w' : 'b') === s.stm && s.legal.some((m) => m.startsWith(name))) G.sel = name;
  else G.sel = null;
  render();
}

function askPromotion(cands) {
  const box = $('#promobox');
  box.textContent = '';
  const color = G.st.stm === 'w' ? 'w' : 'b';
  for (const m of cands) {
    const bt = document.createElement('button');
    const span = document.createElement('span');
    span.className = color;
    span.textContent = GLYPH[m[4]];
    bt.appendChild(span);
    bt.onclick = () => { $('#promo').classList.remove('show'); commit(m); };
    box.appendChild(bt);
  }
  $('#promo').classList.add('show');
}

async function newGame(fen) {
  // ucinewgame must never reach the engine while it is searching (it would wait for the search
  // and stop listening, so even "stop" would never be read)
  G.token++;
  await Engine.stop();
  G.base = fen || 'startpos';
  G.moves = [];
  G.evalWhite = null;
  G.human = $('#side').value;
  G.flipped = G.mode === 'play' ? G.human === 'b' : G.flipped;
  G.prevBoard = null;
  G.st = null;
  Engine.send('ucinewgame');
  refresh();
}

function undo() {
  if (!G.moves.length) return;
  const humanJustMoved = G.mode === 'play' && G.thinking;
  G.moves.pop();
  if (G.mode === 'play' && !humanJustMoved && G.moves.length) G.moves.pop();
  G.evalWhite = null;
  refresh();
}

function setMode(mode) {
  G.mode = mode;
  $('#tabPlay').classList.toggle('on', mode === 'play');
  $('#tabAnalyze').classList.toggle('on', mode === 'analyze');
  $('#playPanel').hidden = mode !== 'play';
  $('#analyzePanel').hidden = mode !== 'analyze';
  G.evalWhite = null;
  if (mode === 'analyze') { G.analyzing = true; $('#anaToggle').textContent = 'Dừng phân tích'; }
  refresh();
}

function bindUI() {
  $('#board').addEventListener('click', onBoardClick);
  $('#newBtn').onclick = () => newGame();
  $('#undoBtn').onclick = undo;
  $('#flipBtn').onclick = () => { G.flipped = !G.flipped; render(); };
  $('#tabPlay').onclick = () => setMode('play');
  $('#tabAnalyze').onclick = () => setMode('analyze');
  $('#side').onchange = () => newGame();
  $('#multipv').onchange = () => { if (G.mode === 'analyze') refresh(); };
  $('#anaToggle').onclick = async () => {
    G.analyzing = !G.analyzing;
    $('#anaToggle').textContent = G.analyzing ? 'Dừng phân tích' : 'Bật phân tích';
    if (G.analyzing) refresh(); else { G.token++; await Engine.stop(); }
  };
  $('#fenBtn').onclick = () => {
    const fen = $('#fen').value.trim();
    if (!validFen(fen)) { alert('FEN không hợp lệ (cần đủ 8 hàng, mỗi bên đúng một vua).'); return; }
    newGame(fen);
  };
}

/* ------------------------------------------------------------------ boot */
function setLoading(msg, frac) {
  $('#loadmsg').textContent = msg;
  const bar = $('#loadbar');
  if (frac === null) bar.removeAttribute('value'); else bar.value = frac;
}

async function loadNet() {
  const r = await fetch(NET_FILE);
  if (!r.ok) throw new Error('Không tải được file mạng NNUE (' + r.status + ')');
  // Content-Length may be the compressed size (servers gzip), so it must not be used to size the
  // buffer: the chunks are collected as they come and joined at the end. The known size of the
  // network is only used for the progress bar.
  const reader = r.body.getReader();
  const chunks = [];
  let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
    got += value.length;
    setLoading('Đang tải mạng đánh giá (' + Math.round(got / 1048576) + ' MB)…', Math.min(1, got / NET_SIZE_GUESS));
  }
  const out = new Uint8Array(got);
  let pos = 0;
  for (const c of chunks) { out.set(c, pos); pos += c.length; }
  if (got < 1000000) throw new Error('File mạng tải về quá nhỏ (' + got + ' byte)');
  return out;
}

async function boot() {
  try {
    if (!window.crossOriginIsolated) {
      setLoading('Đang bật chế độ cần thiết cho đa luồng… nếu trang không tự tải lại, hãy tải lại thủ công.', null);
      await new Promise((r) => setTimeout(r, 2500));
      if (!window.crossOriginIsolated) throw new Error('Trình duyệt chưa bật cross-origin isolation (cần https và service worker). Hãy mở trang qua https.');
    }
    if (typeof TrapDoorEngine === 'undefined') throw new Error('Không tìm thấy file engine.');
    setLoading('Đang khởi động engine…', null);
    Engine.readyPromise = new Promise((res) => { Engine.readyResolve = res; });
    Engine.mod = await TrapDoorEngine({
      print: (l) => Engine.handle(l),
      printErr: (l) => console.warn(l),
      locateFile: (p) => 'engine/' + p,
    });
    await Engine.readyPromise;

    const net = await loadNet();
    Engine.mod.FS.writeFile('/nn.nnue', net);
    Engine.send('setoption name EvalFile value /nn.nnue');
    Engine.send('setoption name Hash value 32');
    Engine.send('isready');
    await Engine.wait('readyok');
    if (Engine.errors.length) throw new Error('Engine báo lỗi: ' + Engine.errors[0]);

    $('#loading').style.display = 'none';
    bindUI();
    newGame();
  } catch (err) {
    console.error(err);
    setLoading('Lỗi: ' + (err && err.message ? err.message : err), 0);
    $('#loadbar').style.display = 'none';
    $('#status').textContent = 'Không khởi động được engine.';
  }
}

window.__td = { G, Engine }; // handy for debugging in the browser console
boot();
