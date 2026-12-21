// #player.active is position:fixed over the whole window (core's style.css).
// An inline `player.style.position = 'relative'` overrides that: the player
// drops into the page flow and the sidebar stays visible while a song plays.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

test('the renderer never sets an inline relative position on #player', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'renderer', 'screen.js'), 'utf8');
    assert.doesNotMatch(src, /player\.style\.position\s*=\s*['"]relative['"]/);
});
