// Batch 80: achievements. This file is data plus pure functions only: no
// database, no sockets, no timers. achievement-tracker.js applies it to live
// events and storage.js keeps the two tables.
//
// Model: every achievement is "counter `stat` has reached `target`". Counters
// are per account and only move through the ops built here:
//   { stat, add }  count something          { stat, max }  keep the best value
//   { stat, set }  bookkeeping (streaks, last day seen)
// Unlock rules for themes or anything else can hang off the earned ids later.
//
// The twelve older trophies (Trophy Case, flair titles) are a separate system
// and are deliberately not repeated here: no first legendary, sub-second,
// 1k/10k words, 7/30 day streak or single perfect Daily in this list.

const CATEGORIES = [
  { id: 'first', name: 'First steps' },
  { id: 'wins', name: 'Wins and streaks' },
  { id: 'daily', name: 'Daily' },
  { id: 'words', name: 'Word craft' },
  { id: 'modes', name: 'Modes' },
  { id: 'social', name: 'Social' },
  { id: 'dedication', name: 'Dedication' },
  { id: 'hidden', name: 'Hidden' },
];
const TIERS = ['bronze', 'silver', 'gold', 'platinum'];

const a = (id, name, desc, category, tier, stat, target, hidden) =>
  ({ id, name, desc, category, tier, stat, target, hidden: !!hidden });

