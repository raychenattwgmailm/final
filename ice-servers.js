// 產生提供給瀏覽器的 ICE 伺服器清單。
// TURN 密碼採用 coturn 的 use-auth-secret 機制：以共用密鑰簽出短期有效的帳號密碼，
// 密鑰本身只存在伺服器的 .env 與 coturn 設定中，不會送到瀏覽器。
const crypto = require('crypto');

const CREDENTIAL_TTL_SECONDS = 24 * 60 * 60;

function buildIceServers({ TURN_DOMAIN, TURN_SECRET } = process.env, now = Date.now()) {
    const iceServers = [
        { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }
    ];
    if (!TURN_DOMAIN || !TURN_SECRET) {
        return iceServers;
    }

    const expiresAt = Math.floor(now / 1000) + CREDENTIAL_TTL_SECONDS;
    const username = `${expiresAt}:${crypto.randomBytes(6).toString('hex')}`;
    const credential = crypto.createHmac('sha1', TURN_SECRET).update(username).digest('base64');
    iceServers.push({
        urls: [
            `turn:${TURN_DOMAIN}:3478?transport=udp`, // 較快，優先使用
            `turns:${TURN_DOMAIN}:443?transport=tcp`  // 與一般 HTTPS 同一個埠，供嚴格的防火牆使用
        ],
        username,
        credential
    });
    return iceServers;
}

module.exports = { buildIceServers };
