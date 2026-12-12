#!/usr/bin/env bash
# 把直播程式設成背景服務：關閉 SSH 不會中斷、當掉自動重啟、VM 開機自動啟動。
#
#   sudo bash setup-service.sh
#
# 可以重複執行。
set -euo pipefail

fail() { echo "❌ $*" >&2; exit 1; }
[[ $EUID -eq 0 ]] || fail "請使用 sudo 執行"

SERVICE=ocean-live
APP_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_USER="$(stat -c %U "$APP_DIR")"

# node 可能由 nvm 安裝在使用者目錄，sudo 的 PATH 找不到，改以該使用者的環境尋找
NODE="$(command -v node || sudo -u "$APP_USER" -H bash -ic 'command -v node' 2>/dev/null | tail -1 || true)"
[[ -x "$NODE" ]] || fail "找不到 node"
NODE="$(readlink -f "$NODE")"
[[ -d "$APP_DIR/node_modules" ]] || fail "尚未安裝套件，請先執行 npm install"

systemctl stop "$SERVICE" 2>/dev/null || true
if ss -tlnH 'sport = :3000' | grep -q .; then
    fail "3000 埠已被使用。請到執行 node server.js 的視窗按 Ctrl+C 停止它，再重新執行本腳本。"
fi

cat > "/etc/systemd/system/$SERVICE.service" <<UNIT
[Unit]
Description=Ocean Live streaming server
Wants=network-online.target
After=network-online.target
# 不限制重啟次數，確保一定會持續嘗試恢復
StartLimitIntervalSec=0

[Service]
User=$APP_USER
WorkingDirectory=$APP_DIR
ExecStart=$NODE server.js
# 程式遇到未預期錯誤時會以代碼 0 結束，因此必須用 always 而不是 on-failure
Restart=always
RestartSec=2
TimeoutStopSec=15

[Install]
WantedBy=multi-user.target
UNIT

# coturn 綁定 VM 的內部 IP，開機時要等網路就緒才能啟動
if systemctl cat coturn >/dev/null 2>&1; then
    mkdir -p /etc/systemd/system/coturn.service.d
    cat > /etc/systemd/system/coturn.service.d/wait-network.conf <<UNIT
[Unit]
Wants=network-online.target
After=network-online.target
StartLimitIntervalSec=0

[Service]
Restart=always
RestartSec=2
UNIT
fi

systemctl daemon-reload
systemctl enable "$SERVICE"
systemctl start "$SERVICE"

for _ in $(seq 1 15); do
    if curl -sf -o /dev/null --max-time 2 http://127.0.0.1:3000/; then
        echo
        echo "🎉 直播程式已在背景執行，現在可以關閉 SSH 視窗。"
        echo "   查看狀態：systemctl status $SERVICE"
        echo "   查看訊息：journalctl -u $SERVICE -f   (按 Ctrl+C 離開，不會停止直播)"
        echo "   更新程式：cd $APP_DIR && git pull --ff-only && sudo systemctl restart $SERVICE"
        exit 0
    fi
    sleep 1
done

journalctl -u "$SERVICE" -n 20 --no-pager
fail "直播程式沒有成功啟動，請把上面的畫面貼給 Claude。"