const CATALOGUE = [
  // First steps
  a('first_word', 'Ice Breaker', 'Play your first word.', 'first', 'bronze', 'words', 1),
  a('first_game', 'Lit the Fuse', 'Play your first game.', 'first', 'bronze', 'games', 1),
  a('first_win', 'Last One Standing', 'Win a game against another player.', 'first', 'bronze', 'wins', 1),
  a('first_daily', 'Daily Bread', 'Finish a Daily.', 'first', 'bronze', 'dailies', 1),
  a('first_friend', 'Plus One', 'Become friends with another player.', 'first', 'bronze', 'friends', 1),
  a('first_rare', 'Rare Find', 'Play a Rare word.', 'first', 'bronze', 'rare_words', 1),
  a('first_epic', 'Epic Moment', 'Play an Epic word.', 'first', 'bronze', 'epic_words', 1),
  a('first_long', 'Long Story', 'Play a word with 12 or more letters.', 'first', 'bronze', 'long_words', 1),

  // Wins and streaks
  a('wins_10', 'Double Digits', 'Win 10 games.', 'wins', 'silver', 'wins', 10),
  a('wins_50', 'Bomb Squad', 'Win 50 games.', 'wins', 'gold', 'wins', 50),
  a('wins_100', 'Demolition Expert', 'Win 100 games.', 'wins', 'gold', 'wins', 100),
  a('wins_500', 'Defused Everything', 'Win 500 games.', 'wins', 'platinum', 'wins', 500),
  a('win_streak_3', 'Hat Trick', 'Win 3 games in a row.', 'wins', 'silver', 'win_streak_best', 3),
  a('win_streak_5', 'On a Roll', 'Win 5 games in a row.', 'wins', 'gold', 'win_streak_best', 5),
  a('win_streak_10', 'Unstoppable', 'Win 10 games in a row.', 'wins', 'platinum', 'win_streak_best', 10),
  a('flawless_1', 'Untouchable', 'Win a game without losing a life.', 'wins', 'silver', 'flawless_wins', 1),
  a('flawless_10', 'Bulletproof', 'Win 10 games without losing a life.', 'wins', 'gold', 'flawless_wins', 10),
  a('clutch_1', 'By a Thread', 'Win a game on your last life.', 'wins', 'silver', 'clutch_wins', 1),
  a('big_win', 'Crowd Control', 'Win a game with 6 or more players.', 'wins', 'gold', 'biggest_win', 6),
  a('hot_streak_15', 'Hot Streak', 'Play 15 words in a row without a slip in one game.', 'wins', 'silver', 'game_streak_best', 15),
  a('hot_streak_30', 'Inferno', 'Play 30 words in a row without a slip in one game.', 'wins', 'gold', 'game_streak_best', 30),
  a('alphabet_1', 'Alphabet Soup', 'Use the whole alphabet to earn an extra life.', 'wins', 'silver', 'alphabet_clears', 1),
  a('alphabet_10', 'A to Z and Back', 'Earn 10 extra lives from the alphabet.', 'wins', 'gold', 'alphabet_clears', 10),

  // Daily
  a('daily_streak_3', 'Habit Forming', 'Finish the Daily 3 days in a row.', 'daily', 'bronze', 'daily_streak_best', 3),
  a('daily_streak_7', 'Seven Day Fuse', 'Finish the Daily 7 days in a row.', 'daily', 'silver', 'daily_streak_best', 7),
  a('daily_streak_30', 'Daily Driver', 'Finish the Daily 30 days in a row.', 'daily', 'gold', 'daily_streak_best', 30),
  a('daily_streak_100', 'Clockwork', 'Finish the Daily 100 days in a row.', 'daily', 'platinum', 'daily_streak_best', 100),
  a('dailies_10', 'Regular Customer', 'Finish 10 Dailies.', 'daily', 'silver', 'dailies', 10),
  a('dailies_50', 'Subscriber', 'Finish 50 Dailies.', 'daily', 'gold', 'dailies', 50),
  a('dailies_100', 'Hundred Days of Words', 'Finish 100 Dailies.', 'daily', 'platinum', 'dailies', 100),
  a('daily_round_10', 'Warming Up', 'Reach round 10 in a Daily.', 'daily', 'bronze', 'daily_best_round', 10),
  a('daily_round_20', 'Deep Run', 'Reach round 20 in a Daily.', 'daily', 'silver', 'daily_best_round', 20),
  a('daily_perfect_5', 'Perfectionist', 'Clear all 30 rounds of the Daily 5 times.', 'daily', 'gold', 'daily_perfects', 5),
  a('daily_score_300', 'Scoreboard Material', 'Score 300 in a Daily.', 'daily', 'bronze', 'daily_best_score', 300),
  a('daily_score_500', 'High Roller', 'Score 500 in a Daily.', 'daily', 'silver', 'daily_best_score', 500),
  a('daily_score_750', 'Off the Charts', 'Score 750 in a Daily.', 'daily', 'gold', 'daily_best_score', 750),
  a('daily_clean', 'Clean Sheet', 'Clear the Daily without a single rejected word.', 'daily', 'gold', 'daily_clean', 1),
  a('daily_alphabet', 'Letter Perfect', 'Use the whole alphabet in one Daily.', 'daily', 'silver', 'daily_alphabets', 1),

  // Word craft
  a('words_100', 'Word Up', 'Play 100 words.', 'words', 'bronze', 'words', 100),
  a('words_25k', 'Walking Dictionary', 'Play 25,000 words.', 'words', 'platinum', 'words', 25000),
  a('long_25', 'Long-winded', 'Play 25 words with 12 or more letters.', 'words', 'silver', 'long_words', 25),
  a('long_100', 'Sesquipedalian', 'Play 100 words with 12 or more letters.', 'words', 'gold', 'long_words', 100),
  a('len_15', 'Fifteen Letters of Fame', 'Play a word with 15 or more letters.', 'words', 'silver', 'longest_word', 15),
  a('len_20', 'Mouthful', 'Play a word with 20 or more letters.', 'words', 'gold', 'longest_word', 20),
  // Epic words are the largest slice of the dictionary (about 44%, Rare about
  // 25%), so the gold Epic target sits well above the silver Rare one.
  a('rare_100', 'Rare Collector', 'Play 100 Rare words.', 'words', 'silver', 'rare_words', 100),
  a('epic_250', 'Epic Saga', 'Play 250 Epic words.', 'words', 'gold', 'epic_words', 250),
  // Batch 101: different Legendary words, not plays (the tracker keeps the set;
  // see LEGENDARY_DISTINCT). Earlier play-count awards stay earned.
  a('legendary_100', 'Hall of Legends', 'Play 100 different Legendary words.', 'words', 'platinum', 'legendary_distinct', 100),
  a('q_10', 'Mind Your Qs', 'Play 10 words with a Q.', 'words', 'bronze', 'q_words', 10),
  a('z_25', 'Catching Zs', 'Play 25 words with a Z.', 'words', 'silver', 'z_words', 25),
  a('x_25', 'X Marks the Spot', 'Play 25 words with an X.', 'words', 'silver', 'x_words', 25),
  a('j_25', 'Jay Walker', 'Play 25 words with a J.', 'words', 'silver', 'j_words', 25),
  a('qz_1', 'Quizmaster', 'Play a word with both a Q and a Z.', 'words', 'gold', 'qz_words', 1),
  a('vowels_1', 'Facetious', 'Play a word that uses all five vowels.', 'words', 'bronze', 'vowel_words', 1),
  a('quick_100', 'Quick on the Draw', 'Answer in under 2 seconds 100 times.', 'words', 'silver', 'quick_words', 100),
  a('quick_1000', 'Hair Trigger', 'Answer in under 2 seconds 1,000 times.', 'words', 'gold', 'quick_words', 1000),
  a('speed_long', 'Speed Reader', 'Play a word with 12 or more letters in under 3 seconds.', 'words', 'gold', 'speed_long', 1),
  a('points_60', 'Heavy Hitter', 'Play a single word worth 60 points or more.', 'words', 'silver', 'best_word_points', 60),
  a('points_100k', 'Six Figures', 'Score 100,000 points in total.', 'words', 'gold', 'points', 100000),

  // Modes
  a('classic_10', 'Classically Trained', 'Play 10 Classic games.', 'modes', 'bronze', 'classic_games', 10),
  a('classic_wins_25', 'Old School', 'Win 25 Classic games.', 'modes', 'gold', 'classic_wins', 25),
  a('scramble_10', 'Scrambled Eggs', 'Play 10 Scramble games.', 'modes', 'bronze', 'scramble_games', 10),
  a('scramble_wins_25', 'Sunny Side Up', 'Win 25 Scramble games.', 'modes', 'gold', 'scramble_wins', 25),
  a('qp_10', 'Quick Study', 'Play 10 Quick Play games.', 'modes', 'bronze', 'qp_games', 10),
  a('qp_wins_25', 'Fast Lane', 'Win 25 Quick Play games.', 'modes', 'gold', 'qp_wins', 25),
  a('duel_1', 'En Garde', 'Play a Duel.', 'modes', 'bronze', 'duel_games', 1),
  a('duel_wins_10', 'Duelist', 'Win 10 Duels.', 'modes', 'silver', 'duel_wins', 10),
  a('duel_wins_50', 'Saboteur', 'Win 50 Duels.', 'modes', 'gold', 'duel_wins', 50),
  a('practice_1', 'Dry Run', 'Finish a Practice run of 5 or more words.', 'modes', 'bronze', 'practice_runs', 1),
  a('practice_25', 'Bomb Range', 'Finish 25 Practice runs of 5 or more words.', 'modes', 'silver', 'practice_runs', 25),
  a('practice_50_words', 'Marathon Session', 'Play 50 words in one Practice run.', 'modes', 'gold', 'practice_best_words', 50),
  a('all_modes', 'Variety Pack', 'Play Classic, Scramble, Quick Play, a Duel and the Daily.', 'modes', 'silver', 'modes_played', 5),

  // Social
  a('friends_5', 'Full Lobby', 'Have 5 friends.', 'social', 'bronze', 'friends', 5),
  a('friends_10', 'Popular Demand', 'Have 10 friends.', 'social', 'silver', 'friends', 10),
  a('friends_25', 'Social Butterfly', 'Have 25 friends.', 'social', 'gold', 'friends', 25),
  a('invite_1', 'You Rang?', 'Have someone accept your room invite.', 'social', 'bronze', 'invites_accepted', 1),
  a('invite_10', 'Party Planner', 'Have 10 room invites accepted.', 'social', 'silver', 'invites_accepted', 10),
  a('friend_games_1', 'Better Together', 'Play a game with a friend.', 'social', 'bronze', 'friend_games', 1),
  a('friend_games_25', 'Usual Suspects', 'Play 25 games with friends.', 'social', 'silver', 'friend_games', 25),
  a('friend_games_100', 'Ride or Die', 'Play 100 games with friends.', 'social', 'gold', 'friend_games', 100),
  a('co_players_10', 'Mingler', 'Play with 10 different signed in players.', 'social', 'bronze', 'co_players', 10),
  a('co_players_50', 'Knows Everybody', 'Play with 50 different signed in players.', 'social', 'gold', 'co_players', 50),

  // Dedication
  a('games_10', 'Coming Back for More', 'Play 10 games.', 'dedication', 'bronze', 'games', 10),
  a('games_100', 'Frequent Flyer', 'Play 100 games.', 'dedication', 'silver', 'games', 100),
  a('games_500', 'Part of the Furniture', 'Play 500 games.', 'dedication', 'gold', 'games', 500),
  a('games_1000', 'Lifer', 'Play 1,000 games.', 'dedication', 'platinum', 'games', 1000),
  a('days_10', 'Ten Days In', 'Play on 10 different days.', 'dedication', 'bronze', 'days_played', 10),
  a('days_50', 'Fifty Days of Fuse', 'Play on 50 different days.', 'dedication', 'silver', 'days_played', 50),
  a('days_100', 'Century Club', 'Play on 100 different days.', 'dedication', 'gold', 'days_played', 100),
  a('days_365', 'Year of the Bomb', 'Play on 365 different days.', 'dedication', 'platinum', 'days_played', 365),
  a('day_streak_3', 'Three Day Weekend', 'Play 3 days in a row.', 'dedication', 'bronze', 'day_streak_best', 3),
  a('day_streak_14', 'Fortnight', 'Play 14 days in a row.', 'dedication', 'silver', 'day_streak_best', 14),
  a('day_streak_100', 'No Days Off', 'Play 100 days in a row.', 'dedication', 'platinum', 'day_streak_best', 100),
  a('lives_lost_100', 'Bomb Magnet', 'Lose 100 lives.', 'dedication', 'bronze', 'lives_lost', 100),

  // Hidden: masked in the list until earned.
  a('w_bomb', 'Self-Aware', 'Play the word BOMB.', 'hidden', 'silver', 'w_bomb', 1, true),
  a('w_party', 'Party Animal', 'Play a word with PARTY in it.', 'hidden', 'silver', 'w_party', 1, true),
  a('w_literal', 'Literal Minded', 'Answer a prompt with the prompt itself.', 'hidden', 'silver', 'w_literal', 1, true),
  a('palindrome', 'Racecar', 'Play a palindrome with 5 or more letters.', 'hidden', 'silver', 'palindromes', 1, true),
  a('novowel', 'Rhythm Section', 'Play a word with no A, E, I, O or U.', 'hidden', 'silver', 'novowel_words', 1, true),
  a('blink', 'Faster Than Thought', 'Answer in under half a second.', 'hidden', 'gold', 'blink_words', 1, true),
  a('len_25', 'Antidisestablishmentarianist', 'Play a word with 25 or more letters.', 'hidden', 'platinum', 'longest_word', 25, true),
  a('wordless', 'Stage Fright', 'Get knocked out of a game without playing a word.', 'hidden', 'bronze', 'wordless_games', 1, true),
  a('daily_round_score', 'On the Nose', 'Finish a Daily with a score that is an exact multiple of 100.', 'hidden', 'silver', 'daily_round_score', 1, true),
];
const BY_ID = new Map(CATALOGUE.map(x => [x.id, x]));

