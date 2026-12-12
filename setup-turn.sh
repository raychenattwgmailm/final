#!/usr/bin/env bash
# 在 Ubuntu 24.04 的 VM 上安裝並設定 coturn(中繼伺服器)與 nginx(443 分流)。
#
#   sudo bash setup-turn.sh <網址>
#   例：sudo bash setup-turn.sh ocean-live.japaneast.cloudapp.azure.com
#
# 事前準備(Azure 入口網站)：為公用 IP 設定 DNS 名稱，並開放輸入 TCP 80、TCP 443、UDP 3478。
# 可以重複執行；已有的密鑰與憑證會沿用。
#
# 443 埠的分流方式：
#   瀏覽器開網頁 / wss  -> nginx -> 直播程式 (127.0.0.1:3000)
#   瀏覽器的 TURN 連線  -> nginx -> coturn   (127.0.0.1:3478)
set -euo pipefail

fail() { echo "❌ $*" >&2; exit 1; }
step() { echo; echo "==> $*"; }

DOMAIN="${1:-}"
[[ "$DOMAIN" =~ ^[A-Za-z0-9.-]+\.[A-Za-z]+$ ]] || fail "請提供網址，例：sudo bash setup-turn.sh ocean-live.japaneast.cloudapp.azure.com"
[[ $EUID -eq 0 ]] || fail "請使用 sudo 執行"

APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ENV_FILE="$APP_DIR/.env"
PRIVATE_IP="$(ip -4 route get 1.1.1.1 | grep -oP 'src \K\S+')"
WEBROOT=/var/www/certbot
CERT_DIR="/etc/letsencrypt/live/$DOMAIN"

step "安裝套件"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -y -q nginx libnginx-mod-stream certbot coturn openssl curl

