# Live platform

基於 Node.js、Express、WebSocket 與 WebRTC 的即時直播平台。

## 功能

- 主播端攝影機、麥克風與螢幕分享
- 多主播及觀眾列表
- WebRTC 即時視訊與音訊
- 即時聊天室、禮物與視訊特效
- 使用 SQLite 儲存聊天紀錄

## 系統需求

- Node.js 18 或以上
- 支援 WebRTC 的現代瀏覽器
- HTTPS 或 localhost；攝影機、麥克風及部分 WebRTC 功能需要安全上下文

## 安裝

```bash
npm install
```

## 本機啟動

```bash
npm start
```

預設網址：

- 首頁：`http://localhost:3000`
- 主播端：`http://localhost:3000/livestream_platform.html`
- 觀眾端：`http://localhost:3000/viewer.html`
- 瀏覽直播：`http://localhost:3000/browse.html`

Windows 可直接執行 `start.bat`。

## 環境設定

複製 `.env.example` 為 `.env`：

```env
NODE_ENV=development
HTTP_PORT=3000
HTTPS_PORT=3000
```

不需要帳號或 session 密鑰。不要提交 `.env`、資料庫、憑證或 Cloudflare 設定。

## 測試

```bash
npm test
```

測試涵蓋：

- WebRTC 訊號 session 的候選佇列
- 主播加入與觀眾加入
- 開播通知與主播列表
- Offer、Answer 與雙向 ICE 訊號轉送

## 正式部署

1. 設定 `NODE_ENV=production`。
2. 使用 `HTTP_PORT` 指定內部 HTTP 端口。
3. 透過 Nginx、IIS 或 Cloudflare Tunnel 結束外部 HTTPS/WSS。
4. 開放對應的 HTTP/HTTPS 端口及 WebRTC 所需網路。
5. 執行 `npm test` 後使用 `npm start` 啟動。

若使用 HTTPS 憑證，將私鑰與憑證放在專案的 `certs/` 或 `ssl/` 目錄；這些目錄已被 `.gitignore` 排除。

## 專案結構

- `server.js`：HTTP、WebSocket、直播房間與 API
- `participant.js`：名稱與主持人／觀眾身份
- `database.js`：SQLite 資料存取
- `livestream_platform.html`、`script.js`：主播端
- `viewer.html`、`viewer.js`：觀眾端
- `browse.html`、`browse.js`：直播列表
- `chat-system.js`：聊天室
- `connection-core.js`：WebRTC 訊號 session
- `test/`：自動化測試

## 疑難排解

- 端口被占用：修改 `HTTP_PORT`，或停止占用該端口的程序。
- 無法取得攝影機／麥克風：確認瀏覽器權限及使用 localhost 或 HTTPS。
- 觀眾無法看到畫面：執行 `npm test`，並檢查瀏覽器 Console 是否有 WebSocket、ICE 或 TURN 錯誤。