// Batch 101: how many DIFFERENT Legendary words an account has played. Not a
// play counter, so it is not built by wordOps: achievement-tracker.js keeps a
// per-account set of the words and sets this to the set's size (a max op).
const LEGENDARY_DISTINCT = 'legendary_distinct';

// Bookkeeping counters that are not progress toward anything by themselves.
const BF_STAT = '_bf';          // history backfill version already merged for this account
const BACKFILL_VERSION = 1;     // bump to make every account re-merge its history once

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0);
const get = (c, k) => num(c[k]);

// Whole days since the epoch, UTC (the same day boundary the Daily uses).
function dayNumber(ms) { return Math.floor(ms / 86400000); }
// 20261217 -> day number. NaN-safe: a bad value gives null.
function dateIntToDay(dateInt) {
  const n = Number(dateInt);
  if (!Number.isInteger(n) || n < 19700101 || n > 99991231) return null;
  const y = Math.floor(n / 10000), m = Math.floor(n / 100) % 100, d = n % 100;
  const t = Date.UTC(y, m - 1, d);
  const dt = new Date(t);
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return Math.floor(t / 86400000);
}

// ── Ops builders (pure) ───────────────────────────────────────────────────────

// Any activity on a day: days played and the running day streak.
function dayOps(counters, today) {
  const last = get(counters, 'last_day');
  if (!Number.isInteger(today) || today <= last) return []; // same day, or a clock that went backwards
  const streak = last && today === last + 1 ? get(counters, 'day_streak') + 1 : 1;
  return [
    { stat: 'last_day', set: today },
    { stat: 'days_played', add: 1 },
    { stat: 'day_streak', set: streak },
    { stat: 'day_streak_best', max: streak },
  ];
}

