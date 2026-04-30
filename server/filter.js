// server/filter.js
// Profanity filter for user-submitted queue names.
// Always enforced server-side — client-side checks are UX hints only.

// Leet-speak normalization catches common evasion attempts (e.g., "@ss", "sh1t", "f.u.c.k").
// Non-alpha characters become spaces so word-boundary matching still works.
function normalize(text) {
  return text.toLowerCase()
    .replace(/@/g, 'a')
    .replace(/3/g, 'e')
    .replace(/[1!|]/g, 'i')
    .replace(/0/g, 'o')
    .replace(/[$5]/g, 's')
    .replace(/[7+]/g, 't')
    .replace(/[^a-z\s]/g, ' ');
}

// Whole-word matching prevents false positives on legitimate words that contain
// these substrings (e.g., "ass" won't block "assignment" or "class").
const BLOCKED_TERMS = [
  // Profanity
  'fuck', 'shit', 'ass', 'bitch', 'bastard', 'crap', 'piss',
  'cock', 'dick', 'cunt', 'pussy', 'twat', 'whore', 'slut', 'arse',
  // Slurs
  'nigger', 'nigga', 'faggot', 'retard', 'kike', 'spic',
  'chink', 'wetback', 'dyke', 'wop', 'gook', 'raghead', 'cracker',
  // Other
  'nazi', 'hitler',
];

// Pre-compile patterns once at startup for efficiency
const BLOCKED_PATTERNS = BLOCKED_TERMS.map(term => ({
  pattern: new RegExp(`\\b${normalize(term).trim()}\\b`),
}));

/**
 * Returns true if the text contains any blocked term (after normalization).
 * @param {string} text
 * @returns {boolean}
 */
function containsProfanity(text) {
  if (typeof text !== 'string') return false;
  const normalized = normalize(text);
  return BLOCKED_PATTERNS.some(({ pattern }) => pattern.test(normalized));
}

module.exports = { containsProfanity };