step "申請 HTTPS 憑證 ($DOMAIN)"
mkdir -p "$WEBROOT"
cat > /etc/nginx/sites-available/live-http <<NGINX
# Azure 的網址較長，超過 nginx 預設的 64 位元組
server_names_hash_bucket_size 128;
server {
    listen 80;
    server_name $DOMAIN;
    location /.well-known/acme-challenge/ { root $WEBROOT; }
    location / { return 301 https://\$host\$request_uri; }
}
NGINX
ln -sf /etc/nginx/sites-available/live-http /etc/nginx/sites-enabled/live-http
nginx -t
systemctl enable nginx
systemctl restart nginx
# 執行此指令代表同意 Let's Encrypt 的服務條款
certbot certonly --webroot -w "$WEBROOT" -d "$DOMAIN" \
    --non-interactive --agree-tos --register-unsafely-without-email --keep-until-expiring \
    --deploy-hook "systemctl reload nginx" \
    || fail "憑證申請失敗。請確認 Azure 已開放 TCP 80，且 $DOMAIN 指向這台 VM，再重新執行。"

step "設定 TURN 密鑰 ($ENV_FILE)"
touch "$ENV_FILE"
SECRET="$(grep -oP '^TURN_SECRET=\K\S+' "$ENV_FILE" | tail -1 || true)"
[[ -n "$SECRET" ]] || SECRET="$(openssl rand -hex 32)"
sed -i '/^TURN_DOMAIN=/d; /^TURN_SECRET=/d' "$ENV_FILE"
[[ -z "$(tail -c1 "$ENV_FILE")" ]] || echo >> "$ENV_FILE"
printf 'TURN_DOMAIN=%s\nTURN_SECRET=%s\n' "$DOMAIN" "$SECRET" >> "$ENV_FILE"
chown --reference="$APP_DIR" "$ENV_FILE"
chmod 600 "$ENV_FILE"

step "設定 coturn"
# 中繼位址刻意使用 VM 的內部 IP，不設定 external-ip：
# 雙方都被防火牆擋住時，兩端都會走中繼，封包直接在 coturn 內部互轉，
# 不依賴雲端主機能否連回自己的公開 IP，也不必對外開放中繼用的大量 UDP 埠。
cat > /etc/turnserver.conf <<TURN
listening-port=3478
listening-ip=127.0.0.1
listening-ip=$PRIVATE_IP
relay-ip=$PRIVATE_IP
realm=$DOMAIN
use-auth-secret
static-auth-secret=$SECRET
fingerprint
no-tls
no-dtls
no-cli
no-tcp-relay
no-multicast-peers
total-quota=1000
syslog
# 只允許中繼到本機的其他中繼位址與外部網路，避免被用來探測內部網路
allowed-peer-ip=$PRIVATE_IP
denied-peer-ip=0.0.0.0-0.255.255.255
denied-peer-ip=10.0.0.0-10.255.255.255
denied-peer-ip=100.64.0.0-100.127.255.255
denied-peer-ip=127.0.0.0-127.255.255.255
denied-peer-ip=168.63.129.16
denied-peer-ip=169.254.0.0-169.254.255.255
denied-peer-ip=172.16.0.0-172.31.255.255
denied-peer-ip=192.168.0.0-192.168.255.255
TURN
chown root:turnserver /etc/turnserver.conf
chmod 640 /etc/turnserver.conf
echo 'TURNSERVER_ENABLED=1' > /etc/default/coturn
systemctl enable coturn
systemctl restart coturn

step "設定 nginx 的 443 分流"
cat > /etc/nginx/sites-available/live-https <<NGINX
map \$http_upgrade \$live_connection_upgrade {
    default upgrade;
    ''      close;
}
server {
    listen 127.0.0.1:8444 ssl;
    server_name $DOMAIN;
    ssl_certificate $CERT_DIR/fullchain.pem;
    ssl_certificate_key $CERT_DIR/privkey.pem;
    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection \$live_connection_upgrade;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/live-https /etc/nginx/sites-enabled/live-https
# stream 區塊必須放在設定檔最外層，modules-enabled 正是在最外層被引入
cat > /etc/nginx/modules-enabled/99-live-stream.conf <<NGINX
stream {
    # 依 TLS 交握時宣告的協定分流，由上往下比對：
    # 有些 TURN 用戶端會同時宣告 stun.turn 與 http/1.1，所以要先判斷 stun；
    # 網頁與 wss 宣告 h2 或 http/1.1；沒有宣告的視為 TURN
    map \$ssl_preread_alpn_protocols \$live_backend {
        ~stun\\.    127.0.0.1:8445;
        ~h2        127.0.0.1:8444;
        ~http/1    127.0.0.1:8444;
        default    127.0.0.1:8445;
    }
    server {
        listen 443;
        ssl_preread on;
        proxy_pass \$live_backend;
        proxy_timeout 1h;
    }
    server {
        listen 127.0.0.1:8445 ssl;
        ssl_certificate $CERT_DIR/fullchain.pem;
        ssl_certificate_key $CERT_DIR/privkey.pem;
        proxy_pass 127.0.0.1:3478;
        proxy_timeout 1h;
    }
}
NGINX
nginx -t
systemctl restart nginx

if command -v ufw >/dev/null && ufw status | grep -q '^Status: active'; then
    step "開放 VM 本機防火牆"
    ufw allow 80/tcp
    ufw allow 443/tcp
    ufw allow 3478/udp
fi

step "自我檢查"
PROBLEMS=0
report() { # 名稱 結果(0=成功)
    if [[ $2 -eq 0 ]]; then echo "✅ $1"; else echo "❌ $1"; PROBLEMS=1; fi
}
sleep 2
systemctl is-active --quiet coturn && R=0 || R=1; report "coturn 執行中" $R
systemctl is-active --quiet nginx && R=0 || R=1; report "nginx 執行中" $R

# 兩個用戶端都透過 coturn 互傳資料，模擬主持人與觀眾同時被防火牆擋住
relay_test() {
    local output
    output="$(timeout 60 turnutils_uclient -y -c -m 2 -n 20 -W "$SECRET" -u selftest "$@" 2>&1 || true)"
    # 目的是確認路徑暢通；中繼之間使用 UDP，容許少量掉包
    local sent received
    sent="$(grep -oP 'tot_send_msgs=\K\d+' <<< "$output" | tail -1 || true)"
    received="$(grep -oP 'tot_recv_msgs=\K\d+' <<< "$output" | tail -1 || true)"
    if [[ "${sent:-0}" -gt 0 && $(( ${received:-0} * 100 )) -ge $(( sent * 90 )) ]]; then
        echo "   收到 $received / $sent 個封包"
        return 0
    fi
    tail -8 <<< "$output"
    return 1
}
relay_test "$PRIVATE_IP" && R=0 || R=1; report "中繼轉送 (UDP 3478)" $R
relay_test -t -S -p 443 127.0.0.1 && R=0 || R=1; report "中繼轉送 (TLS 443，經過 nginx)" $R

HTTP_CODE="$(curl -s -o /dev/null -w '%{http_code}' --max-time 10 --resolve "$DOMAIN:443:127.0.0.1" "https://$DOMAIN/" || true)"
case "$HTTP_CODE" in
    200) echo "✅ 網站 https://$DOMAIN" ;;
    502) echo "ℹ️  HTTPS 正常，但直播程式尚未啟動" ;;
    *)   echo "❌ 網站 https://$DOMAIN (HTTP $HTTP_CODE)"; PROBLEMS=1 ;;
esac

echo
if [[ $PROBLEMS -eq 0 ]]; then
    echo "🎉 設定完成。請重新啟動直播程式 (node server.js)，再開啟 https://$DOMAIN"
else
    echo "⚠️  有項目未通過，請把上面的畫面貼給 Claude。"
    exit 1
fi