function isPalindrome(w) {
  for (let i = 0, j = w.length - 1; i < j; i++, j--) if (w[i] !== w[j]) return false;
  return true;
}

// One accepted word. ev: { word, tier, points, ms, prompt }.
function wordOps(ev) {
  const w = String((ev && ev.word) || '').toLowerCase();
  if (!w) return [];
  const ms = ev.ms == null ? null : Number(ev.ms);
  const pts = num(ev.points);
  const ops = [{ stat: 'words', add: 1 }, { stat: 'longest_word', max: w.length }];
  if (pts > 0) { ops.push({ stat: 'points', add: pts }); ops.push({ stat: 'best_word_points', max: pts }); }
  if (ev.tier === 'RARE') ops.push({ stat: 'rare_words', add: 1 });
  if (ev.tier === 'EPIC') ops.push({ stat: 'epic_words', add: 1 });
  if (ev.tier === 'LEGENDARY') ops.push({ stat: 'legendary_words', add: 1 });
  if (w.length >= 12) ops.push({ stat: 'long_words', add: 1 });
  const q = w.includes('q'), z = w.includes('z');
  if (q) ops.push({ stat: 'q_words', add: 1 });
  if (z) ops.push({ stat: 'z_words', add: 1 });
  if (w.includes('x')) ops.push({ stat: 'x_words', add: 1 });
  if (w.includes('j')) ops.push({ stat: 'j_words', add: 1 });
  if (q && z) ops.push({ stat: 'qz_words', add: 1 });
  if (['a', 'e', 'i', 'o', 'u'].every(v => w.includes(v))) ops.push({ stat: 'vowel_words', add: 1 });
  if (!/[aeiou]/.test(w)) ops.push({ stat: 'novowel_words', add: 1 });
  if (w.length >= 5 && isPalindrome(w)) ops.push({ stat: 'palindromes', add: 1 });
  if (ms != null && Number.isFinite(ms) && ms >= 0) {
    if (ms < 2000) ops.push({ stat: 'quick_words', add: 1 });
    if (ms < 500) ops.push({ stat: 'blink_words', add: 1 });
    if (ms < 3000 && w.length >= 12) ops.push({ stat: 'speed_long', add: 1 });
  }
  if (w === 'bomb') ops.push({ stat: 'w_bomb', add: 1 });
  if (w.includes('party')) ops.push({ stat: 'w_party', add: 1 });
  if (ev.prompt && w === String(ev.prompt).toLowerCase()) ops.push({ stat: 'w_literal', add: 1 });
  return ops;
}

