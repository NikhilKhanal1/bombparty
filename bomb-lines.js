'use strict';
// Batch 99: bomb lines. One small mechanism for short lines the bomb says in a
// tiny bubble for about two seconds. The server decides when; the text lives in
// lines.js (every list EMPTY until Nikhil approves lines). Lines go only to
// sockets with the 'bomb_lines' feature. The client holds a line while that
// player's own fuse burns and drops it after 8 seconds. Cosmetic only.

const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const KEY_POS = new Map();
ROWS.forEach((r, ri) => [...r].forEach((ch, ci) => KEY_POS.set(ch, [ri, ci])));

// 8+ of the same key in a row, or a run of 6+ keys where each is next to the
// one before it on the same keyboard row ("asdfgh", "poiuyt", "jkljkl").
function isKeyboardSmash(word) {
  const w = String(word || '').toLowerCase();
  if (/(.)\1{7,}/.test(w)) return true;
  let run = 1;
  for (let i = 1; i < w.length; i++) {
    const a = KEY_POS.get(w[i - 1]), b = KEY_POS.get(w[i]);
    if (a && b && a[0] === b[0] && Math.abs(a[1] - b[1]) === 1) { run++; if (run >= 6) return true; }
    else run = 1;
  }
  return false;
}

const MIN_GAP_MS = 5000;        // any line, per room
const REJECTION_GAP_MS = 30000; // rejection lines, per room
const LONG_WORD = 14;
const utcDay = t => new Date(t).toISOString().slice(0, 10);

function testLines() { // BP_BOMB_LINES_TEST=1 (tests only): one stand-in line per trigger
  return {
    keyboard_smash: ['test smash'], prompt_echo: ['test echo'], hi_bomb: ['test hi'],
    mutters: { legendary: ['test legendary'], long_word: ['test long'], last_second: ['test last'] },
    rejections: ['test reject 1', 'test reject 2'],
  };
}

function createBombLines({ io, featureOn, lines, now = Date.now }) {
  const L = lines || (process.env.BP_BOMB_LINES_TEST === '1' ? testLines() : require('./lines'));
  const listFor = (key) => {
    if (key.startsWith('mutter:')) { const m = L.mutters || {}; return m[key.slice(7)] || []; }
    return L[key] || [];
  };
  const state = room => room.bombLines || (room.bombLines = { last: 0, rejAt: 0, idx: {}, hiDay: '' });

  // Pick the next line for this room (rotating, so it never repeats until the
  // list has gone round) and send it. targets: 'room' or one socket.
  function say(code, room, key, target) {
    const list = listFor(key);
    if (!room || !list.length) return false;
    const st = state(room), t = now();
    if (t - st.last < MIN_GAP_MS) return false;
    const recipients = [];
    if (target && target !== 'room') {
      if (featureOn('bomb_lines', target.data.uid)) recipients.push(target);
    } else {
      for (const id of io.sockets.adapter.rooms.get(code) || []) {
        const s = io.sockets.sockets.get(id);
        if (s && featureOn('bomb_lines', s.data.uid)) recipients.push(s);
      }
    }
    if (!recipients.length) return false;
    const i = st.idx[key] || 0;
    st.idx[key] = i + 1;
    st.last = t;
    const text = String(list[i % list.length]);
    for (const s of recipients) s.emit('bomb_line', { text });
    return true;
  }

  // A rejected submission. In Scramble pass the submitter's socket as target
  // (rejections there are private); in Classic the whole room saw it.
  function onRejected({ code, room, word, prompt, reason, target }) {
    const w = String(word || '').toLowerCase();
    if (isKeyboardSmash(w)) return say(code, room, 'keyboard_smash', target);
    if (prompt && w === String(prompt).toLowerCase()) return say(code, room, 'prompt_echo', target);
    if (typeof reason === 'string' && reason.includes('not in the dictionary')) {
      const st = state(room || {});
      if (!room || now() - st.rejAt < REJECTION_GAP_MS) return false;
      const ok = say(code, room, 'rejections', target);
      if (ok) st.rejAt = now();
      return ok;
    }
    return false;
  }

  // An accepted word (after the turn has passed, or to the scramble submitter).
  function onAccepted({ code, room, word, prompt, tier, msLeft, target }) {
    const w = String(word || '').toLowerCase();
    if (prompt && w === String(prompt).toLowerCase()) return say(code, room, 'prompt_echo', target);
    if (tier === 'LEGENDARY' && say(code, room, 'mutter:legendary', target)) return true;
    if (w.length >= LONG_WORD && say(code, room, 'mutter:long_word', target)) return true;
    if (msLeft != null && msLeft >= 0 && msLeft < 1000 && say(code, room, 'mutter:last_second', target)) return true;
    return false;
  }

  // Room chat. "hi bomb" gets an answer once per room per UTC day, and only
  // while a game is running (a lobby has no bomb to answer, so the day's slot
  // is not spent there).
  function onChat({ code, room, text }) {
    if (!room || !room.game || !room.game.started || !/^\s*hi[,\s]+bomb\s*[.!?]*\s*$/i.test(String(text || ''))) return false;
    const st = state(room), day = utcDay(now());
    if (st.hiDay === day) return false;
    const ok = say(code, room, 'hi_bomb', 'room');
    if (ok) st.hiDay = day;
    return ok;
  }

  // Hook for any other situation: say(code, room, 'mutter:<name>', target).
  return { onRejected, onAccepted, onChat, say };
}

module.exports = { createBombLines, isKeyboardSmash, MIN_GAP_MS, REJECTION_GAP_MS };
