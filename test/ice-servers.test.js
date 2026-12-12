const assert = require('assert');
const crypto = require('crypto');
const { buildIceServers } = require('../ice-servers');
const { selectIceServers } = require('../connection-core');

// 未設定 TURN 時只提供 STUN
const stunOnly = buildIceServers({});
assert.ok(stunOnly.every(server => !server.username));

const now = Date.UTC(2026, 0, 1);
const servers = buildIceServers({ TURN_DOMAIN: 'live.example.com', TURN_SECRET: 'shared-secret' }, now);
const turn = servers.find(server => server.username);
assert.deepStrictEqual(turn.urls, [
    'turn:live.example.com:3478?transport=udp',
    'turns:live.example.com:443?transport=tcp'
]);
// coturn 的驗證規則：password = base64(hmac-sha1(secret, username))，username 以到期時間開頭
assert.strictEqual(
    turn.credential,
    crypto.createHmac('sha1', 'shared-secret').update(turn.username).digest('base64')
);
assert.strictEqual(Number(turn.username.split(':')[0]), now / 1000 + 24 * 60 * 60);
assert.ok(!JSON.stringify(servers).includes('shared-secret'), 'secret must not be sent to browsers');

// ?relay=443 只保留走 443 的 TURN，用來單獨驗證嚴格防火牆的備案
assert.deepStrictEqual(selectIceServers(servers, null), servers);
assert.deepStrictEqual(selectIceServers(servers, '443'), [
    { ...turn, urls: ['turns:live.example.com:443?transport=tcp'] }
]);

console.log('ice servers test passed');
