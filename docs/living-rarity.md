# Living rarity (batch 81)

**Goal.** A word everyone spams stops being graded as rare. Bounded, slow, fair to the Daily, and switched off by default (`BP_LIVE_RARITY`).

**Scale it was tuned for.** The live game has about 1,750 active identities in 30 days, 286 accounts and 137,000 word events, so the whole-game gates pass from day one. The safety comes from the player floors, the guest rules and the bounds below, not from waiting for traffic.

## Rule
The base grade is unchanged: the frequency-corpus tier in `data/tiers-v2.txt`. Play data adds a shift per word of -2, -1 or 0 tiers (and +1 if the "fresh" half is ever enabled).

**Who counts.** Distinct qualified players in the last 90 days. Raw play count never matters: one person playing a word 500 times is one player.
- Every account counts as 1.
- A guest device counts only with at least 20 accepted words AND plays on at least 3 different UTC days in the window, and then as half a player.

**Daily plays are excluded from the per-word counts.** Everyone gets the same Daily prompts, so many players giving the same answer there is forced, not a habit. Daily players still count as active players.

**Decay.** Each player counts by their most recent play of the word, halving every 30 days (today 1.0, 30 days 0.5, 60 days 0.25, gone at 90). The active population decays the same way. A word that stops being spammed recovers by itself in a few weeks.

**Down.** share = decayed weighted players of the word / decayed weighted active players.
- 1 tier down: share at least 4% and at least 15 weighted players
- 2 tiers down: share at least 10% and at least 40 weighted players
- a Legendary word loses at most 1 tier
- never below Common

**Up ("fresh"): shipped OFF** (`upQuota` 0). The code stays: a word whose prompts were answered by many players but that almost nobody plays can go up exactly one tier, never into Legendary, inside a quota per tier. Enable later with `BP_LIVE_RARITY_PARAMS='{"upQuota":0.01}'` once the down half has been watched on real data.

**Whole-game gates.** Nothing moves below 40 weighted players and 3,000 accepted words in the window.

## Daily fairness
One table per UTC day.
- The table for day D is built from plays before 00:00 UTC of day D-1, during D-1, and becomes active at midnight. A play therefore affects grades one to two days later.
- The server holds today's and tomorrow's tables and picks by UTC date; the Daily passes its own date.
- The first stored table for a day wins and is never rebuilt.
- A table is only used if it was finished and stored before its day began. A build that runs past midnight is thrown away (and deleted if already written), no build starts in the last ten minutes of a day, and at boot a stored table whose build time is not before the start of its day is ignored. A day without a usable table plays on base grades. Grades never change in the middle of a day.
- After a restart nothing is scored until today's stored table is loaded. The Daily answers 503 "starting" if that takes more than 4 seconds; practice and sockets wait up to 4 seconds. If the database cannot be read for about a minute at boot, today is fixed on base grades.

## Storage
`live_rarity_days (date_int, meta)`: one row per day, present even when nothing moved. `live_rarity_words (date_int, word, delta, base_tier, live_tier, players, plays, share, expected)`: only moved words. Kept 30 days. The scheduler follows the rank snapshot pattern: a check shortly after boot and every 30 minutes that tomorrow's table exists. The build yields to the event loop every few thousand rows and pauses between its three database scans.

## What is not touched
- Stored `word_events.tier` and `points` are as earned, forever: career stats, ranks, trophies, the legendary wall and old Daily runs are not rescored. New plays store the live tier and points of the day they were played.
- End of game summaries use the tier and points stored when each word was played.
- The signature word on profiles shows the base grade.

## What players see
When a played word was shifted, the word log row carries a small text tag next to the tier badge: "Overplayed: Epic to Rare" (or "Fresh: +1 tier"). The server sends `live: { base, tier, delta, trend }` on the Daily, Practice and `word_accepted` responses; it is `null` whenever the feature is off, and the tag code does nothing then.

## Manipulation
- One player, any number of plays: no effect.
- Invented guest devices: each needs 20 words on 3 different days and then counts half; 30 of them are needed for one tier and 80 for two, against a share of the whole active base. Legendary words can only ever lose one tier.
- Worst case if someone does all that: one word is worth 10 to 24 points less for a few weeks.
- Bounds are enforced where the table is computed and again where a grade is read.

## Switches
- Batch 96: on/off is the admin Features tab row "Living rarity" (`living_rarity`, Off or On only). A change is stored as pending and takes effect at the next 00:00 UTC (`day_switches` table, `day-switch.js`), so a day never mixes grades. Tomorrow's table is built as soon as tomorrow is switched on (and by the half-hour check); switched on in the last ten minutes of a UTC day, the first day plays on base grades and the table starts the day after.
- `BP_LIVE_RARITY` set: overrides the admin switch for every day (1/true/on/yes is on, anything else off). For tests and local runs, like `BP_FEATURES`.
- Off (default): every grade is exactly as before. The admin Rarity tab still shows a dry run on real data.
- Family tiers (`family_tiers`, batch 96) compose with this: shifts are applied to the base grade of the day, which is the family tier when that switch is on.
- No database: off.
- `BP_LIVE_RARITY_PARAMS='{"down1MinPlayers":20}'`: tune any numeric setting without a deploy.

## Simulation (scripts/simulate-live-rarity.js)
Synthetic players, 25% of whom play 15 show-off words whenever a prompt allows. At 2,500 simulated players (2,232 qualified, 372,693 words) exactly ten words move, all of them the planted ones:

    antidisestablishmentarianism   EPIC      -> UNCOMMON  players 481  share 19.6%  score 90 -> 66
    defenestrate                   EPIC      -> UNCOMMON  players 420  share 17.0%  score 58 -> 34
    sesquipedalian                 EPIC      -> UNCOMMON  players 378  share 15.5%  score 63 -> 39
    lackadaisical                  RARE      -> COMMON    players 366  share 14.9%  score 47 -> 31
    onomatopoeia                   RARE      -> COMMON    players 359  share 13.9%  score 44 -> 28
    xylophone                      RARE      -> COMMON    players 280  share 11.2%  score 39 -> 23
    borborygmus                    LEGENDARY -> EPIC      players 260  share 10.0%  score 77 -> 57
    pneumonia                      UNCOMMON  -> COMMON    players 255  share 10.5%  score 28 -> 22
    quizzical                      RARE      -> UNCOMMON  players 240  share  9.5%  score 40 -> 30
    rhythm                         UNCOMMON  -> COMMON    players 131  share  4.6%  score 23 -> 17
