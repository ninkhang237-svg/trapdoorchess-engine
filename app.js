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
  moves: [],          // UCI moves since base (the ones shown on the board)
  future: [],         // moves after the position being viewed (analysis: stepped back)
  endSuffix: '',      // + or # of the very last move of the whole line, remembered while stepping back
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
  moveMade: false,   // a move was just played (so its sound is due)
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

/* ------------------------------------------------------------------ standard notation (e4, Nf3, O-O) */
// Worked out in the browser from the board and the engine's coordinate moves (e2e4, g1f3).
const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';
const KN_STEPS = [[1, 2], [2, 1], [2, -1], [1, -2], [-1, -2], [-2, -1], [-2, 1], [-1, 2]];
const KG_STEPS = [[1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1], [0, -1], [1, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const ORTH = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const inBoard = (f, r) => f >= 0 && f < 8 && r >= 0 && r < 8;
const colorOf = (p) => (p === p.toUpperCase() ? 'w' : 'b');

function squareAttacked(b, f, r, by) {
  const pr = by === 'w' ? r - 1 : r + 1;
  for (const df of [-1, 1]) if (inBoard(f + df, pr) && b[pr][f + df] === (by === 'w' ? 'P' : 'p')) return true;
  for (const [df, dr] of KN_STEPS) if (inBoard(f + df, r + dr) && b[r + dr][f + df] === (by === 'w' ? 'N' : 'n')) return true;
  for (const [df, dr] of KG_STEPS) if (inBoard(f + df, r + dr) && b[r + dr][f + df] === (by === 'w' ? 'K' : 'k')) return true;
  for (const [dirs, kinds] of [[DIAG, 'bq'], [ORTH, 'rq']]) {
    for (const [df, dr] of dirs) {
      let x = f + df, y = r + dr;
      while (inBoard(x, y)) {
        const p = b[y][x];
        if (p) { if (colorOf(p) === by && kinds.includes(p.toLowerCase())) return true; break; }
        x += df; y += dr;
      }
    }
  }
  return false;
}

function inCheckJS(b, color) {
  const k = color === 'w' ? 'K' : 'k';
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) if (b[r][f] === k) return squareAttacked(b, f, r, color === 'w' ? 'b' : 'w');
  return false;
}

function applyUci(b, uci) {
  const nb = b.map((row) => row.slice());
  const f1 = FILES.indexOf(uci[0]), r1 = +uci[1] - 1, f2 = FILES.indexOf(uci[2]), r2 = +uci[3] - 1;
  let p = nb[r1][f1];
  if (!p) return nb;
  const t = p.toLowerCase();
  if (t === 'p' && f1 !== f2 && !nb[r2][f2]) nb[r1][f2] = '';            // en passant
  if (t === 'k' && Math.abs(f2 - f1) === 2) {                            // castling: move the rook too
    const rf = f2 > f1 ? 7 : 0, rt = f2 > f1 ? f2 - 1 : f2 + 1;
    nb[r1][rt] = nb[r1][rf]; nb[r1][rf] = '';
  }
  if (uci[4]) p = colorOf(p) === 'w' ? uci[4].toUpperCase() : uci[4].toLowerCase();
  nb[r2][f2] = p; nb[r1][f1] = '';
  return nb;
}

function dropRim(b) {
  return b.map((row, r) => row.map((p, f) => (isRim(f, r) ? '' : p)));
}

function canReach(b, p, f, r, tf, tr) {
  const t = p.toLowerCase();
  const df = tf - f, dr = tr - r;
  if (t === 'n') return (Math.abs(df) === 1 && Math.abs(dr) === 2) || (Math.abs(df) === 2 && Math.abs(dr) === 1);
  if (t === 'k') return Math.max(Math.abs(df), Math.abs(dr)) === 1;
  const diag = Math.abs(df) === Math.abs(dr), orth = df === 0 || dr === 0;
  if (!((t === 'b' && diag) || (t === 'r' && orth) || (t === 'q' && (diag || orth)))) return false;
  const sx = Math.sign(df), sy = Math.sign(dr);
  let x = f + sx, y = r + sy;
  while (x !== tf || y !== tr) { if (b[y][x]) return false; x += sx; y += sy; }
  return true;
}

// SAN of one move without the + / # suffix. b = board before the move.
function sanBase(b, uci) {
  const f1 = FILES.indexOf(uci[0]), r1 = +uci[1] - 1, f2 = FILES.indexOf(uci[2]), r2 = +uci[3] - 1;
  const p = b[r1][f1];
  if (!p) return uci;
  const t = p.toLowerCase(), col = colorOf(p), dest = uci.slice(2, 4);
  const cap = !!b[r2][f2] || (t === 'p' && f1 !== f2);
  if (t === 'k' && Math.abs(f2 - f1) === 2) return f2 > f1 ? 'O-O' : 'O-O-O';
  if (t === 'p') {
    return (cap ? FILES[f1] + 'x' : '') + dest + (uci[4] ? '=' + uci[4].toUpperCase() : '');
  }
  let s = t.toUpperCase();
  const others = [];
  for (let r = 0; r < 8; r++) for (let f = 0; f < 8; f++) {
    if ((f === f1 && r === r1) || b[r][f] !== p) continue;
    if (canReach(b, p, f, r, f2, r2) && !inCheckJS(applyUci(b, FILES[f] + (r + 1) + dest), col)) others.push([f, r]);
  }
  if (others.length) {
    if (!others.some((o) => o[0] === f1)) s += FILES[f1];
    else if (!others.some((o) => o[1] === r1)) s += (r1 + 1);
    else s += FILES[f1] + (r1 + 1);
  }
  return s + (cap ? 'x' : '') + dest;
}

function basePly() {
  if (G.base === 'startpos') return 0;
  const p = G.base.trim().split(/\s+/);
  const fm = parseInt(p[5], 10) || 1;
  return (fm - 1) * 2 + (p[1] === 'b' ? 1 : 0);
}

// SAN for every move played so far (G.moves), replayed from the starting position.
function historySan(moves) {
  const out = [];
  try {
    let b = parseBoard(G.base === 'startpos' ? START_FEN : G.base);
    let ply = basePly();
    for (let i = 0; i < moves.length; i++) {
      const m = moves[i];
      const p = b[+m[1] - 1][FILES.indexOf(m[0])];
      if (!p) { out.push(m); continue; }
      let s = sanBase(b, m);
      let nb = applyUci(b, m);
      ply++;
      if (ply === DROP_PLY) nb = dropRim(nb);
      if (inCheckJS(nb, colorOf(p) === 'w' ? 'b' : 'w')) s += '+';
      out.push(s);
      b = nb;
    }
    // the last move: trust the engine about check / mate
    const s = G.st;
    if (out.length && G.future.length) {
      out[out.length - 1] = out[out.length - 1].replace(/[+#]$/, '') + G.endSuffix;
    } else if (out.length && s && s.ply === basePly() + G.moves.length) {
      let last = out[out.length - 1].replace(/[+#]$/, '');
      if (gameOver() && s.check && !s.fell) last += '#';
      else if (s.check) last += '+';
      out[out.length - 1] = last;
    }
  } catch (e) {
    return moves.slice();
  }
  return out;
}

function movesHtml() {
  const full = G.moves.concat(G.future);
  const san = historySan(full);
  const ply0 = basePly();
  const cell = (txt, n) => '<span class="m' + (n === G.moves.length ? ' cur' : '') + '" data-n="' + n + '">' + txt + '</span>';
  const items = [];
  let cur = null;
  for (let i = 0; i < san.length; i++) {
    const pl = ply0 + i, no = Math.floor(pl / 2) + 1;
    if (pl % 2 === 0) { cur = { no, w: san[i], nw: i + 1, b: null, nb: 0 }; items.push(cur); }
    else if (cur && cur.no === no) { cur.b = san[i]; cur.nb = i + 1; }
    else { cur = { no, w: null, nw: 0, b: san[i], nb: i + 1 }; items.push(cur); }
  }
  return items.map((x) => (x.w === null ? '<b>' + x.no + '...</b> ' + cell(x.b, x.nb)
    : '<b>' + x.no + '.</b> ' + cell(x.w, x.nw) + (x.b ? ' ' + cell(x.b, x.nb) : '')));
}

// A line of engine moves (UCI) from the current position, shown in standard notation.
function pvSan(pv, count) {
  const s = G.st;
  try {
    let b = G.board.map((row) => row.slice());
    let ply = s.ply;
    const parts = [];
    for (let i = 0; i < Math.min(pv.length, count); i++) {
      const m = pv[i];
      const p = b[+m[1] - 1][FILES.indexOf(m[0])];
      if (!p) break;
      let t = sanBase(b, m);
      let nb = applyUci(b, m);
      const no = Math.floor(ply / 2) + 1;
      ply++;
      if (!s.dropped && ply === DROP_PLY) nb = dropRim(nb);
      if (inCheckJS(nb, colorOf(p) === 'w' ? 'b' : 'w')) t += '+';
      parts.push(ply % 2 === 1 ? no + '. ' + t : (i === 0 ? no + '... ' + t : t));
      b = nb;
    }
    return parts.join(' ');
  } catch (e) {
    return pv.slice(0, count).join(' ');
  }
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


/* ------------------------------------------------------------------ sounds (synthesised, no audio files) */
const Sound = {
  ctx: null,
  on: true,
  init() {
    try {
      if (!this.ctx) {
        const C = window.AudioContext || window.webkitAudioContext;
        if (C) this.ctx = new C();
      }
      if (this.ctx && this.ctx.state === 'suspended') this.ctx.resume();
    } catch (e) { /* no audio available */ }
  },
  noise(t, dur, type, freq, q, vol) {
    const c = this.ctx, n = Math.max(1, Math.floor(c.sampleRate * dur));
    const buf = c.createBuffer(1, n, c.sampleRate), d = buf.getChannelData(0);
    for (let i = 0; i < n; i++) d[i] = Math.random() * 2 - 1;
    const src = c.createBufferSource(); src.buffer = buf;
    const f = c.createBiquadFilter(); f.type = type; f.frequency.setValueAtTime(freq[0], t); f.Q.value = q;
    if (freq[1] !== freq[0]) f.frequency.exponentialRampToValueAtTime(freq[1], t + dur);
    const g = c.createGain(); g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    src.connect(f); f.connect(g); g.connect(c.destination); src.start(t); src.stop(t + dur);
  },
  tone(t, dur, type, f0, f1, vol) {
    const c = this.ctx, o = c.createOscillator(), g = c.createGain();
    o.type = type; o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(f1, t + dur);
    g.gain.setValueAtTime(vol, t); g.gain.exponentialRampToValueAtTime(0.001, t + dur);
    o.connect(g); g.connect(c.destination); o.start(t); o.stop(t + dur + 0.02);
  },
  play(kind, delay) {
    if (!this.on) return;
    this.init();
    const c = this.ctx;
    if (!c || c.state !== 'running') return;
    const t = c.currentTime + (delay || 0) / 1000;
    switch (kind) {
      case 'move':      // wooden tap
        this.noise(t, 0.06, 'bandpass', [1800, 1800], 1, 0.5);
        this.tone(t, 0.09, 'sine', 190, 90, 0.45);
        break;
      case 'capture':   // heavier double tap
        this.noise(t, 0.10, 'bandpass', [1200, 1200], 0.8, 0.9);
        this.tone(t, 0.13, 'sine', 160, 55, 0.7);
        this.noise(t + 0.045, 0.07, 'bandpass', [2200, 2200], 1, 0.4);
        break;
      case 'check':     // two quick beeps, rising
        this.tone(t, 0.12, 'triangle', 880, 880, 0.28);
        this.tone(t + 0.13, 0.16, 'triangle', 1175, 1175, 0.28);
        break;
      case 'mate':      // falling fanfare with a low thump
        this.tone(t, 0.24, 'triangle', 660, 660, 0.3);
        this.tone(t + 0.22, 0.24, 'triangle', 523, 523, 0.3);
        this.tone(t + 0.44, 0.5, 'triangle', 392, 392, 0.32);
        this.tone(t, 0.5, 'sine', 110, 60, 0.4);
        break;
      case 'end':       // draw / stalemate / a king fell: two soft falling notes
        this.tone(t, 0.3, 'sine', 440, 440, 0.3);
        this.tone(t + 0.28, 0.5, 'sine', 330, 330, 0.3);
        break;
      case 'drop':      // the trap door: creak, rumble, heavy thud
        this.tone(t, 0.28, 'square', 320, 120, 0.08);
        this.noise(t + 0.05, 1.0, 'lowpass', [900, 70], 1.2, 0.8);
        this.tone(t + 0.05, 1.0, 'sawtooth', 95, 32, 0.28);
        this.tone(t + 0.55, 0.35, 'sine', 85, 38, 0.9);
        this.noise(t + 0.55, 0.18, 'lowpass', [500, 120], 1, 0.7);
        break;
    }
  },
  setOn(v) {
    this.on = v;
    try { localStorage.setItem('trapdoor-sound', v ? '1' : '0'); } catch (e) {}
    $('#soundBtn').textContent = (v ? '🔊' : '🔇') + ' Âm thanh';
  },
  load() {
    let v = true;
    try { v = localStorage.getItem('trapdoor-sound') !== '0'; } catch (e) {}
    this.setOn(v);
  },
};

// Which sound a move deserves, from the position before and after it.
function countPieces(board) {
  let n = 0;
  if (board) for (const rank of board) for (const p of rank) if (p) n++;
  return n;
}
function playMoveSounds(captured, justDropped) {
  const s = G.st, over = gameOver();
  if (justDropped) {
    Sound.play('drop');
    if (over) Sound.play('end', 1300);
    else if (s.check) Sound.play('check', 1300);
    return;
  }
  if (over) Sound.play(s.check && !s.fell ? 'mate' : 'end');
  else if (s.check) Sound.play('check');
  else if (captured) Sound.play('capture');
  else Sound.play('move');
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

  // moves: white and black separated by one space, pairs by a wider gap
  const mv = $('#moves');
  mv.textContent = '';
  const addMove = (html) => { const sp = document.createElement('span'); sp.className = 'mv'; sp.innerHTML = html; mv.appendChild(sp); mv.appendChild(document.createTextNode(' ')); };
  for (const h of movesHtml()) addMove(h);
  mv.classList.toggle('nav', G.mode === 'analyze');
  const curEl = mv.querySelector('.cur');
  if (curEl) {
    const r = curEl.getBoundingClientRect(), pr = mv.getBoundingClientRect();
    if (r.bottom > pr.bottom) mv.scrollTop += r.bottom - pr.bottom + 4;
    else if (r.top < pr.top) mv.scrollTop -= pr.top - r.top + 4;
  } else mv.scrollTop = 0;
  $('#navbar').hidden = G.mode !== 'analyze';
  const atStart = G.moves.length === 0, atEnd = G.future.length === 0;
  $('#navFirst').disabled = atStart; $('#navPrev').disabled = atStart;
  $('#navNext').disabled = atEnd; $('#navLast').disabled = atEnd;

  renderEval();
  renderArrow();
  $('#undoBtn').disabled = G.moves.length === 0;
}

function evalString(e) {
  if (!e) return '';
  if (e.mate !== undefined) return (e.mate > 0 ? '+M' : '-M') + Math.abs(e.mate);
  const v = e.cp / 100;
  return (v > 0 ? '+' : '') + v.toFixed(2);
}

function renderEval() {
  const bar = $('#evalv');
  bar.hidden = G.mode !== 'analyze';
  const e = G.evalWhite;
  let pct = 50;
  if (e) {
    if (e.mate !== undefined) pct = e.mate > 0 ? 100 : 0;
    else pct = 100 / (1 + Math.exp(-e.cp / 400));
  }
  $('#evalvfill').style.height = pct + '%';
  bar.classList.toggle('flip', G.flipped);
  let txt = '';
  if (e) {
    if (G.st && gameOver()) txt = e.mate !== undefined ? (e.mate > 0 ? '1-0' : '0-1') : '\u00BD';
    else if (e.mate !== undefined) txt = 'M' + Math.abs(e.mate);
    else txt = Math.abs(e.cp / 100).toFixed(1);
  }
  const whiteBetter = !e || (e.mate !== undefined ? e.mate > 0 : e.cp >= 0);
  const whiteEnd = G.flipped ? 'top' : 'bottom';
  const blackEnd = G.flipped ? 'bottom' : 'top';
  const t = $('#evaltxt');
  t.textContent = txt;
  t.className = (whiteBetter ? whiteEnd + ' dark' : blackEnd + ' light');
  bar.title = e ? 'Đánh giá: ' + evalString(e) + ' (dương = Trắng hơn)' : 'Chưa có đánh giá';
}

// Arrow for the engine's best move (analysis tab only)
function renderArrow() {
  const svg = $('#arrows');
  svg.textContent = '';
  const l = G.lines && G.lines[0];
  if (G.mode !== 'analyze' || !l || !l.pv.length || !G.st || gameOver()) return;
  const m = l.pv[0];
  const f1 = FILES.indexOf(m[0]), r1 = +m[1] - 1, f2 = FILES.indexOf(m[2]), r2 = +m[3] - 1;
  if (f1 < 0 || f2 < 0 || !(r1 >= 0 && r1 < 8 && r2 >= 0 && r2 < 8)) return;
  const cx = (f) => (G.flipped ? 7 - f : f) * 100 + 50;
  const cy = (r) => (G.flipped ? r : 7 - r) * 100 + 50;
  const x1 = cx(f1), y1 = cy(r1), x2 = cx(f2), y2 = cy(r2);
  const len = Math.hypot(x2 - x1, y2 - y1);
  if (len < 1) return;
  const ux = (x2 - x1) / len, uy = (y2 - y1) / len;
  const head = 38, half = 30, sx = x1 + ux * 22, sy = y1 + uy * 22;      // start a little off the centre
  const bx = x2 - ux * head, by = y2 - uy * head;                         // where the shaft meets the head
  const NS = 'http://www.w3.org/2000/svg';
  const g = document.createElementNS(NS, 'g');
  g.setAttribute('opacity', '0.8');
  const line = document.createElementNS(NS, 'line');
  for (const [k, v] of Object.entries({ x1: sx, y1: sy, x2: bx, y2: by, stroke: '#2e9e57', 'stroke-width': 16, 'stroke-linecap': 'round' })) line.setAttribute(k, v);
  const poly = document.createElementNS(NS, 'polygon');
  poly.setAttribute('fill', '#2e9e57');
  poly.setAttribute('points', [[x2, y2], [bx - uy * half, by + ux * half], [bx + uy * half, by - ux * half]].map((p) => p[0].toFixed(1) + ',' + p[1].toFixed(1)).join(' '));
  g.appendChild(line); g.appendChild(poly);
  svg.appendChild(g);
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
    d.title = 'Độ sâu ' + l.depth;
    d.appendChild(document.createTextNode('  ' + pvSan(l.pv, 10)));
    box.appendChild(d);
  }
  renderArrow();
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
  const soundDue = G.moveMade;
  G.moveMade = false;
  G.lines = [];
  if (G.mode === 'analyze') renderLines();
  render();
  if (soundDue) playMoveSounds(countPieces(G.prevBoard) > countPieces(G.board), G.justDropped);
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
  G.moveMade = true;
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
  G.future = []; G.endSuffix = '';
  G.moves.push(move);
  G.moveMade = true;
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
  G.moves = []; G.future = []; G.endSuffix = '';
  G.evalWhite = null;
  G.human = $('#side').value;
  G.flipped = G.mode === 'play' ? G.human === 'b' : G.flipped;
  G.prevBoard = null;
  G.st = null;
  Engine.send('ucinewgame');
  refresh();
}

// Analysis: step through the game without losing the moves that come after.
function goTo(n) {
  const total = G.moves.length + G.future.length;
  n = Math.max(0, Math.min(total, n));
  if (n === G.moves.length || G.mode !== 'analyze') return;
  const s = G.st;
  if (!G.future.length && s && s.ply === basePly() + G.moves.length) {
    G.endSuffix = gameOver() && s.check && !s.fell ? '#' : (s.check ? '+' : '');
  }
  const all = G.moves.concat(G.future);
  const forwardOne = n === G.moves.length + 1;
  G.moves = all.slice(0, n);
  G.future = all.slice(n);
  if (!G.future.length) G.endSuffix = '';
  G.moveMade = forwardOne;
  G.evalWhite = null;
  refresh();
}

function undo() {
  if (!G.moves.length) return;
  G.future = []; G.endSuffix = '';
  const humanJustMoved = G.mode === 'play' && G.thinking;
  G.moves.pop();
  if (G.mode === 'play' && !humanJustMoved && G.moves.length) G.moves.pop();
  G.evalWhite = null;
  refresh();
}

function setMode(mode) {
  G.mode = mode;
  if (mode === 'play' && G.future.length) { G.moves = G.moves.concat(G.future); G.future = []; G.endSuffix = ''; }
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
  $('#soundBtn').onclick = () => { Sound.init(); Sound.setOn(!Sound.on); if (Sound.on) Sound.play('move'); };
  document.addEventListener('pointerdown', () => Sound.init(), { once: true });
  Sound.load();
  $('#navFirst').onclick = () => goTo(0);
  $('#navPrev').onclick = () => goTo(G.moves.length - 1);
  $('#navNext').onclick = () => goTo(G.moves.length + 1);
  $('#navLast').onclick = () => goTo(G.moves.length + G.future.length);
  $('#moves').addEventListener('click', (e) => {
    const el = e.target.closest('.m');
    if (el && G.mode === 'analyze') goTo(+el.dataset.n);
  });
  document.addEventListener('keydown', (e) => {
    if (G.mode !== 'analyze' || /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) || e.ctrlKey || e.metaKey || e.altKey) return;
    const total = G.moves.length + G.future.length;
    if (e.key === 'ArrowLeft') goTo(G.moves.length - 1);
    else if (e.key === 'ArrowRight') goTo(G.moves.length + 1);
    else if (e.key === 'Home') goTo(0);
    else if (e.key === 'End') goTo(total);
    else return;
    e.preventDefault();
  });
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

// In-app browsers (Messenger, Zalo, Facebook...) cannot run the engine: tell the person how to leave them.
function showOpenInBrowser() {
  const ua = navigator.userAgent || '';
  const inApp = /FBAN|FBAV|FB_IAB|Messenger|Instagram|Zalo|Line\/|; wv\)/i.test(ua);
  const android = /Android/i.test(ua);
  const box = $('#loading');
  box.textContent = '';
  const mk = (tag, txt, css) => { const e = document.createElement(tag); if (txt) e.textContent = txt; if (css) e.style.cssText = css; box.appendChild(e); return e; };
  mk('div', inApp ? 'Trình duyệt trong ứng dụng này không chạy được engine.' : 'Trình duyệt này chưa chạy được engine.', 'font-size:1.15rem;font-weight:700');
  mk('div', 'Hãy mở trang bằng Chrome hoặc Safari: bấm dấu ⋯ (hoặc biểu tượng la bàn) ở góc màn hình, chọn "Mở bằng trình duyệt" (Open in browser / Open in Safari). Hoặc bấm nút bên dưới.', 'max-width:420px;line-height:1.5');
  if (android) {
    const a = mk('a', 'Mở bằng Chrome', 'background:#2f5d9e;color:#fff;padding:10px 18px;border-radius:8px;text-decoration:none;font-weight:600');
    a.href = 'intent://' + location.host + location.pathname + location.search + '#Intent;scheme=https;package=com.android.chrome;end';
  }
  const bt = mk('button', 'Sao chép link', 'font:inherit;padding:10px 18px;border-radius:8px;border:0;background:#fff;color:#1f2430;font-weight:600');
  bt.onclick = async () => {
    try { await navigator.clipboard.writeText(location.href); bt.textContent = 'Đã sao chép. Hãy dán vào Chrome hoặc Safari.'; }
    catch (e) { window.prompt('Sao chép link này rồi dán vào Chrome hoặc Safari:', location.href); }
  };
  $('#status').textContent = 'Cần mở bằng Chrome hoặc Safari.';
}

async function boot() {
  try {
    if (!window.crossOriginIsolated) {
      setLoading('Đang bật chế độ cần thiết cho đa luồng… nếu trang không tự tải lại, hãy tải lại thủ công.', null);
      await new Promise((r) => setTimeout(r, 2500));
      if (!window.crossOriginIsolated) { showOpenInBrowser(); return; }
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
    if (err && err.noIso) {
      const bt = document.createElement('button');
      bt.textContent = 'Sao chép link trang';
      bt.onclick = async () => {
        try { await navigator.clipboard.writeText(location.href); bt.textContent = 'Đã sao chép! Hãy dán vào Safari/Chrome'; }
        catch (e2) { window.prompt('Sao chép link này rồi dán vào Safari/Chrome:', location.href); }
      };
      $('#loading').appendChild(bt);
    }
  }
}

window.__td = { G, Engine, Sound }; // handy for debugging in the browser console
boot();
