'use strict';
// Batch 99: every line the bomb can say. PENDING NIKHIL'S APPROVAL.
// All lists ship EMPTY. A trigger whose list is empty does nothing at all, so
// nothing shows until approved lines are added here. Plain, short, deadpan.
module.exports = {
  // A rejected submission that is a keyboard smash (8+ of one key, or a run of
  // 6+ neighbouring keys along one keyboard row).
  keyboard_smash: [], // PENDING NIKHIL'S APPROVAL
  // A submission that is exactly the prompt.
  prompt_echo: [], // PENDING NIKHIL'S APPROVAL
  // Someone says "hi bomb" in room chat (once per room per UTC day).
  hi_bomb: [], // PENDING NIKHIL'S APPROVAL
  // Bomb Mutters: after specific accepted words or situations.
  mutters: {
    legendary: [],   // a LEGENDARY word lands. PENDING NIKHIL'S APPROVAL
    long_word: [],   // a word of 14+ letters lands. PENDING NIKHIL'S APPROVAL
    last_second: [], // a word lands with under a second left. PENDING NIKHIL'S APPROVAL
  },
  // Rejections With Personality: rotating lines for words not in the dictionary.
  rejections: [], // PENDING NIKHIL'S APPROVAL
};