// One ended room game, for one account that was seated when it started.
// g: { mode: 'classic'|'scramble'|'sabotage', quickplay, identities }
//    identities = how many DISTINCT people started (accounts by id, guests by
//    device); two tabs of one account or one device are one person.
// p: { won, left, lives, livesLost, extraLives, longestStreak, words }
//    left = no longer in the game when it ended (left or disconnected).
// The one rule for "a game": you were seated at the start and the game ended,
// whether you finished it or left it.
// A win needs a real contest (2 or more distinct people at the start) and at
// least MIN_WIN_WORDS accepted words from the winner, so an opponent quitting
// at once is not a free win. Leaving a contest is a loss and ends a win streak.
const MIN_WIN_WORDS = 3;
// How many distinct people a list of starting seats is. seats: [{ u, d, s }]
// (account id, device id, socket id; any may be null). Two seats are the same
// person when they share an account OR a device, so a second tab, signed in
// or not, never makes a contest. A seat with neither stands alone.
function countIdentities(seats) {
  const parent = new Map();
  const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
  const add = (k) => { if (!parent.has(k)) parent.set(k, k); return k; };
  let lone = 0;
  for (const seat of Array.isArray(seats) ? seats : []) {
    if (!seat) continue;
    const keys = [];
    if (seat.u != null) keys.push(add('u:' + seat.u));
    if (seat.d) keys.push(add('d:' + seat.d));
    if (!keys.length) { lone += 1; continue; }
    if (keys.length === 2) parent.set(find(keys[0]), find(keys[1]));
  }
  const roots = new Set();
  for (const k of parent.keys()) roots.add(find(k));
  return roots.size + lone;
}
function gameOps(counters, g, p) {
  if (!g || !p) return [];
  const ops = [{ stat: 'games', add: 1 }];
  const mode = g.mode === 'sabotage' ? 'duel' : (g.mode === 'scramble' ? 'scramble' : 'classic');
  ops.push({ stat: mode + '_games', add: 1 });
  if (g.quickplay) ops.push({ stat: 'qp_games', add: 1 });
  if (num(p.livesLost) > 0) ops.push({ stat: 'lives_lost', add: num(p.livesLost) });
  if (num(p.extraLives) > 0) ops.push({ stat: 'alphabet_clears', add: num(p.extraLives) });
  if (num(p.longestStreak) > 0) ops.push({ stat: 'game_streak_best', max: num(p.longestStreak) });
  if (num(g.identities) < 2) return ops; // not a contest: no win, no loss
  const stood = !!p.won && !p.left;
  if (stood && num(p.words) >= MIN_WIN_WORDS) {
    const streak = get(counters, 'win_streak') + 1;
    ops.push({ stat: 'wins', add: 1 }, { stat: mode + '_wins', add: 1 });
    if (g.quickplay) ops.push({ stat: 'qp_wins', add: 1 });
    ops.push({ stat: 'win_streak', set: streak }, { stat: 'win_streak_best', max: streak });
    ops.push({ stat: 'biggest_win', max: num(g.identities) });
    if (num(p.livesLost) === 0) ops.push({ stat: 'flawless_wins', add: 1 });
    else if (num(p.lives) === 1) ops.push({ stat: 'clutch_wins', add: 1 });
  } else if (!stood) {
    // Lost or left. (Standing last with too few words is neither a win nor a loss.)
    if (get(counters, 'win_streak') !== 0) ops.push({ stat: 'win_streak', set: 0 });
    if (!p.left && num(p.words) === 0 && num(p.lives) <= 0) ops.push({ stat: 'wordless_games', add: 1 });
  }
  return ops;
}

