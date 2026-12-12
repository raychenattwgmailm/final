const assert = require('assert');
const fs = require('fs');

const script = fs.readFileSync('script.js', 'utf8');
const html = fs.readFileSync('livestream_platform.html', 'utf8');
const broadcaster = fs.readFileSync('livestream-platform.js', 'utf8');

assert.ok(
    script.includes('await initializeStream();') &&
        script.includes('await startStream();'),
    'host page should initialize and start live automatically'
);
assert.ok(
    !html.includes('id="streamBtn"'),
    'manual stream button should be removed'
);
assert.ok(
    !script.includes('async function toggleStream') &&
        !script.includes('function stopStream()'),
    'manual stream toggles should be removed'
);
assert.ok(
    !broadcaster.includes('secureToggleStream') &&
        !broadcaster.includes('toggleStream'),
    'broadcaster helpers should not reference manual stream toggles'
);

console.log('automatic live test passed');