// What the social tables say after a game or a friend change.
// s: { friends, coPlayers, friendsHere } (any may be missing)
function socialOps(s) {
  const ops = [];
  if (!s) return ops;
  if (num(s.friends) > 0) ops.push({ stat: 'friends', max: num(s.friends) });
  if (num(s.coPlayers) > 0) ops.push({ stat: 'co_players', max: num(s.coPlayers) });
  if (num(s.friendsHere) > 0) ops.push({ stat: 'friend_games', add: 1 });
  return ops;
}

// One finished Daily run. Only the first scoring run of a date counts, so a
// replay with the prompts already seen earns nothing.
// run: { dateInt, score, round, completed, maxStreak, alphabetClears, total }
function dailyOps(counters, run) {
  if (!run) return [];
  const day = dateIntToDay(run.dateInt);
  if (day == null || num(run.score) <= 0) return []; // a run with no accepted word is not a finish
  const last = get(counters, 'daily_last_day');
  if (day <= last) return [];
  const total = num(run.total) || 30;
  const streak = last && day === last + 1 ? get(counters, 'daily_streak') + 1 : 1;
  const ops = [
    { stat: 'daily_last_day', set: day },
    { stat: 'dailies', add: 1 },
    { stat: 'daily_streak', set: streak },
    { stat: 'daily_streak_best', max: streak },
    { stat: 'daily_best_score', max: num(run.score) },
    { stat: 'daily_best_round', max: num(run.round) },
  ];
  const perfect = !!run.completed && num(run.round) >= total;
  if (perfect) ops.push({ stat: 'daily_perfects', add: 1 });
  if (perfect && num(run.maxStreak) >= total) ops.push({ stat: 'daily_clean', add: 1 });
  if (num(run.alphabetClears) > 0) ops.push({ stat: 'daily_alphabets', add: 1 });
  if (num(run.score) > 0 && num(run.score) % 100 === 0) ops.push({ stat: 'daily_round_score', add: 1 });
  return ops;
}

// One finished Practice run. Counters only: Practice still writes no stats,
// does not count as playing on a day and is not one of the "modes played".
// A run counts once it has MIN_PRACTICE_WORDS accepted words.
const MIN_PRACTICE_WORDS = 5;
function practiceOps(run) {
  const words = num(run && run.words);
  if (words < MIN_PRACTICE_WORDS) return [];
  return [{ stat: 'practice_runs', add: 1 }, { stat: 'practice_best_words', max: words }];
}

function inviteOps() { return [{ stat: 'invites_accepted', add: 1 }]; }

// Merge what the historical tables say into the live counters. Every count
// becomes max(live, history), so running it again changes nothing. Things the
// old tables never recorded (wins, lives, alphabet clears, invites, Practice,
// Quick Play) simply stay as they are.
// Approximation that remains: history only knows games in which the account
// played a word, so games it sat through wordless (or left at once) are not
// in the historical count; storage.achHistory also reports no games at all
// until some game has 3 or more of its words, so "Play your first game" is
// never handed out for a single stray word.
const HISTORY_MAX = [
  'words', 'points', 'best_word_points', 'longest_word', 'long_words',
  'rare_words', 'epic_words', 'legendary_words', 'q_words', 'z_words', 'x_words', 'j_words',
  'qz_words', 'vowel_words', 'novowel_words', 'palindromes', 'quick_words', 'blink_words',
  'speed_long', 'w_bomb', 'w_party', 'w_literal',
  'games', 'classic_games', 'scramble_games', 'duel_games',
  'days_played', 'day_streak_best',
  'dailies', 'daily_best_score', 'daily_best_round', 'daily_perfects', 'daily_streak_best', 'daily_round_score',
  'friends', 'co_players', 'friend_games',
];
function historyOps(counters, h) {
  const ops = [];
  if (!h) return ops;
  for (const k of HISTORY_MAX) { const v = Math.floor(num(h[k])); if (v > 0) ops.push({ stat: k, max: v }); }
  // Running streaks: adopt history's only when it is more recent, or as
  // recent with a longer run.
  const newer = (hl, hs, cl, cs) => hl > 0 && (hl > cl || (hl === cl && hs > cs));
  if (newer(num(h.last_day), num(h.day_streak), get(counters, 'last_day'), get(counters, 'day_streak'))) {
    ops.push({ stat: 'last_day', set: num(h.last_day) }, { stat: 'day_streak', set: Math.max(1, num(h.day_streak)) });
  }
  if (newer(num(h.daily_last_day), num(h.daily_streak), get(counters, 'daily_last_day'), get(counters, 'daily_streak'))) {
    ops.push({ stat: 'daily_last_day', set: num(h.daily_last_day) }, { stat: 'daily_streak', set: Math.max(1, num(h.daily_streak)) });
  }
  return ops;
}

// ── Applying and evaluating (pure apart from mutating the object passed in) ──

const MODE_STATS = ['classic_games', 'scramble_games', 'qp_games', 'duel_games', 'dailies'];
// Counters worked out from other counters.
function derived(counters) {
  return { modes_played: MODE_STATS.filter(k => get(counters, k) > 0).length };
}

// Mutates `counters`; returns the stats whose stored value changed.
function applyOps(counters, ops) {
  const changed = new Set();
  const put = (k, v) => { if (!Number.isFinite(v)) return; v = Math.floor(v); if (get(counters, k) !== v || !(k in counters)) { counters[k] = v; changed.add(k); } };
  for (const op of ops || []) {
    if (!op || typeof op.stat !== 'string') continue;
    const cur = get(counters, op.stat);
    if (op.add != null) { if (num(op.add) > 0) put(op.stat, cur + num(op.add)); }
    else if (op.max != null) { if (num(op.max) > cur) put(op.stat, num(op.max)); }
    else if (op.set != null) put(op.stat, num(op.set));
  }
  const d = derived(counters);
  for (const k of Object.keys(d)) if (get(counters, k) !== d[k]) put(k, d[k]);
  return changed;
}

function isMet(def, counters) { return get(counters, def.stat) >= def.target; }

// Ids whose target is met and that are not in `earned` (a Set or Map of ids).
function newlyEarned(counters, earned) {
  const out = [];
  for (const def of CATALOGUE) if (!(earned && earned.has(def.id)) && isMet(def, counters)) out.push(def.id);
  return out;
}

const publicDef = d => ({ id: d.id, name: d.name, desc: d.desc, category: d.category, tier: d.tier });

// The caller's own list: the whole catalogue with earned state and progress.
// A hidden achievement that is not earned yet gives nothing away: no real id,
// name, description, tier or progress.
function ownView(counters, earnedMap) {
  let hiddenN = 0;
  const list = CATALOGUE.map(d => {
    const at = earnedMap && earnedMap.get(d.id);
    if (d.hidden && !at) {
      hiddenN += 1;
      return { id: 'hidden_' + hiddenN, name: 'Hidden', desc: 'Keep playing to find this one.', category: d.category, tier: null, hidden: true, earned_at: null, progress: null };
    }
    const item = { ...publicDef(d), hidden: d.hidden, earned_at: at ? new Date(at).toISOString() : null, progress: null };
    if (!at && d.target > 1) item.progress = { have: Math.min(get(counters || {}, d.stat), d.target), need: d.target };
    return item;
  });
  return { total: CATALOGUE.length, earned: list.filter(x => x.earned_at).length, categories: CATEGORIES, achievements: list };
}

// What anyone may see on a profile: earned ones only, in catalogue order. An
// earned hidden achievement shows its name but not its description, which is
// the part that would give away how to get it.
function publicView(earnedRows) {
  const map = new Map((earnedRows || []).map(r => [r.id, r.earned_at]));
  const earned = CATALOGUE.filter(d => map.has(d.id)).map(d => ({
    ...publicDef(d), desc: d.hidden ? '' : d.desc, hidden: d.hidden, earned_at: new Date(map.get(d.id)).toISOString(),
  }));
  return { total: CATALOGUE.length, categories: CATEGORIES, earned };
}

module.exports = {
  CATALOGUE, CATEGORIES, TIERS, BY_ID, BF_STAT, BACKFILL_VERSION, LEGENDARY_DISTINCT, MIN_WIN_WORDS, MIN_PRACTICE_WORDS, countIdentities,
  dayNumber, dateIntToDay,
  dayOps, wordOps, gameOps, socialOps, dailyOps, practiceOps, inviteOps, historyOps,
  derived, applyOps, isMet, newlyEarned, ownView, publicView, publicDef,
};
