const WebSocket = require('ws');
const http = require('http');
const https = require('https');
const fs = require('fs');
const express = require('express');
const path = require('path');
const { v4: uuidv4 } = require('uuid');
const Database = require('./database');
const { buildIceServers } = require('./ice-servers');
require('dotenv').config({ path: path.join(__dirname, '.env') });
const isProduction = process.env.NODE_ENV === 'production';

// 全局工具函數：安全的JSON發送
function sendJSON(wss, obj) {
    try {
        if (wss && wss.readyState === WebSocket.OPEN) {
            wss.send(JSON.stringify(obj));
            return true;
        }
        return false;
    } catch (err) {
        console.error('sendJSON error', err);
        return false;
    }
}

// 創建 Express 應用
const app = express();
if (isProduction) {
    app.set('trust proxy', 1);
}

// 創建HTTP服務器（用於IIS轉發）
const httpServer = http.createServer(app);
httpServer.setMaxListeners(20);

// 創建HTTPS服務器（用於直接訪問）
let httpsServer = null;
let isHttps = false;

try {
    // 嘗試讀取SSL證書 - 支援多種可能的證書文件位置
    let keyPath, certPath;
    
    // 檢查可能的證書文件位置
    const possiblePaths = [
        { key: 'private-key.pem', cert: 'certificate.pem' },
        { key: 'key.pem', cert: 'cert.pem' },
        { key: 'ssl/private-key.pem', cert: 'ssl/certificate.pem' },
        { key: 'certs/private-key.pem', cert: 'certs/certificate.pem' },
        { key: 'server.key', cert: 'server.crt' }
    ];
    
    let found = false;
    for (const pathPair of possiblePaths) {
        try {
            const keyFullPath = path.join(__dirname, pathPair.key);
            const certFullPath = path.join(__dirname, pathPair.cert);
            
            if (fs.existsSync(keyFullPath) && fs.existsSync(certFullPath)) {
                keyPath = keyFullPath;
                certPath = certFullPath;
                found = true;
                console.log(`🔍 找到SSL證書: ${pathPair.key}, ${pathPair.cert}`);
                break;
            }
        } catch (e) {
            // 繼續嘗試下一個路徑
        }
    }
    
    if (found) {
        const options = {
            key: fs.readFileSync(keyPath),
            cert: fs.readFileSync(certPath)
        };
        httpsServer = https.createServer(options, app);
        httpsServer.setMaxListeners(20);
        isHttps = true;
        console.log('🔒 HTTPS服務器已啟用 - 支援移動端WebRTC');
        console.log(`📁 使用證書: ${keyPath}, ${certPath}`);
    } else {
        console.log('⚠️  未找到SSL證書，僅啟用HTTP服務器');
    }
} catch (error) {
    console.log('⚠️  SSL證書載入失敗，僅啟用HTTP服務器');
    console.log('   錯誤詳情:', error.message);
}

// 使用HTTP服務器作為主服務器（用於IIS轉發）
const server = httpServer;

// 設置服務器的最大監聽器數量，防止內存洩漏警告
server.setMaxListeners(20);

// 初始化資料庫
const db = new Database();

// Ghost用戶管理系統
class GhostUserManager {
    constructor() {
        this.ghostUsers = new Set(); // 當前使用的Ghost序號
        this.usedNumbers = new Set(); // 已使用的序號
    }

    // 分配新的Ghost用戶名
    assignGhostName() {
        // 找到最小可用序號
        let number = 1;
        while (this.usedNumbers.has(number)) {
            number++;
        }
        
        this.usedNumbers.add(number);
        this.ghostUsers.add(number);
        return `Ghost_s${number}`;
    }

    // 釋放Ghost用戶名
    releaseGhostName(ghostName) {
        if (ghostName && ghostName.startsWith('Ghost_s')) {
            const number = parseInt(ghostName.replace('Ghost_s', ''));
            if (!isNaN(number)) {
                this.ghostUsers.delete(number);
                this.usedNumbers.delete(number);
                console.log(`📤 釋放Ghost用戶: ${ghostName}`);
            }
        }
    }

    // 獲取當前Ghost用戶數量
    getGhostCount() {
        return this.ghostUsers.size;
    }
}

const ghostManager = new GhostUserManager();

// 中間件設置
// 靜態檔案由專案根目錄提供，因此必須擋下憑證私鑰與資料庫等不可公開的檔案
const PRIVATE_FILES = /^\/(certs|ssl|node_modules)(\/|$)|\.(pem|key|pfx|crt|db|db-shm|db-wal|sqlite3?|log|bak)$/i;
app.use((req, res, next) => {
    let pathname;
    try {
        pathname = path.posix.normalize(decodeURIComponent(req.path).replace(/\\/g, '/'));
    } catch {
        return res.sendStatus(400);
    }
    return PRIVATE_FILES.test(pathname) ? res.sendStatus(404) : next();
});
app.use(express.static(path.join(__dirname)));
app.use(express.json());
app.use(express.urlencoded({ extended: true }));

// 聊天管控資料結構
const mutedViewers = new Set(); // viewerId
const kickedViewers = new Set(); // viewerId
// 基礎敏感詞 (可擴充 / 改為讀取外部檔案)
const SENSITIVE_WORDS = ['badword','垃圾','fuck'];
function filterSensitive(text){
    if(!text) return text;
    let result = text;
    SENSITIVE_WORDS.forEach(w=>{
        const re = new RegExp(w.replace(/[-/\\^$*+?.()|[\]{}]/g,'\\$&'),'ig');
        result = result.replace(re, (m)=> m[0] + '*'.repeat(Math.max(0, m.length-2)) + (m.length>1? m[m.length-1]:'') );
    });
    return result;
}
// 發送頻率限制: viewerId -> { lastText, lastTime }
const rateMap = new Map();
const MIN_INTERVAL_MS = 1200; // 最短間隔
const DUPLICATE_WINDOW_MS = 6000; // 相同內容視為重複時間窗

// WebSocket服務器將在HTTP/HTTPS服務器啟動後創建
let wss;

// 多主播直播狀態管理
let activeBroadcasters = new Map(); // broadcasterId -> { ws, userInfo, startTime, isStreaming, streamTitle, viewers }
let allViewers = new Map(); // viewerId -> { ws, streamerId, userInfo }
let chatUsers = new Map(); // WebSocket -> { role, username, timestamp }
let activeConnections = new Map(); // connectionId -> { type, userId, streamerId, ws }
const broadcasterReconnectTimers = new Map();
const BROADCASTER_RECONNECT_GRACE_MS = 30000;

// 每個主播的音樂流狀態管理
let musicStreamStates = new Map(); // broadcasterId -> musicStreamState

// 每個主播的分頁音訊狀態管理
let tabAudioStates = new Map(); // broadcasterId -> tabAudioState

// 全局統計
let totalViewerCount = 0;

// WebSocket 處理程序設置函數
function setupWebSocketHandlers() {
    if (!wss) {
        console.error('❌ WebSocket服務器未初始化');
        return;
    }
    
    // WebSocket 連接處理
    wss.on('connection', function connection(wss, req) {
        console.log('新的 WebSocket 連接');
        
        let clientType = null; // 'broadcaster' 或 'viewer'
        let clientId = null;
        
        wss.on('message', async function message(data) {
            let message;
            try {
                message = JSON.parse(data);
                console.log('收到訊息:', message.type, '內容:', message);
            } catch (err) {
                console.error('JSON parse error:', err);
                sendJSON(wss, { type: 'error', error: 'invalid_json' });
                return;
            }
            
            try {
                switch (message.type) {
                    case 'broadcaster_join':
                        if (handleBroadcasterJoin(wss, message)) {
                            clientType = wss._connectionRole === 'broadcaster' ? 'broadcaster' : null;
                            clientId = wss.broadcasterId;
                            sendJSON(wss, { type: 'ack', event: 'broadcaster_join', ok: true });
                        }
                        break;
                        
                    case 'viewer_join':
                        if (handleViewerJoin(wss, message)) {
                            clientType = 'viewer';
                            clientId = wss.viewerId;
                            sendJSON(wss, { type: 'ack', event: 'viewer_join', ok: true, viewerId: wss.viewerId });
                        }
                        break;
                        
                    case 'stream_start':
                        if (!handleStreamStart(wss, message)) {
                            sendJSON(wss, { type: 'ack', event: 'stream_start', ok: false });
                            break;
                        }
                        sendJSON(wss, { type: 'ack', event: 'stream_start', ok: true });
                    
                    // 🚨 [CRITICAL FIX] 確保 online_viewers 消息發送到正確的連接
                    if (message.requestViewers) {
                        // 獲取當前主播的觀眾列表
                        const broadcasterId = wss.broadcasterId;
                        const broadcaster = activeBroadcasters.get(broadcasterId);
                        const viewerList = broadcaster ? Array.from(broadcaster.viewers.keys()) : [];
                        
                        console.log(`🔄 [DIRECT] 直接發送 online_viewers 給當前連接，觀眾: ${viewerList.length} 個`);
                        
                        const onlineViewersMessage = {
                            type: 'online_viewers',
                            viewers: viewerList,
                            count: viewerList.length,
                            message: viewerList.length > 0 ? 
                                `已為 ${viewerList.length} 個在線觀眾建立連接` : 
                                '目前沒有觀眾在線'
                        };
                        
                        sendJSON(wss, onlineViewersMessage);
                        console.log(`✅ [DIRECT] online_viewers 消息已直接發送:`, onlineViewersMessage);
                    }
                        break;

                    case 'stream_end':
                        if (!handleStreamEnd(wss, message)) {
                            sendJSON(wss, { type: 'ack', event: 'stream_end', ok: false });
                            break;
                        }
                        sendJSON(wss, { type: 'ack', event: 'stream_end', ok: true });
                        break;
                        
                    case 'offer':
                        handleOffer(wss, message);
                        break;
                        
                    case 'answer':
                        handleAnswer(wss, message);
                        break;
                        
                    case 'ice_candidate':
                        handleIceCandidate(wss, message);
                        break;

                    case 'video_track_roles':
                        handleVideoTrackRoles(wss, message);
                        break;

                    case 'cohost_invite':
                    case 'cohost_accept':
                    case 'cohost_offer':
                    case 'cohost_answer':
                    case 'cohost_ice':
                    case 'cohost_track_roles':
                    case 'cohost_restart_request':
                    case 'cohost_end':
                        handleCohostRelay(wss, message);
                        break;
                        
                    case 'request_broadcaster_info':
                        handleRequestBroadcasterInfo(wss, message);
                        break;
                        
                    case 'request_webrtc_connection':
                        handleRequestWebRTCConnection(wss, message);
                        break;
                        
                    case 'chat_message':
                        // 舊版本兼容性 - 轉換為新的 chat 類型
                        await handleChatMessage(wss, {
                            ...message,
                            type: 'chat',
                            role: message.isStreamer ? 'broadcaster' : 'viewer'
                        });
                        break;
                        
                    case 'chat_join':
                        handleChatJoin(wss, message);
                        break;
                        
                    case 'chat':
                        handleChatMessage(wss, message);
                        break;

                    case 'gift':
                        handleGiftMessage(wss, message);
                        break;

                    case 'wallet_topup':
                        await handleWalletTopUp(wss, message);
                        break;

                    case 'wallet_get':
                        await handleWalletGet(wss, message);
                        break;
                        
                    case 'heartbeat':
                        sendJSON(wss, { type: 'heartbeat_ack', timestamp: new Date().toISOString() });
                        break;
                    
                    case 'request_music_stream_state':
                        handleRequestMusicStreamState(wss, message);
                        break;
                        
                    case 'music_stream_change':
                        handleMusicStreamChange(wss, message);
                        break;
                        
                    case 'tab_audio_change':
                        handleTabAudioChange(wss, message);
                        break;
                        
                    case 'request_tab_audio_state':
                        handleRequestTabAudioState(wss, message);
                        break;
                        
                    case 'request_audio_stream_status':
                        handleRequestAudioStreamStatus(wss, message);
                        break;
                    
                    case 'title_update':
                        sendJSON(wss, {
                            type: 'ack',
                            event: 'title_update',
                            ok: handleTitleUpdate(wss, message)
                        });
                        break;
                    
                    case 'broadcaster_info':
                        sendJSON(wss, {
                            type: 'ack',
                            event: 'broadcaster_info',
                            ok: handleBroadcasterInfo(wss, message)
                        });
                        break;
                        
                    case 'effect_update':
                        sendJSON(wss, {
                            type: 'ack',
                            event: 'effect_update',
                            ok: handleEffectUpdate(wss, message)
                        });
                        break;
                        
                    default:
                        console.log('未知訊息類型:', message.type);
                }
                
            } catch (error) {
                console.error('處理訊息時發生錯誤:', error);
                const recoverableAudioRequest = [
                    'request_music_stream_state',
                    'request_tab_audio_state',
                    'request_audio_stream_status'
                ].includes(message.type);
                sendJSON(wss, {
                    type: 'error',
                    error: 'message_processing_failed',
                    event: message.type,
                    recoverable: recoverableAudioRequest,
                    message: recoverableAudioRequest ? '音訊狀態暫時無法取得' : '訊息處理失敗'
                });
            }
        });
        
        wss.on('close', function close() {
            console.log('WebSocket 連接關閉');
            
            if (clientType === 'broadcaster') {
                handleBroadcasterDisconnect(clientId, wss);
            } else if (clientType === 'viewer' && clientId) {
                handleViewerDisconnect(clientId, wss);
            }
        });
        
        wss.on('error', function error(err) {
            console.error('WebSocket 錯誤:', err);
        });
    });
}

// 處理主播加入
function handleBroadcasterJoin(wss, message) {
    console.log('主播已加入');
    console.log('🔍 [DEBUG] 收到的 userInfo:', message.userInfo);
    
    const userInfo = message.userInfo || {
        displayName: '主播',
        avatarUrl: null,
        isLoggedIn: false
    };
    
    console.log('🔍 [DEBUG] 最終使用的 userInfo:', userInfo);
    
    // 使用用戶ID作為主播ID，如果沒有則使用時間戳
    let broadcasterId = message.broadcasterId ? String(message.broadcasterId).trim() : '';
    
    // 處理broadcasterId
    if (!broadcasterId) {
        // 如果沒有broadcasterId，使用用戶ID或生成一個
        if (userInfo && userInfo.id !== undefined && userInfo.id !== null) {
            broadcasterId = String(userInfo.id);
        } else {
            broadcasterId = Date.now().toString();
        }
    }

    const existingBroadcaster = activeBroadcasters.get(broadcasterId);
    const reconnectTimer = broadcasterReconnectTimers.get(broadcasterId);
    if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        broadcasterReconnectTimers.delete(broadcasterId);
    }
    const isStreamConnection = message.connectionRole === 'stream' ||
        !existingBroadcaster ||
        !existingBroadcaster.ws ||
        existingBroadcaster.ws.readyState !== WebSocket.OPEN;
    wss.broadcasterId = broadcasterId;

    if (existingBroadcaster && existingBroadcaster.ws !== wss &&
        existingBroadcaster.ws && existingBroadcaster.ws.readyState === WebSocket.OPEN &&
        !isStreamConnection) {
        console.log('忽略主播輔助連線註冊，保留主要串流 WebSocket:', broadcasterId);
        wss._connectionRole = 'broadcaster_aux';
        sendJSON(wss, {
            type: 'broadcaster_joined',
            message: '主播已成功加入直播間',
            broadcasterId: broadcasterId,
            totalBroadcasters: activeBroadcasters.size
        });
        return true;
    }

    wss._connectionRole = 'broadcaster';

    const viewers = existingBroadcaster ? existingBroadcaster.viewers : new Map();
    
    // 添加到多主播管理系統
    activeBroadcasters.set(broadcasterId, {
        ws: wss,
        userInfo: isStreamConnection || !existingBroadcaster ? userInfo : existingBroadcaster.userInfo,
        startTime: existingBroadcaster ? existingBroadcaster.startTime : new Date(),
        isStreaming: existingBroadcaster ? existingBroadcaster.isStreaming : false,
        streamTitle: existingBroadcaster ? existingBroadcaster.streamTitle : '',
        viewers: viewers,
        viewerCount: viewers.size,
        cohostBroadcasterId: existingBroadcaster ? existingBroadcaster.cohostBroadcasterId : undefined,
        currentEffect: existingBroadcaster ? existingBroadcaster.currentEffect : 'clear'
    });
    const broadcaster = activeBroadcasters.get(broadcasterId);
    for (const [viewerId, viewerData] of allViewers.entries()) {
        if (viewerData.streamerId === broadcasterId &&
            viewerData.ws.readyState === WebSocket.OPEN) {
            broadcaster.viewers.set(viewerId, viewerData.ws);
        }
    }
    broadcaster.viewerCount = broadcaster.viewers.size;
    
    // 初始化該主播的音樂流狀態
    if (!musicStreamStates.has(broadcasterId)) {
        musicStreamStates.set(broadcasterId, {
            isPlaying: false,
            currentVideoId: null,
            volume: 100,
            isMuted: false,
            broadcasterId: broadcasterId
        });
    }
    
    // 初始化該主播的分頁音訊狀態
    if (!tabAudioStates.has(broadcasterId)) {
        tabAudioStates.set(broadcasterId, {
            enabled: false,
            audioType: 'tab',
            broadcasterId: broadcasterId
        });
    }

    for (const [connectionId, connection] of activeConnections.entries()) {
        if (connection.type === 'broadcaster' &&
            connection.userId === broadcasterId &&
            connection.ws !== wss) {
            activeConnections.delete(connectionId);
        }
    }
    
    // 添加到活躍連接列表
    const connectionId = `broadcaster_${broadcasterId}_${Date.now()}`;
    activeConnections.set(connectionId, {
        type: 'broadcaster',
        userId: broadcasterId,
        streamerId: broadcasterId,
        ws: wss
    });
    
    console.log('主播資訊:', userInfo);
    console.log('已添加到多主播系統:', broadcasterId);
    console.log('當前活躍主播數量:', activeBroadcasters.size);

    // 網路短暫中斷後重連：沿用雙主播狀態；重新整理頁面：原本的連線已不存在，通知對方結束
    if (message.cohostBroadcasterId !== undefined) {
        const currentCohostId = message.cohostBroadcasterId ? String(message.cohostBroadcasterId) : undefined;
        if (broadcaster.cohostBroadcasterId !== currentCohostId) {
            endCohostFor(broadcasterId);
            broadcaster.cohostBroadcasterId = currentCohostId;
        }
    }
    
    // 廣播新主播上線消息給所有觀眾
    broadcastToAllViewers({
        type: 'broadcaster_online',
        broadcasterId: broadcasterId,
        broadcasterInfo: userInfo,
        message: `主播 ${userInfo.displayName} 已上線`
    });
    
    // 廣播新主播上線消息給所有其他主播
    broadcastToAllBroadcasters({
        type: 'broadcaster_online',
        broadcasterId: broadcasterId,
        broadcasterInfo: userInfo,
        message: `主播 ${userInfo.displayName} 已上線`
    }, broadcasterId); // 排除自己
    
    // 發送確認訊息
    sendJSON(wss, {
        type: 'broadcaster_joined',
        message: '主播已成功加入直播間',
        broadcasterId: broadcasterId,
        totalBroadcasters: activeBroadcasters.size
    });
    return true;
}

// 處理觀眾加入
function handleViewerJoin(wss, message) {
    const viewerId = message.viewerId ? String(message.viewerId).trim() : '';
    let streamerId = message.streamerId ? String(message.streamerId).trim() : 'default';
    let userInfo = message.userInfo || {};

    if (!viewerId) {
        sendJSON(wss, { type: 'error', error: 'missing_viewer_id' });
        return false;
    }

    if (!streamerId || streamerId === 'default') {
        const defaultBroadcaster = Array.from(activeBroadcasters.entries()).find(([, broadcaster]) =>
            broadcaster.ws &&
            broadcaster.ws.readyState === WebSocket.OPEN &&
            broadcaster.isStreaming
        ) || Array.from(activeBroadcasters.entries()).find(([, broadcaster]) =>
            broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN
        );
        if (defaultBroadcaster) {
            streamerId = String(defaultBroadcaster[0]);
        }
    }

    const existingViewer = allViewers.get(viewerId);
    const isSameConnection = existingViewer && existingViewer.ws === wss;
    if (existingViewer && (!isSameConnection || existingViewer.streamerId !== streamerId)) {
        removeViewerConnection(viewerId, existingViewer);
        if (!isSameConnection && existingViewer.ws.readyState === WebSocket.OPEN) {
            existingViewer.ws.close(4000, 'viewer_reconnected');
        }
    } else if (existingViewer) {
        userInfo = existingViewer.userInfo;
    }
    
    // 檢查是否為登入用戶
    if (userInfo.isLoggedIn && userInfo.displayName) {
        console.log('登入用戶加入:', viewerId, '用戶名:', userInfo.displayName, '觀看主播:', streamerId);
    } else {
        // 分配Ghost用戶名
        if (!isSameConnection || !wss.ghostName) {
            const ghostName = ghostManager.assignGhostName();
            userInfo = {
                displayName: ghostName,
                avatarUrl: null,
                isGuest: true
            };
            console.log('訪客加入:', viewerId, '分配Ghost名稱:', ghostName, '觀看主播:', streamerId);

            // 將Ghost名稱關聯到viewerId
            wss.ghostName = ghostName;
        }
    }
    
    // 添加到全局觀眾列表
    wss._connectionRole = 'viewer';
    wss.viewerId = viewerId;
    wss.streamerId = streamerId;
    allViewers.set(viewerId, {
        ws: wss,
        streamerId: streamerId,
        userInfo: userInfo
    });
    
    // 添加到活躍連接列表
    for (const [connectionId, connection] of activeConnections.entries()) {
        if (connection.type === 'viewer' && connection.userId === viewerId && connection.ws === wss) {
            activeConnections.delete(connectionId);
        }
    }
    const connectionId = `viewer_${viewerId}_${Date.now()}`;
    activeConnections.set(connectionId, {
        type: 'viewer',
        userId: viewerId,
        streamerId: streamerId,
        ws: wss
    });
    
    // 檢查目標主播是否存在
    const targetBroadcaster = activeBroadcasters.get(streamerId);
    if (targetBroadcaster) {
        // 將觀眾添加到該主播的觀眾列表
        targetBroadcaster.viewers.set(viewerId, wss);
        targetBroadcaster.viewerCount = targetBroadcaster.viewers.size;
        activeBroadcasters.set(streamerId, targetBroadcaster);
        
        console.log(`觀眾 ${viewerId} 已加入主播 ${streamerId} 的直播間`);
    
    // 發送確認訊息，包含分配的用戶信息和主播信息
    wss.send(JSON.stringify({
        type: 'viewer_joined',
        message: '觀眾已成功加入直播間',
        viewerId: viewerId,
        userInfo: userInfo,
            broadcasterInfo: targetBroadcaster.userInfo,
            streamerId: streamerId,
            streamerName: targetBroadcaster.userInfo.displayName
        }));

        if (targetBroadcaster.cohostBroadcasterId) {
            const cohost = activeBroadcasters.get(targetBroadcaster.cohostBroadcasterId);
            wss.send(JSON.stringify({
                type: 'cohost_started',
                broadcasterId: streamerId,
                cohostBroadcasterId: targetBroadcaster.cohostBroadcasterId,
                cohostName: cohost?.userInfo?.displayName || '另一位主播',
                initialSync: true
            }));
        }
        
        // 如果該主播正在直播，發送直播開始訊息
        if (targetBroadcaster.isStreaming) {
        console.log('觀眾加入時主播正在直播，發送 stream_start');
        wss.send(JSON.stringify({
            type: 'stream_start',
                title: targetBroadcaster.streamTitle || '精彩直播中',
            message: '主播正在直播中',
                status: 'live',
                broadcasterId: streamerId
            }));
        
        // 通知主播有新觀眾需要連接
            if (targetBroadcaster.ws && targetBroadcaster.ws.readyState === WebSocket.OPEN) {
            console.log('通知主播有新觀眾需要連接:', viewerId);
                targetBroadcaster.ws.send(JSON.stringify({
                type: 'negotiation_required',
                viewerId: viewerId,
                streamerId
            }));
        }
    } else {
        console.log('觀眾加入時主播未在直播');
            wss.send(JSON.stringify({
                type: 'broadcaster_info',
                broadcasterInfo: targetBroadcaster.userInfo,
                broadcasterId: streamerId,
                message: '等待主播開始直播'
            }));
        }

        // 初次同步主播當前特效，確保觀眾刷新後狀態一致
        if (typeof targetBroadcaster.currentEffect !== 'undefined' && targetBroadcaster.currentEffect !== null) {
            wss.send(JSON.stringify({
                type: 'effect_update',
                effect: targetBroadcaster.currentEffect,
                broadcasterId: streamerId,
                timestamp: Date.now(),
                initialSync: true
            }));
            console.log(`🎨 已回傳主播 ${streamerId} 的初始特效:`, targetBroadcaster.currentEffect);
        }
    } else {
        console.log('目標主播不存在:', streamerId);
        // 發送主播列表給觀眾，讓他們選擇
        const broadcasterList = Array.from(activeBroadcasters.entries()).map(([id, data]) => ({
            broadcasterId: id,
            displayName: data.userInfo.displayName,
            isStreaming: data.isStreaming,
            viewerCount: data.viewerCount
        }));
        
        wss.send(JSON.stringify({
            type: 'viewer_joined',
            message: '目標主播不存在，請選擇其他主播',
            viewerId: viewerId,
            userInfo: userInfo,
            broadcasterList: broadcasterList,
            streamerId: null
        }));
    }
    
    // 更新全局觀眾數量
    totalViewerCount = allViewers.size;
    updateAllViewerCounts();
    return true;
}

// 處理直播開始
function handleStreamStart(ws, message) {
    const broadcasterId = ws.broadcasterId;
    if (ws._connectionRole !== 'broadcaster' ||
        !broadcasterId ||
        (message.broadcasterId && String(message.broadcasterId) !== String(broadcasterId))) {
        console.warn('[stream_start] 拒絕非主播主連線或身份不符的請求');
        return false;
    }
    console.log('直播開始，主播ID:', broadcasterId);
    
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (!broadcaster || broadcaster.ws !== ws) {
        console.error('找不到主播:', broadcasterId);
        return false;
    }

    const streamTitle = message.title || '直播中';
    if (broadcaster.isStreaming && broadcaster.streamTitle === streamTitle) {
        return true;
    }
    
    // 更新該主播的直播狀態
    broadcaster.isStreaming = true;
    broadcaster.streamTitle = streamTitle;
    broadcaster.startTime = new Date();
    activeBroadcasters.set(broadcasterId, broadcaster);
    
    console.log(`主播 ${broadcasterId} 開始直播，標題: ${broadcaster.streamTitle}`);
    
    // 通知該主播的所有觀眾直播已開始
    broadcaster.viewers.forEach((viewerWs, viewerId) => {
        if (viewerWs.readyState === WebSocket.OPEN) {
            viewerWs.send(JSON.stringify({
        type: 'stream_start',
                title: broadcaster.streamTitle,
        message: '直播即將開始',
                status: 'starting',
                broadcasterId: String(broadcasterId),
                broadcasterName: broadcaster.userInfo.displayName
            }));
        }
    });

    if (broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN) {
        broadcaster.viewers.forEach((viewerWs, viewerId) => {
            if (viewerWs.readyState === WebSocket.OPEN) {
                sendJSON(broadcaster.ws, {
                    type: 'negotiation_required',
                    viewerId,
                    streamerId: broadcasterId,
                    reconnect: true
                });
            }
        });
    }
    
    // 廣播新直播開始消息給所有觀眾（用於主播列表更新）
    broadcastToAllViewers({
        type: 'broadcaster_stream_started',
        broadcasterId: String(broadcasterId),
        broadcasterInfo: broadcaster.userInfo,
        title: broadcaster.streamTitle,
        message: `${broadcaster.userInfo.displayName} 開始直播`
    });

    broadcastToAllBroadcasters({
        type: 'broadcaster_stream_started',
        broadcasterId: String(broadcasterId),
        broadcasterInfo: broadcaster.userInfo,
        title: broadcaster.streamTitle,
        message: `${broadcaster.userInfo.displayName} 開始直播`
    }, broadcasterId);
    
    // 1秒後發送直播開始狀態
    setTimeout(() => {
        if (activeBroadcasters.get(broadcasterId) !== broadcaster || !broadcaster.isStreaming) {
            return;
        }
        broadcaster.viewers.forEach((viewerWs, viewerId) => {
            if (viewerWs.readyState === WebSocket.OPEN) {
                viewerWs.send(JSON.stringify({
            type: 'stream_status',
                    title: broadcaster.streamTitle,
            message: '直播開始',
                    status: 'live',
                    broadcasterId: broadcasterId
                }));
            }
        });
    }, 1000);
    
    console.log(`🔄 [INFO] 主播 ${broadcasterId} 直播開始處理完成`);
    return true;
}

// 處理直播結束
function handleStreamEnd(ws, message) {
    const broadcasterId = ws.broadcasterId;
    if (ws._connectionRole !== 'broadcaster' ||
        !broadcasterId ||
        (message.broadcasterId && String(message.broadcasterId) !== String(broadcasterId))) {
        console.warn('[stream_end] 拒絕非主播主連線或身份不符的請求');
        return false;
    }
    console.log('直播結束，主播ID:', broadcasterId);
    
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (!broadcaster || broadcaster.ws !== ws) {
        console.error('找不到主播:', broadcasterId);
        return false;
    }
    
    // 更新該主播的直播狀態
    broadcaster.isStreaming = false;
    broadcaster.streamTitle = '';
    activeBroadcasters.set(broadcasterId, broadcaster);
    
    console.log(`主播 ${broadcasterId} 結束直播`);
    
    // 通知該主播的所有觀眾直播已結束
    broadcaster.viewers.forEach((viewerWs, viewerId) => {
        if (viewerWs.readyState === WebSocket.OPEN) {
            viewerWs.send(JSON.stringify({
        type: 'stream_end',
                message: '直播已結束',
                broadcasterId: broadcasterId
            }));
        }
    });
    
    // 廣播直播結束消息給所有觀眾（用於主播列表更新）
    broadcastToAllViewers({
        type: 'broadcaster_stream_ended',
        broadcasterId: broadcasterId,
        broadcasterInfo: broadcaster.userInfo,
        message: `${broadcaster.userInfo.displayName} 結束直播`
    });

    broadcastToAllBroadcasters({
        type: 'broadcaster_stream_ended',
        broadcasterId: broadcasterId,
        broadcasterInfo: broadcaster.userInfo,
        message: `${broadcaster.userInfo.displayName} 結束直播`
    }, broadcasterId);
    return true;
}

// 處理直播標題更新
function handleTitleUpdate(ws, message) {
    const broadcasterId = ws.broadcasterId;
    if (ws._connectionRole !== 'broadcaster' ||
        !broadcasterId ||
        (message.broadcasterId && String(message.broadcasterId) !== String(broadcasterId))) {
        console.warn('[title_update] 拒絕非主播主連線或身份不符的請求');
        return false;
    }
    console.log('收到標題更新:', message.title, '來自主播:', broadcasterId);
    
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (!broadcaster || broadcaster.ws !== ws) {
        console.error('找不到主播:', broadcasterId);
        return false;
    }
    
    // 更新該主播的直播標題
    broadcaster.streamTitle = message.title || '';
    activeBroadcasters.set(broadcasterId, broadcaster);
    
    // 廣播標題更新給該主播的所有觀眾
    broadcastToBroadcasterViewers(broadcasterId, {
        type: 'title_update',
        title: message.title,
        timestamp: message.timestamp || Date.now(),
        broadcasterId: broadcasterId
    });
    
    console.log(`已廣播標題更新給主播 ${broadcasterId} 的 ${broadcaster.viewers.size} 個觀眾`);
    return true;
}

// 處理主播資訊更新（例如顯示名稱等）
function handleBroadcasterInfo(wss, message) {
    try {
        const broadcasterId = wss.broadcasterId;
        if (wss._connectionRole !== 'broadcaster' ||
            !broadcasterId ||
            (message.broadcasterId && String(message.broadcasterId) !== String(broadcasterId))) {
            console.warn('[broadcaster_info] 拒絕非主播主連線或身份不符的請求');
            return false;
        }

        const broadcaster = activeBroadcasters.get(broadcasterId);
        if (!broadcaster || broadcaster.ws !== wss) {
            console.warn('[broadcaster_info] 找不到主播記錄:', broadcasterId);
            return false;
        }

        // 更新服務端保存的主播資訊（若提供）
        const newDisplayName = message.displayName || message.broadcaster;
        if (newDisplayName && typeof newDisplayName === 'string') {
            broadcaster.userInfo = broadcaster.userInfo || {};
            broadcaster.userInfo.displayName = newDisplayName;
            activeBroadcasters.set(broadcasterId, broadcaster);
        }

        // 組裝廣播給觀眾的格式（觀眾端偏好 broadcasterInfo 物件）
        const payload = {
            type: 'broadcaster_info',
            broadcasterId,
            broadcasterInfo: broadcaster.userInfo || { displayName: newDisplayName || '主播' },
            // 向後相容：也帶上簡單欄位
            broadcaster: (broadcaster.userInfo && broadcaster.userInfo.displayName) || newDisplayName || '主播',
            timestamp: message.timestamp || Date.now()
        };

        // 僅發送給該主播的觀眾
        broadcastToBroadcasterViewers(broadcasterId, payload);
        console.log(`[broadcaster_info] 已廣播給主播 ${broadcasterId} 的觀眾，名稱:`, payload.broadcaster);
        return true;
    } catch (err) {
        console.error('處理 broadcaster_info 錯誤:', err);
        return false;
    }
}

// 處理特效更新
function handleEffectUpdate(ws, message) {
    const broadcasterId = ws.broadcasterId;
    if (ws._connectionRole !== 'broadcaster' ||
        !broadcasterId ||
        (message.broadcasterId && String(message.broadcasterId) !== String(broadcasterId))) {
        console.warn('[effect_update] 拒絕非主播主連線或身份不符的請求');
        return false;
    }
    console.log('🎨 [特效] 收到主播特效更新:', message.effect, '來自主播:', broadcasterId);
    
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (!broadcaster || broadcaster.ws !== ws) {
        console.error('找不到主播:', broadcasterId);
        return false;
    }
    
    // 記錄主播當前特效，供新觀眾同步
    broadcaster.currentEffect = message.effect || 'clear';
    activeBroadcasters.set(broadcasterId, broadcaster);

    // 廣播特效更新給該主播的所有觀眾
    broadcastToBroadcasterViewers(broadcasterId, {
        type: 'effect_update',
        effect: message.effect,
        timestamp: message.timestamp || Date.now(),
        broadcasterId: broadcasterId
    });
    
    console.log(`🎨 [特效] 已廣播特效 "${message.effect}" 給主播 ${broadcasterId} 的 ${broadcaster.viewers.size} 個觀眾`);
    return true;
}

// 處理 WebRTC Offer
function handleOffer(ws, message) {
    const broadcasterId = ws.broadcasterId;
    const viewerId = String(message.viewerId || '');
    if (ws._connectionRole !== 'broadcaster' ||
        !broadcasterId ||
        !viewerId ||
        !message.offer ||
        !message.connectionId ||
        (message.broadcasterId && String(message.broadcasterId) !== String(broadcasterId))) {
        console.warn('[offer] 拒絕無效或未綁定主播的訊號');
        return;
    }

    const broadcaster = activeBroadcasters.get(broadcasterId);
    const viewerData = allViewers.get(viewerId);
    const viewerWs = broadcaster && broadcaster.viewers.get(viewerId);
    if (!broadcaster || !broadcaster.isStreaming || broadcaster.ws !== ws ||
        !viewerData || viewerData.streamerId !== broadcasterId ||
        !viewerWs || viewerWs !== viewerData.ws ||
        viewerWs.readyState !== WebSocket.OPEN) {
        console.warn('[offer] 無法驗證主播與觀眾配對:', broadcasterId, viewerId);
        return;
    }

    viewerData.connectionId = message.connectionId;
    sendJSON(viewerWs, {
        type: 'offer',
        offer: message.offer,
        videoTrackRoles: message.videoTrackRoles,
        broadcasterId,
        connectionId: message.connectionId
    });
    console.log('✅ Offer 已轉發給觀眾:', viewerId);
}

// 處理 WebRTC Answer
function handleAnswer(ws, message) {
    const viewerId = String(message.viewerId || '');
    const viewerData = allViewers.get(viewerId);
    if (ws._connectionRole !== 'viewer' ||
        !viewerId ||
        ws.viewerId !== viewerId ||
        !viewerData ||
        viewerData.ws !== ws ||
        !message.answer ||
        !message.connectionId ||
        viewerData.connectionId !== message.connectionId) {
        console.warn('[answer] 拒絕無效、過期或未綁定觀眾的訊號');
        return;
    }

    const broadcaster = activeBroadcasters.get(viewerData.streamerId);
    if (!broadcaster || !broadcaster.isStreaming ||
        !broadcaster.ws || broadcaster.ws.readyState !== WebSocket.OPEN) {
        console.warn('[answer] 找不到有效主播:', viewerData.streamerId);
        return;
    }

    sendJSON(broadcaster.ws, {
        type: 'answer',
        answer: message.answer,
        viewerId,
        connectionId: message.connectionId
    });
    console.log('✅ Answer 已轉發給主播:', viewerData.streamerId);
}

// 主播切換鏡頭或螢幕時，轉發各視訊通道目前的用途給觀眾
function handleVideoTrackRoles(ws, message) {
    const broadcasterId = ws.broadcasterId;
    const broadcaster = activeBroadcasters.get(broadcasterId);
    const viewerData = allViewers.get(String(message.viewerId || ''));
    if (ws._connectionRole !== 'broadcaster' ||
        !broadcaster || broadcaster.ws !== ws ||
        !viewerData || viewerData.streamerId !== broadcasterId ||
        viewerData.connectionId !== message.connectionId ||
        viewerData.ws.readyState !== WebSocket.OPEN) {
        console.warn('[video_track_roles] 拒絕無效或過期的通道狀態:', broadcasterId, message.viewerId);
        return;
    }

    sendJSON(viewerData.ws, {
        type: 'video_track_roles',
        videoTrackRoles: message.videoTrackRoles,
        broadcasterId,
        connectionId: message.connectionId
    });
}

// 處理 ICE 候選
function handleIceCandidate(ws, message) {
    const connectionId = message.connectionId;
    if (!message.candidate || !connectionId) {
        console.warn('[ice_candidate] 拒絕缺少 candidate 或 connectionId 的訊號');
        return;
    }

    if (ws._connectionRole === 'broadcaster') {
        const broadcasterId = ws.broadcasterId;
        const viewerId = String(message.viewerId || '');
        const broadcaster = activeBroadcasters.get(broadcasterId);
        const viewerData = allViewers.get(viewerId);
        const viewerWs = broadcaster && broadcaster.viewers.get(viewerId);
        if (!broadcaster || !broadcaster.isStreaming || broadcaster.ws !== ws ||
            !viewerData || viewerData.streamerId !== broadcasterId ||
            !viewerWs || viewerWs !== viewerData.ws ||
            viewerWs.readyState !== WebSocket.OPEN ||
            (viewerData.connectionId && viewerData.connectionId !== connectionId)) {
            console.warn('[ice_candidate] 拒絕無效或過期的主播候選:', broadcasterId, viewerId);
            return;
        }

        if (!viewerData.connectionId) {
            viewerData.connectionId = connectionId;
        }
        sendJSON(viewerWs, {
            type: 'ice_candidate',
            candidate: message.candidate,
            broadcasterId,
            connectionId
        });
        return;
    }

    const viewerId = String(message.viewerId || '');
    const viewerData = allViewers.get(viewerId);
    if (ws._connectionRole !== 'viewer' ||
        !viewerId ||
        ws.viewerId !== viewerId ||
        !viewerData ||
        viewerData.ws !== ws ||
        (message.streamerId && String(message.streamerId) !== String(viewerData.streamerId)) ||
        (viewerData.connectionId && viewerData.connectionId !== connectionId)) {
        console.warn('[ice_candidate] 拒絕無效或過期的觀眾候選:', viewerId);
        return;
    }

    const broadcaster = activeBroadcasters.get(viewerData.streamerId);
    if (!broadcaster || !broadcaster.isStreaming ||
        !broadcaster.ws || broadcaster.ws.readyState !== WebSocket.OPEN) {
        return;
    }
    if (!viewerData.connectionId) {
        viewerData.connectionId = connectionId;
    }
    sendJSON(broadcaster.ws, {
        type: 'ice_candidate',
        candidate: message.candidate,
        viewerId,
        connectionId
    });
}

// 處理觀眾請求主播信息
function handleRequestBroadcasterInfo(ws, message) {
    const viewerId = String(message.viewerId || '');
    const viewerData = allViewers.get(viewerId);
    if (ws._connectionRole !== 'viewer' ||
        !viewerId ||
        ws.viewerId !== viewerId ||
        !viewerData ||
        viewerData.ws !== ws) {
        console.log('❌ 找不到有效觀眾:', message.viewerId);
        return;
    }
    console.log('📡 觀眾請求主播信息:', viewerId);
    
    const broadcaster = activeBroadcasters.get(viewerData.streamerId);
    if (broadcaster && broadcaster.userInfo) {
        // 發送主播信息給觀眾
        const broadcasterInfoMessage = {
            type: 'broadcaster_info',
            broadcasterInfo: broadcaster.userInfo,
            message: broadcaster.isStreaming ? '主播正在直播中' : '等待主播開始直播',
            broadcasterId: viewerData.streamerId
        };
        
        sendJSON(ws, broadcasterInfoMessage);
        console.log('✅ 已發送主播信息給觀眾:', viewerId);
        
        // 如果正在直播，也發送直播開始消息
        if (broadcaster.isStreaming) {
            const streamStartMessage = {
                type: 'stream_start',
                title: broadcaster.streamTitle || '精彩直播中',
                message: '主播正在直播',
                broadcasterId: viewerData.streamerId
            };
            
            sendJSON(ws, streamStartMessage);
            console.log('✅ 已發送直播開始消息給觀眾:', viewerId);
        }
    } else {
        console.log('❌ 沒有主播信息可發送');
        sendJSON(ws, {
            type: 'broadcaster_info',
            broadcasterInfo: null,
            broadcasterId: viewerData.streamerId,
            message: '等待主播加入'
        });
    }
}

// 處理觀眾請求 WebRTC 連接
function handleRequestWebRTCConnection(ws, message) {
    const viewerId = String(message.viewerId || '');
    const viewerData = allViewers.get(viewerId);
    if (ws._connectionRole !== 'viewer' ||
        !viewerId ||
        ws.viewerId !== viewerId ||
        !viewerData ||
        viewerData.ws !== ws) {
        console.log('❌ 找不到觀眾:', message.viewerId);
        sendJSON(ws, {
            type: 'error',
            error: 'viewer_not_found',
            message: '觀眾未找到，無法建立視頻連接'
        });
        return;
    }
    
    const broadcaster = activeBroadcasters.get(viewerData.streamerId);
    if (broadcaster && broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN) {
        if (message.restart === true) {
            viewerData.connectionId = null;
        }
        // 通知主播有觀眾需要連接
        sendJSON(broadcaster.ws, {
            type: 'negotiation_required',
            viewerId,
            streamerId: viewerData.streamerId,
            restart: message.restart === true
        });
        console.log('✅ 已通知主播建立與觀眾的連接:', viewerId);
    } else {
        console.log('❌ 找不到主播或主播未連接');
        sendJSON(ws, {
            type: 'error',
            error: 'broadcaster_not_connected',
            message: '主播未連接，無法建立視頻連接'
        });
    }
}

// 處理聊天加入
function handleChatJoin(ws, message) {
    console.log('用戶加入聊天:', message.role, message.username);
    
    // 直接添加到chatUsers，每個WebSocket連接都是唯一的
    chatUsers.set(ws, {
        role: message.role,
        username: message.username,
        timestamp: Date.now()
    });
    console.log(`用戶已添加到聊天列表: ${message.username} (${message.role})`);
    console.log(`當前聊天用戶總數: ${chatUsers.size}`);
    
    // 發送確認
    ws.send(JSON.stringify({
        type: 'chat_join_ack',
        role: message.role,
        username: message.username,
        timestamp: new Date().toISOString()
    }));
    
    // 不廣播用戶加入消息，保持聊天室乾淨
}

// 處理聊天訊息（新的統一處理）
function handleChatMessage(ws, message) {
    // 統一處理不同的訊息格式
    const messageText = message.message || message.text || '';
    const username = message.username || '匿名用戶';
    const role = message.role || 'viewer';
    
    // 優先從消息中獲取broadcasterId，然後從WebSocket連接中獲取
    let broadcasterId = message.broadcasterId || ws.broadcasterId;
    
    // 如果還是沒有，嘗試從activeConnections中查找
    if (!broadcasterId) {
        for (const [connectionId, connection] of activeConnections.entries()) {
            if (connection.ws === ws && connection.type === 'broadcaster') {
                broadcasterId = connection.userId;
                break;
            }
        }
    }
    
    console.log('收到聊天訊息:', messageText, '來自:', username, '角色:', role, '主播ID:', broadcasterId);
    console.log('🔍 [DEBUG] WebSocket broadcasterId:', ws.broadcasterId);
    console.log('🔍 [DEBUG] 訊息中的broadcasterId:', message.broadcasterId);
    
    try {
        // 驗證訊息內容
        if (!messageText || typeof messageText !== 'string' || messageText.trim() === '') {
            console.log('空訊息被忽略');
            return;
        }
        
        // 建立統一的聊天訊息格式
        const chatMessage = {
            type: 'chat',
            role: role,
            username: username,
            message: messageText.trim(),
            text: messageText.trim(), // 同時提供 text 字段以保持兼容性
            timestamp: message.timestamp || new Date().toISOString(),
            broadcasterId: broadcasterId
        };
        
        // 根據主播ID分發訊息
        if (broadcasterId) {
            const broadcaster = activeBroadcasters.get(broadcasterId);
            if (broadcaster) {
                // 發送給該主播的所有觀眾
                broadcaster.viewers.forEach((viewerWs, viewerId) => {
                    if (viewerWs.readyState === WebSocket.OPEN) {
                        try {
                            viewerWs.send(JSON.stringify(chatMessage));
                        } catch (error) {
                            console.error('發送訊息給觀眾失敗:', error);
                            const viewerData = allViewers.get(viewerId);
                            if (viewerData && viewerData.ws === viewerWs) {
                                removeViewerConnection(viewerId, viewerData);
                            }
                        }
                    }
                });
                
                // 回顯給實際發送端，避免主播連線已更新但 activeBroadcasters 還保留舊 socket。
                const broadcasterRecipient = role === 'broadcaster' ? ws : broadcaster.ws;
                if (broadcasterRecipient && broadcasterRecipient.readyState === WebSocket.OPEN) {
                    broadcasterRecipient.send(JSON.stringify(chatMessage));
                }
                
                console.log('已廣播聊天訊息給主播', broadcasterId, '和其', broadcaster.viewers.size, '個觀眾:', chatMessage.message, '來自:', chatMessage.username);
            }
        } else {
            // 如果沒有主播ID，則廣播給所有聊天用戶（保持向後兼容）
            broadcastToChatUsers(chatMessage);
            console.log('已廣播聊天訊息給所有用戶:', chatMessage.message, '來自:', chatMessage.username);
        }
        
    } catch (error) {
        console.error('處理聊天訊息時發生錯誤:', error);
    }
}

// 處理禮物訊息
const GIFT_COSTS = {
    heart: 0,
    rocket: 100,
    diamond: 500,
    car: 1000
};

async function handleGiftMessage(ws, message) {
    const giftType = message.giftType;
    const username = message.username || '匿名用戶';
    const role = message.role || 'viewer';
    
    // 優先從消息中獲取broadcasterId，然後從WebSocket連接中獲取
    let broadcasterId = message.broadcasterId || ws.broadcasterId;
    
    // 如果還是沒有，嘗試從activeConnections中查找
    if (!broadcasterId) {
        for (const [connectionId, connection] of activeConnections.entries()) {
            if (connection.ws === ws && connection.type === 'broadcaster') {
                broadcasterId = connection.userId;
                break;
            }
        }
    }
    
    console.log('收到禮物:', giftType, '來自:', username, '主播ID:', broadcasterId);
    
    try {
        if (!giftType) {
            console.log('未指定禮物類型');
            return;
        }
        
        const cost = GIFT_COSTS[giftType];
        if (!Number.isInteger(cost)) {
            sendJSON(ws, { type: 'gift_ack', ok: false, error: 'unknown_gift' });
            return;
        }

        const viewerId = ws.viewerId || message.viewerId;
        if (role === 'viewer' && viewerId && cost > 0) {
            const balance = await db.spendWalletBalance(
                viewerId,
                cost,
                broadcasterId,
                giftType
            );
            sendJSON(ws, {
                type: 'wallet_update',
                balance,
                viewerId
            });
        }

        const giftMessage = {
            type: 'gift',
            giftType: giftType,
            cost,
            username: username,
            role: role,
            timestamp: new Date().toISOString(),
            broadcasterId: broadcasterId
        };

        sendJSON(ws, {
            type: 'gift_ack',
            ok: true,
            giftType,
            cost
        });
        
        // 根據主播ID分發訊息
        if (broadcasterId) {
            const broadcaster = activeBroadcasters.get(broadcasterId);
            if (broadcaster) {
                // 發送給該主播的所有觀眾
                broadcaster.viewers.forEach((viewerWs, viewerId) => {
                    if (viewerWs.readyState === WebSocket.OPEN) {
                        try {
                            viewerWs.send(JSON.stringify(giftMessage));
                        } catch (error) {
                            console.error('發送禮物訊息給觀眾失敗:', error);
                        }
                    }
                });
                
                // 發送給主播
                if (broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN) {
                    broadcaster.ws.send(JSON.stringify(giftMessage));
                }
                
                console.log('已廣播禮物訊息給主播', broadcasterId, '和其', broadcaster.viewers.size, '個觀眾');
            }
        }
    } catch (error) {
        console.error('處理禮物訊息時發生錯誤:', error);
        sendJSON(ws, {
            type: 'gift_ack',
            ok: false,
            giftType,
            cost: GIFT_COSTS[giftType] ?? null,
            error: error.message === '餘額不足' ? 'insufficient_balance' : 'gift_failed'
        });
    }
}

async function handleWalletTopUp(ws, message) {
    const viewerId = ws.viewerId || message.viewerId;
    const amount = Number(message.amount);
    if (!viewerId || !Number.isInteger(amount) || amount <= 0) {
        sendJSON(ws, { type: 'wallet_ack', ok: false, error: 'invalid_amount' });
        return;
    }

    try {
        await db.addWalletBalance(viewerId, amount);
        const balance = await db.getWalletBalance(viewerId);
        sendJSON(ws, {
            type: 'wallet_update',
            balance,
            viewerId
        });
        sendJSON(ws, { type: 'wallet_ack', ok: true, amount });
    } catch (error) {
        sendJSON(ws, { type: 'wallet_ack', ok: false, error: error.message });
    }
}

async function handleWalletGet(ws, message) {
    const viewerId = ws.viewerId || message.viewerId;
    if (!viewerId) {
        sendJSON(ws, { type: 'wallet_update', balance: 0, viewerId: null });
        return;
    }
    const balance = await db.getWalletBalance(viewerId);
    sendJSON(ws, { type: 'wallet_update', balance, viewerId });
}

// 專門廣播給ChatSystem用戶
function broadcastToChatUsers(message) {
    const messageStr = JSON.stringify(message);
    let broadcastCount = 0;
    const broadcasterId = message.broadcasterId;

    // 如果有broadcasterId，只發送給該主播相關的用戶
    if (broadcasterId) {
        // 發送給該主播的觀眾
        const broadcaster = activeBroadcasters.get(broadcasterId);
        if (broadcaster) {
            broadcaster.viewers.forEach((viewerWs, viewerId) => {
                if (viewerWs.readyState === WebSocket.OPEN) {
                    try {
                        viewerWs.send(messageStr);
                        broadcastCount++;
                        console.log(`[聊天廣播] 發送給觀眾: ${viewerId}`);
                    } catch (error) {
                        console.error('發送給觀眾失敗:', viewerId, error);
                    }
                }
            });
            
            // 發送給主播本人
            if (broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN) {
                try {
                    broadcaster.ws.send(messageStr);
                    broadcastCount++;
                    console.log(`[聊天廣播] 發送給主播: ${broadcasterId}`);
                } catch (error) {
                    console.error('發送給主播失敗:', broadcasterId, error);
                }
            }
        }
    } else {
        // 如果沒有broadcasterId，則發送給所有聊天用戶（保持向後兼容）
        chatUsers.forEach((userInfo, ws) => {
            if (ws.readyState === WebSocket.OPEN) {
                try {
                    ws.send(messageStr);
                    broadcastCount++;
                    console.log(`[聊天廣播] 發送給: ${userInfo.username} (${userInfo.role})`);
                } catch (error) {
                    console.error('發送給聊天用戶失敗:', userInfo.username, error);
                    // 移除斷線的聊天用戶
                    chatUsers.delete(ws);
                }
            }
        });
    }
    
    console.log(`聊天訊息已廣播給 ${broadcastCount} 個用戶`);
}

// 注意：broadcastToAll 函數已移除，請使用 broadcastToAllViewers 或 broadcastToBroadcasterViewers// 處理主播聊天訊息
function handleBroadcasterChatMessage(message) {
    const broadcasterId = message.broadcasterId;
    // 兼容前端可能傳來的 message 或 text 欄位
    const content = message.message || message.text || '';
    console.log('主播聊天訊息:', content, '來自主播:', broadcasterId);
    
    if (!broadcasterId) {
        console.error('主播聊天訊息缺少broadcasterId');
        return;
    }
    
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (!broadcaster) {
        console.error('找不到主播:', broadcasterId);
        return;
    }
    
    // 廣播主播訊息給該主播的所有觀眾
    const chatMessage = {
        type: 'chat_message',
        username: message.username || '主播',
        message: content,
        text: content, // 增加 text 以便統一處理邏輯 (viewer 端 handleChatMessage 會取 text || message)
        userAvatar: message.userAvatar || null,
        timestamp: message.timestamp || new Date().toISOString(),
        isStreamer: true,
        broadcasterId: broadcasterId
    };
    
    // 發送給該主播的所有觀眾
    broadcastToBroadcasterViewers(broadcasterId, chatMessage);
    
    console.log(`已廣播主播訊息給主播 ${broadcasterId} 的 ${broadcaster.viewers.size} 個觀眾`);
}

// 新協議聊天處理
async function handleUnifiedChat(payload, senderWs, clientType, clientId){
    try {
        console.log('[DEBUG] handleUnifiedChat 入口 payload=', payload, 'clientType=', clientType, 'clientId=', clientId);
        const text = (payload.text||'').trim();
        if(!text){
            console.log('[DEBUG] 空文字被拒絕 tempId=', payload.tempId);
            return sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error:'empty_message', tempId: payload.tempId||null });
        }
        const role = payload.role === 'broadcaster' ? 'broadcaster' : (payload.role === 'system' ? 'system' : 'viewer');
        // 錯誤防護: 觀眾不可偽造成 broadcaster
        if(role==='broadcaster' && clientType!=='broadcaster'){
            console.log('[WARN] 非法 broadcaster 發送阻擋');
            return sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error:'not_authorized', tempId: payload.tempId||null });
        }
        // 踢出檢查
        if(role==='viewer' && kickedViewers.has(clientId)){
            console.log('[INFO] 被踢用戶嘗試發言 viewerId=', clientId);
            return sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error:'kicked', tempId: payload.tempId||null });
        }
        // 禁言檢查
        if(role==='viewer' && mutedViewers.has(clientId)){
            console.log('[INFO] 被禁言用戶嘗試發言 viewerId=', clientId);
            return sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error:'muted', tempId: payload.tempId||null });
        }
        // 頻率限制 (僅 viewer)
        if(role==='viewer'){
            const info = rateMap.get(clientId) || { lastText:'', lastTime:0 };
            const now = Date.now();
            if(now - info.lastTime < MIN_INTERVAL_MS){
                console.log('[DEBUG] too_fast viewerId=', clientId);
                return sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error:'too_fast', tempId: payload.tempId||null });
            }
            if(info.lastText === text && (now - info.lastTime) < DUPLICATE_WINDOW_MS){
                console.log('[DEBUG] duplicate viewerId=', clientId);
                return sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error:'duplicate', tempId: payload.tempId||null });
            }
            info.lastText = text; info.lastTime = now; rateMap.set(clientId, info);
        }
        // 過濾敏感詞 (非 system)
        let finalText = role==='system' ? text : filterSensitive(text);
        const username = payload.username || (role==='broadcaster' ? '主播' : '匿名');
        const ts = payload.ts || new Date().toISOString();
        const tempId = payload.tempId || null;

        const chatPacket = {
            type: 'chat',
            role,
            username,
            text: finalText,
            timestamp: ts,
            tempId
        };

        // 保存(排除 system)
        if(role !== 'system'){
            try {
                db.saveChatMessage({
                    username,
                    role: role === 'broadcaster' ? 'broadcaster' : 'viewer',
                    content: text,
                    tempId
                }).catch(()=>{});
            } catch(e){ console.warn('保存統一聊天失敗', e.message); }
        }

        let delivered = 0;
        
        // 根據發送者類型決定廣播範圍
        if (clientType === 'broadcaster' && senderWs.broadcasterId) {
            // 主播發送的訊息，只發送給該主播的觀眾
            const broadcaster = activeBroadcasters.get(senderWs.broadcasterId);
            if (broadcaster) {
                broadcaster.viewers.forEach((viewerWs, viewerId) => {
                    if (viewerWs.readyState === WebSocket.OPEN) {
                        if (sendJSON(viewerWs, chatPacket)) {
                            delivered++;
                        } else {
                            console.log('[WARN] 發送觀眾失敗 viewerId=', viewerId);
                        }
                    }
                });
            }
        } else if (clientType === 'viewer') {
            // 觀眾發送的訊息，需要確定觀眾所屬的主播
            const viewerInfo = allViewers.get(clientId);
            if (viewerInfo && viewerInfo.streamerId) {
                const broadcaster = activeBroadcasters.get(viewerInfo.streamerId);
                if (broadcaster) {
                    // 發送給該主播的所有觀眾（包括發送者本人）
                    broadcaster.viewers.forEach((viewerWs, viewerId) => {
                        if (viewerWs.readyState === WebSocket.OPEN) {
                            if (sendJSON(viewerWs, chatPacket)) {
                                delivered++;
                            } else {
                                console.log('[WARN] 發送觀眾失敗 viewerId=', viewerId);
                            }
                        }
                    });
                    
                    // 也發送給主播本人
                    if (broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN) {
                        sendJSON(broadcaster.ws, chatPacket);
                    }
                }
            }
        } else {
            // 其他情況，廣播給所有觀眾（保持向後兼容）
            allViewers.forEach((viewerInfo, viewerId) => {
                if (viewerInfo.ws && viewerInfo.ws.readyState === WebSocket.OPEN) {
                    if (sendJSON(viewerInfo.ws, chatPacket)) {
                        delivered++;
                    } else {
                        console.log('[WARN] 發送觀眾失敗 viewerId=', viewerId);
                    }
                }
            });
        }

        // ACK
        sendJSON(senderWs, { type:'ack', event:'chat', ok:true, tempId, delivered, timestamp: new Date().toISOString() });
        console.log('[DEBUG] chat 廣播完成 delivered=', delivered, 'tempId=', tempId);
    } catch(err){
        console.error('Unified chat error:', err);
        sendJSON(senderWs, { type:'ack', event:'chat', ok:false, error: err.message, tempId: payload? payload.tempId||null : null });
    }
}

// 處理主播斷線
function handleBroadcasterDisconnect(broadcasterId, ws) {
    console.log('主播斷線:', broadcasterId);
    
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (broadcaster && ws && broadcaster.ws !== ws) {
        return;
    }

    if (broadcaster) {
        const broadcasterInfo = broadcaster.userInfo || { displayName: '主播' };
        broadcaster.ws = null;
        broadcaster.isStreaming = false;
        broadcaster.streamTitle = '';

        broadcaster.viewers.forEach((viewerWs) => {
            sendJSON(viewerWs, {
                type: 'broadcaster_offline',
                message: '主播已斷線，等待重新連接',
                broadcasterId: broadcasterId
            });
        });

        broadcastToAllBroadcasters({
            type: 'broadcaster_offline',
            broadcasterId: broadcasterId,
            broadcasterInfo: broadcasterInfo,
            message: `主播 ${broadcasterInfo.displayName} 已離線`
        }, broadcasterId);

        const existingTimer = broadcasterReconnectTimers.get(broadcasterId);
        if (existingTimer) {
            clearTimeout(existingTimer);
        }
        broadcasterReconnectTimers.set(broadcasterId, setTimeout(() => {
            broadcasterReconnectTimers.delete(broadcasterId);
            if (activeBroadcasters.get(broadcasterId) !== broadcaster || broadcaster.ws) {
                return;
            }

            endCohostFor(broadcasterId);
            activeBroadcasters.delete(broadcasterId);
            musicStreamStates.delete(broadcasterId);
            tabAudioStates.delete(broadcasterId);
            console.log('主播重連逾時，已移除:', broadcasterId);
        }, BROADCASTER_RECONNECT_GRACE_MS));
    }

    // 清理activeConnections中的記錄
    for (const [connectionId, connection] of activeConnections.entries()) {
        if (connection.type === 'broadcaster' && connection.userId === broadcasterId) {
            activeConnections.delete(connectionId);
            console.log('已移除主播連接記錄:', connectionId);
        }
    }
    
    // 更新全局統計
    totalViewerCount = allViewers.size;
    updateAllViewerCounts();
}

function removeViewerConnection(viewerId, viewerData) {
    if (!viewerData) {
        return;
    }

    const broadcaster = activeBroadcasters.get(viewerData.streamerId);
    if (broadcaster && broadcaster.viewers.get(viewerId) === viewerData.ws) {
        broadcaster.viewers.delete(viewerId);
        broadcaster.viewerCount = broadcaster.viewers.size;
    }

    if (viewerData.ws.ghostName) {
        ghostManager.releaseGhostName(viewerData.ws.ghostName);
        viewerData.ws.ghostName = null;
    }

    if (allViewers.get(viewerId) === viewerData) {
        allViewers.delete(viewerId);
    }

    for (const [connectionId, connection] of activeConnections.entries()) {
        if (connection.type === 'viewer' && connection.userId === viewerId && connection.ws === viewerData.ws) {
            activeConnections.delete(connectionId);
        }
    }
}

// 處理觀眾斷線
function handleViewerDisconnect(viewerId, ws) {
    console.log('觀眾斷線:', viewerId);

    const viewerData = allViewers.get(viewerId);
    if (!viewerData || (ws && viewerData.ws !== ws)) {
        return;
    }

    removeViewerConnection(viewerId, viewerData);
    totalViewerCount = allViewers.size;

    // 更新所有觀眾數量
    updateAllViewerCounts();
}

// 廣播訊息給所有觀眾
function broadcastToAllViewers(message) {
    allViewers.forEach((viewerData, viewerId) => {
        if (viewerData.ws.readyState === WebSocket.OPEN) {
            try {
                viewerData.ws.send(JSON.stringify(message));
            } catch (error) {
                console.error('發送訊息給觀眾失敗:', error);
                removeViewerConnection(viewerId, viewerData);
                totalViewerCount = allViewers.size;
            }
        }
    });
}

// 廣播訊息給所有主播
function broadcastToAllBroadcasters(message, excludeBroadcasterId = null) {
    activeBroadcasters.forEach((broadcasterData, broadcasterId) => {
        // 排除指定的主播（通常是自己）
        if (excludeBroadcasterId && broadcasterId === excludeBroadcasterId) {
            return;
        }
        
        if (broadcasterData.ws && broadcasterData.ws.readyState === WebSocket.OPEN) {
            try {
                broadcasterData.ws.send(JSON.stringify(message));
            } catch (error) {
                console.error('發送訊息給主播失敗:', broadcasterId, error);
            }
        }
    });
}

// 結束某位主播目前的雙主播狀態，並通知對方與雙方觀眾
function endCohostFor(broadcasterId) {
    const broadcaster = activeBroadcasters.get(broadcasterId);
    const partnerId = broadcaster && broadcaster.cohostBroadcasterId;
    if (!partnerId) return;

    const notifyViewers = (id, cohostId) => broadcastToBroadcasterViewers(id, {
        type: 'cohost_ended',
        broadcasterId: id,
        cohostBroadcasterId: cohostId
    });
    delete broadcaster.cohostBroadcasterId;
    notifyViewers(broadcasterId, partnerId);

    const partner = activeBroadcasters.get(partnerId);
    if (partner && partner.cohostBroadcasterId === broadcasterId) {
        delete partner.cohostBroadcasterId;
        notifyViewers(partnerId, broadcasterId);
        sendJSON(partner.ws, {
            type: 'cohost_end',
            fromBroadcasterId: broadcasterId,
            toBroadcasterId: partnerId
        });
    }
}

// 廣播訊息給特定主播的所有觀眾和主播本人
function handleCohostRelay(senderWs, message) {
    const senderId = senderWs.broadcasterId;
    const targetId = message.toBroadcasterId || message.toId || message.targetBroadcasterId;
    const sender = senderId && activeBroadcasters.get(senderId);
    if (senderWs._connectionRole !== 'broadcaster' ||
        !sender ||
        sender.ws !== senderWs ||
        !targetId ||
        String(targetId) === String(senderId)) {
        sendJSON(senderWs, {
            type: 'cohost_error',
            error: 'invalid_sender_or_target',
            requestType: message.type,
            targetBroadcasterId: targetId ? String(targetId) : null
        });
        return;
    }

    const target = activeBroadcasters.get(String(targetId));
    if (!target || !target.ws || target.ws.readyState !== WebSocket.OPEN) {
        sendJSON(senderWs, {
            type: 'cohost_error',
            error: 'target_offline',
            requestType: message.type,
            targetBroadcasterId: String(targetId)
        });
        return;
    }

    sendJSON(target.ws, {
        ...message,
        fromBroadcasterId: senderId
    });

    if (message.type === 'cohost_accept') {
        // 任一方原本正與其他主播連線時，先結束舊的
        if (sender.cohostBroadcasterId !== String(targetId)) endCohostFor(String(senderId));
        if (target.cohostBroadcasterId !== String(senderId)) endCohostFor(String(targetId));
        sender.cohostBroadcasterId = String(targetId);
        target.cohostBroadcasterId = String(senderId);
        activeBroadcasters.set(String(senderId), sender);
        activeBroadcasters.set(String(targetId), target);

        const cohostStarted = {
            type: 'cohost_started',
            broadcasterId: String(senderId),
            cohostBroadcasterId: String(targetId),
            cohostName: target.userInfo?.displayName || '另一位主播'
        };
        broadcastToBroadcasterViewers(String(senderId), cohostStarted);
        broadcastToBroadcasterViewers(String(targetId), {
            ...cohostStarted,
            broadcasterId: String(targetId),
            cohostBroadcasterId: String(senderId),
            cohostName: sender.userInfo?.displayName || '另一位主播'
        });
    }

    // 拒絕邀請也會送出 cohost_end，不可影響雙方與其他主播進行中的連線
    if (message.type === 'cohost_end' && sender.cohostBroadcasterId === String(targetId)) {
        delete sender.cohostBroadcasterId;
        broadcastToBroadcasterViewers(String(senderId), {
            type: 'cohost_ended',
            broadcasterId: String(senderId),
            cohostBroadcasterId: String(targetId)
        });
        if (target.cohostBroadcasterId === String(senderId)) {
            delete target.cohostBroadcasterId;
            broadcastToBroadcasterViewers(String(targetId), {
                type: 'cohost_ended',
                broadcasterId: String(targetId),
                cohostBroadcasterId: String(senderId)
            });
        }
    }
}

function broadcastToBroadcasterViewers(broadcasterId, message) {
    const broadcaster = activeBroadcasters.get(broadcasterId);
    if (broadcaster) {
        // 發送給該主播的所有觀眾
        broadcaster.viewers.forEach((viewerWs, viewerId) => {
            if (viewerWs.readyState === WebSocket.OPEN) {
                try {
                    viewerWs.send(JSON.stringify(message));
                } catch (error) {
                    console.error('發送訊息給觀眾失敗:', error);
                    const viewerData = allViewers.get(viewerId);
                    if (viewerData && viewerData.ws === viewerWs) {
                        removeViewerConnection(viewerId, viewerData);
                    }
                }
            } else {
                const viewerData = allViewers.get(viewerId);
                if (viewerData && viewerData.ws === viewerWs) {
                    removeViewerConnection(viewerId, viewerData);
                }
            }
        });
        broadcaster.viewerCount = broadcaster.viewers.size;
    }
}

// 更新所有觀眾數量
function updateAllViewerCounts() {
    totalViewerCount = allViewers.size;

    // 為每個主播更新其觀眾數量
    activeBroadcasters.forEach((broadcaster, broadcasterId) => {
        broadcaster.viewerCount = broadcaster.viewers.size;
    const countMessage = {
        type: 'viewer_count_update',
            count: broadcaster.viewerCount,
            broadcasterId: broadcasterId
    };
    
        // 更新該主播的觀眾數量顯示
        broadcastToBroadcasterViewers(broadcasterId, countMessage);
    
    // 更新主播的數量顯示
        if (broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN) {
        broadcaster.ws.send(JSON.stringify(countMessage));
    }
    });

    totalViewerCount = allViewers.size;
    
    // 發送全局統計
    const globalCountMessage = {
        type: 'global_viewer_count_update',
        totalViewers: totalViewerCount,
        totalBroadcasters: Array.from(activeBroadcasters.values()).filter(
            broadcaster => broadcaster.ws && broadcaster.ws.readyState === WebSocket.OPEN
        ).length
    };
    
    broadcastToAllViewers(globalCountMessage);
}

// 定期清理斷線的連接
setInterval(() => {
    // 清理斷線的觀眾
    allViewers.forEach((viewerData, viewerId) => {
        if (viewerData.ws.readyState !== WebSocket.OPEN) {
            console.log('清理斷線觀眾:', viewerId);
            handleViewerDisconnect(viewerId, viewerData.ws);
        }
    });
    
    // 清理斷線的主播
    activeBroadcasters.forEach((broadcaster, broadcasterId) => {
        if (broadcaster.ws && broadcaster.ws.readyState !== WebSocket.OPEN) {
            console.log('清理斷線主播:', broadcasterId);
            handleBroadcasterDisconnect(broadcasterId, broadcaster.ws);
        }
    });
    
    // 更新觀眾數量
    updateAllViewerCounts();
}, 30000); // 每30秒檢查一次

// 聊天記錄 API
app.get('/api/chat/history', async (req, res) => {
    const limit = parseInt(req.query.limit || '50', 10);
    try {
        const rows = await db.getRecentChatMessages(Math.min(limit, 200));
        res.json({ success:true, messages: rows.map(r => ({
            id: r.id,
            username: r.username,
            role: r.role,
            text: r.content,
            tempId: r.tempId,
            timestamp: r.createdAt
        })) });
    } catch (e) {
        res.status(500).json({ success:false, message:'取得聊天記錄失敗', error:e.message });
    }
});

// 提供瀏覽器建立 WebRTC 連線所需的 STUN / TURN 設定
app.get('/api/ice-servers', (req, res) => {
    res.set('Cache-Control', 'no-store');
    res.json({ iceServers: buildIceServers() });
});

// 獲取正在直播的用戶列表
app.get('/api/live-streams', async (req, res) => {
    try {
        const liveStreams = [];
        
        // 遍歷所有活躍的直播會話
        for (const [broadcasterId, broadcasterData] of activeBroadcasters.entries()) {
            if (broadcasterData && broadcasterData.ws && broadcasterData.ws.readyState === WebSocket.OPEN) {
                // 使用主播數據中的觀眾數量
                const viewerCount = broadcasterData.viewers.size;
                
                // 優先使用WebSocket中的用戶資訊
                console.log('🔍 [DEBUG] 處理直播流:', broadcasterId, 'userInfo:', broadcasterData.userInfo);
                
                if (broadcasterData.userInfo && broadcasterData.userInfo.displayName) {
                    console.log('✅ 使用 WebSocket userInfo.displayName:', broadcasterData.userInfo.displayName);
                    liveStreams.push({
                        broadcasterId: broadcasterId,
                        displayName: broadcasterData.userInfo.displayName,
                        avatarUrl: broadcasterData.userInfo.avatarUrl || null,
                        viewerCount: viewerCount,
                        startTime: broadcasterData.startTime || new Date(),
                        streamTitle: broadcasterData.streamTitle || '',
                        isStreaming: broadcasterData.isStreaming || false,
                        status: broadcasterData.isStreaming ? 'live' : 'online'
                    });
                } else {
                    // 備用：從資料庫獲取用戶資訊
                    console.log('⚠️ WebSocket userInfo 不可用，嘗試從資料庫獲取用戶資訊');
                    try {
                        const user = await db.getUserById(broadcasterId);
                        if (user) {
                            console.log('✅ 從資料庫獲取用戶資訊:', user.displayName || user.username);
                            liveStreams.push({
                                broadcasterId: broadcasterId,
                                displayName: user.displayName || user.username,
                                avatarUrl: user.avatarUrl || null,
                                viewerCount: viewerCount,
                                startTime: broadcasterData.startTime || new Date(),
                                streamTitle: broadcasterData.streamTitle || '',
                                isStreaming: broadcasterData.isStreaming || false,
                                status: broadcasterData.isStreaming ? 'live' : 'online'
                            });
                        } else {
                            console.log('❌ 資料庫中找不到用戶:', broadcasterId);
                        }
                    } catch (userError) {
                        console.error('獲取用戶資訊失敗:', userError);
                        // 使用預設資訊
                        console.log('⚠️ 使用預設用戶名:', `用戶${broadcasterId.substring(0, 8)}`);
                        liveStreams.push({
                            broadcasterId: broadcasterId,
                            displayName: `用戶${broadcasterId.substring(0, 8)}`,
                            avatarUrl: null,
                            viewerCount: viewerCount,
                            startTime: broadcasterData.startTime || new Date(),
                            streamTitle: broadcasterData.streamTitle || '',
                            isStreaming: broadcasterData.isStreaming || false,
                            status: broadcasterData.isStreaming ? 'live' : 'online'
                        });
                    }
                }
            }
        }
        
        // 按觀眾數量排序
        liveStreams.sort((a, b) => b.viewerCount - a.viewerCount);
        
        res.json({
            success: true,
            streams: liveStreams,
            totalStreams: liveStreams.filter(stream => stream.isStreaming).length,
            totalViewers: allViewers.size,
            totalBroadcasters: liveStreams.length,
            totalInteractions: Array.from(chatUsers.keys()).filter(
                ws => ws.readyState === WebSocket.OPEN
            ).length
        });
        
    } catch (error) {
        console.error('獲取直播列表失敗:', error);
        res.status(500).json({
            success: false,
            message: '服務器錯誤',
            streams: []
        });
    }
});

// 觀眾切換主播
app.post('/api/switch-broadcaster', (req, res) => {
    const { viewerId, fromBroadcasterId, toBroadcasterId } = req.body;
    
    if (!viewerId || !toBroadcasterId) {
        return res.status(400).json({
            success: false,
            message: '缺少必要參數'
        });
    }
    
    try {
        // 檢查目標主播是否存在
        const targetBroadcaster = activeBroadcasters.get(toBroadcasterId);
        if (!targetBroadcaster) {
            return res.status(404).json({
                success: false,
                message: '目標主播不存在'
            });
        }
        
        // 檢查觀眾是否存在
        const viewerData = allViewers.get(viewerId);
        if (!viewerData) {
            return res.status(404).json({
                success: false,
                message: '觀眾不存在'
            });
        }
        
        const currentBroadcasterId = viewerData.streamerId || fromBroadcasterId;
        if (currentBroadcasterId !== toBroadcasterId) {
            const currentBroadcaster = activeBroadcasters.get(currentBroadcasterId);
            if (currentBroadcaster && currentBroadcaster.viewers.get(viewerId) === viewerData.ws) {
                currentBroadcaster.viewers.delete(viewerId);
                currentBroadcaster.viewerCount = currentBroadcaster.viewers.size;
            }
        }
        
        // 添加到新主播的觀眾列表
        targetBroadcaster.viewers.set(viewerId, viewerData.ws);
        targetBroadcaster.viewerCount = targetBroadcaster.viewers.size;
        activeBroadcasters.set(toBroadcasterId, targetBroadcaster);
        
        // 更新觀眾的streamerId
        viewerData.streamerId = toBroadcasterId;
        allViewers.set(viewerId, viewerData);
        for (const connection of activeConnections.values()) {
            if (connection.type === 'viewer' && connection.userId === viewerId && connection.ws === viewerData.ws) {
                connection.streamerId = toBroadcasterId;
            }
        }
        
        // 發送切換成功消息給觀眾
        viewerData.ws.send(JSON.stringify({
            type: 'broadcaster_switched',
            broadcasterId: toBroadcasterId,
            broadcasterInfo: targetBroadcaster.userInfo,
            message: `已切換到 ${targetBroadcaster.userInfo.displayName} 的直播間`
        }));
        
        // 如果新主播正在直播，發送直播狀態
        if (targetBroadcaster.isStreaming) {
            viewerData.ws.send(JSON.stringify({
                type: 'stream_start',
                title: targetBroadcaster.streamTitle || '精彩直播中',
                message: '主播正在直播中',
                status: 'live',
                broadcasterId: toBroadcasterId
            }));
        }
        
        // 更新觀眾數量
        updateAllViewerCounts();
        
        res.json({
            success: true,
            message: '切換成功',
            broadcasterId: toBroadcasterId,
            broadcasterName: targetBroadcaster.userInfo.displayName
        });
        
    } catch (error) {
        console.error('切換主播失敗:', error);
        res.status(500).json({
            success: false,
            message: '服務器錯誤'
        });
    }
});

// 伺服器優雅關閉處理
let isShuttingDown = false;

// 清理函數
async function cleanup() {
    if (isShuttingDown) return;
    isShuttingDown = true;
    
    console.log('\n🛑 正在關閉伺服器...');
    
    try {
        // 關閉所有WebSocket連接
        console.log('🔌 關閉WebSocket連接...');
        // 關閉所有主播與觀眾的連線（以實際資料結構為準）
        activeBroadcasters.forEach((broadcasterData) => {
            if (broadcasterData && broadcasterData.ws && broadcasterData.ws.readyState === WebSocket.OPEN) {
                broadcasterData.ws.close();
            }
            if (broadcasterData && broadcasterData.viewers) {
                broadcasterData.viewers.forEach((viewerWs) => {
                    if (viewerWs && viewerWs.readyState === WebSocket.OPEN) {
                        viewerWs.close();
                    }
                });
            }
        });

        allViewers.forEach((viewerData) => {
            if (viewerData && viewerData.ws && viewerData.ws.readyState === WebSocket.OPEN) {
                viewerData.ws.close();
            }
        });

        if (wss && wss.clients) {
            wss.clients.forEach((client) => {
                if (client && client.readyState === WebSocket.OPEN) {
                    client.close();
                }
            });
        }
        
        // 清理映射
        allViewers.clear();
        activeBroadcasters.clear();
        chatUsers.clear();
        
        // 關閉資料庫連接
        console.log('💾 關閉資料庫連接...');
        await db.close();
        
        // 關閉 WebSocket 伺服器
        console.log('🌐 關閉WebSocket伺服器...');
        if (wss) {
            wss.close();
        }
        
        // 關閉 HTTP/HTTPS 伺服器
        console.log('📡 關閉HTTP伺服器...');
        // 如果5秒內沒有正常關閉，強制退出（避免卡死）
        const forceExitTimer = setTimeout(() => {
            console.log('⚠️  關閉超時，強制結束程序');
            process.exit(0);
        }, 5000);

        server.close(() => {
            clearTimeout(forceExitTimer);
            console.log('✅ 伺服器已安全關閉');
            process.exit(0);
        });

        if (httpsServer && typeof httpsServer.close === 'function') {
            console.log('📡 關閉HTTPS伺服器...');
            try {
                httpsServer.close();
            } catch (e) {
                // ignore
            }
        }
        
    } catch (error) {
        console.error('❌ 關閉伺服器時發生錯誤:', error);
        process.exit(1);
    }
}

// 監聽各種關閉信號
process.on('SIGINT', cleanup);  // Ctrl+C
process.on('SIGTERM', cleanup); // 終止信號
process.on('SIGHUP', cleanup);  // 掛起信號

// 監聽未捕獲的異常
process.on('uncaughtException', (error) => {
    console.error('❌ 未捕獲的異常:', error);
    cleanup();
});

process.on('unhandledRejection', (reason, promise) => {
    console.error('❌ 未處理的Promise拒絕:', reason);
    cleanup();
});

// ===== HTTP輪詢API (WebSocket Fallback) =====

// 存儲輪詢客戶端的訊息佇列
const pollingClients = new Map(); // clientId -> { messages: [], lastPoll: timestamp }
const pollingTimeouts = new Map(); // clientId -> timeoutId

// 清理過期的輪詢客戶端
function cleanupPollingClients() {
    const now = Date.now();
    const timeout = 30000; // 30秒超時
    
    pollingClients.forEach((client, clientId) => {
        if (now - client.lastPoll > timeout) {
            pollingClients.delete(clientId);
            if (pollingTimeouts.has(clientId)) {
                clearTimeout(pollingTimeouts.get(clientId));
                pollingTimeouts.delete(clientId);
            }
            console.log('清理過期輪詢客戶端:', clientId);
        }
    });
}

// 每分鐘清理一次過期客戶端
setInterval(cleanupPollingClients, 60000);

// 輪詢註冊端點
app.post('/api/polling/register', (req, res) => {
    const { clientId, clientType, userInfo } = req.body;
    
    if (!clientId) {
        return res.status(400).json({ error: '缺少clientId' });
    }
    
    // 註冊輪詢客戶端
    pollingClients.set(clientId, {
        messages: [],
        lastPoll: Date.now(),
        clientType: clientType || 'viewer',
        userInfo: userInfo || {}
    });
    
    console.log(`📡 輪詢客戶端註冊: ${clientId} (${clientType})`);
    
    res.json({ 
        success: true, 
        message: '輪詢客戶端註冊成功',
        clientId: clientId
    });
});

// 輪詢獲取訊息端點
app.get('/api/polling/messages/:clientId', (req, res) => {
    const clientId = req.params.clientId;
    
    if (!pollingClients.has(clientId)) {
        return res.status(404).json({ error: '客戶端未註冊' });
    }
    
    const client = pollingClients.get(clientId);
    client.lastPoll = Date.now();
    
    // 獲取待處理的訊息
    const messages = client.messages.splice(0); // 清空訊息佇列
    
    res.json({
        success: true,
        messages: messages,
        timestamp: Date.now()
    });
});

// 輪詢發送訊息端點
app.post('/api/polling/send', (req, res) => {
    const { clientId, message } = req.body;
    
    if (!clientId || !message) {
        return res.status(400).json({ error: '缺少clientId或message' });
    }
    
    if (!pollingClients.has(clientId)) {
        return res.status(404).json({ error: '客戶端未註冊' });
    }
    
    // 處理不同類型的訊息
    try {
        const parsedMessage = typeof message === 'string' ? JSON.parse(message) : message;
        
        // 模擬WebSocket訊息處理
        switch (parsedMessage.type) {
            case 'chat_message':
                handlePollingChatMessage(clientId, parsedMessage);
                break;
            case 'chat':  // 處理聊天系統發送的訊息
                handlePollingChatMessage(clientId, parsedMessage);
                break;
            case 'broadcaster_join':
                handlePollingBroadcasterJoin(clientId, parsedMessage);
                break;
            case 'viewer_join':
                handlePollingViewerJoin(clientId, parsedMessage);
                break;
            case 'heartbeat':
                // 心跳處理
                sendToPollingClient(clientId, { type: 'heartbeat_ack', timestamp: Date.now() });
                break;
            default:
                console.log('未知的輪詢訊息類型:', parsedMessage.type);
        }
        
        res.json({ success: true, message: '訊息已處理' });
    } catch (error) {
        console.error('處理輪詢訊息錯誤:', error);
        res.status(500).json({ error: '訊息處理失敗' });
    }
});

// 輔助函數：發送訊息到輪詢客戶端
function sendToPollingClient(clientId, message) {
    if (pollingClients.has(clientId)) {
        const client = pollingClients.get(clientId);
        client.messages.push({
            ...message,
            timestamp: Date.now()
        });
    }
}

// 輔助函數：廣播訊息到所有輪詢客戶端
function broadcastToPollingClients(message, filter = null) {
    pollingClients.forEach((client, clientId) => {
        if (!filter || filter(client, clientId)) {
            sendToPollingClient(clientId, message);
        }
    });
}

// 處理輪詢聊天訊息
function handlePollingChatMessage(clientId, message) {
    const client = pollingClients.get(clientId);
    
    // 處理不同的訊息格式
    let chatMessage;
    if (message.type === 'chat') {
        // 聊天系統格式
        chatMessage = {
            type: 'chat',
            role: message.role || 'viewer',
            username: message.username || client.userInfo.displayName || 'Anonymous',
            message: message.message,
            timestamp: message.timestamp || new Date().toISOString(),
            userId: clientId
        };
    } else {
        // 標準聊天訊息格式
        chatMessage = {
            type: 'chat_message',
            username: message.username || client.userInfo.displayName || 'Anonymous',
            message: message.message,
            timestamp: Date.now(),
            userId: clientId
        };
    }
    
    // 廣播給所有客戶端（WebSocket和輪詢）
    broadcastToAllClients(chatMessage);
    
    console.log('📨 輪詢聊天訊息:', chatMessage.username, ':', chatMessage.message);
}

// 處理輪詢主播加入
function handlePollingBroadcasterJoin(clientId, message) {
    const client = pollingClients.get(clientId);
    
    // 更新客戶端類型
    client.clientType = 'broadcaster';
    client.userInfo = message.userInfo || {};
    
    // 發送確認訊息
    sendToPollingClient(clientId, {
        type: 'broadcaster_joined',
        message: '主播已成功加入（輪詢模式）',
        broadcasterId: clientId
    });
    
    console.log('📺 輪詢主播加入:', clientId);
}

// 處理輪詢觀眾加入
function handlePollingViewerJoin(clientId, message) {
    const client = pollingClients.get(clientId);
    
    // 更新客戶端類型
    client.clientType = 'viewer';
    client.userInfo = message.userInfo || {};
    
    // 發送確認訊息
    sendToPollingClient(clientId, {
        type: 'viewer_joined',
        message: '觀眾已成功加入（輪詢模式）',
        viewerId: clientId
    });
    
    console.log('👥 輪詢觀眾加入:', clientId);
}

// 修改原有的廣播函數以支援輪詢客戶端
function broadcastToAllClients(message) {
    // 廣播給WebSocket客戶端
    if (typeof wss !== 'undefined' && wss) {
        wss.clients.forEach(ws => {
            if (ws.readyState === WebSocket.OPEN) {
                ws.send(JSON.stringify(message));
            }
        });
    }
    
    // 廣播給輪詢客戶端
    broadcastToPollingClients(message);
}

// 🎵 音樂流狀態處理函數
function getAudioBroadcasterId(ws, message) {
    const broadcasterId = message && message.broadcasterId
        ? String(message.broadcasterId)
        : (ws && ws.broadcasterId ? String(ws.broadcasterId) : (ws && ws.streamerId ? String(ws.streamerId) : ''));
    return broadcasterId || null;
}

function getMusicStreamState(ws, message) {
    const broadcasterId = getAudioBroadcasterId(ws, message);
    if (!broadcasterId) {
        return null;
    }

    if (!musicStreamStates.has(broadcasterId)) {
        musicStreamStates.set(broadcasterId, {
            isPlaying: false,
            currentVideoId: null,
            volume: 100,
            isMuted: false,
            broadcasterId
        });
    }
    return musicStreamStates.get(broadcasterId);
}

function getTabAudioState(ws, message) {
    const broadcasterId = getAudioBroadcasterId(ws, message);
    if (!broadcasterId) {
        return null;
    }

    if (!tabAudioStates.has(broadcasterId)) {
        tabAudioStates.set(broadcasterId, {
            enabled: false,
            audioType: 'tab',
            broadcasterId
        });
    }
    return tabAudioStates.get(broadcasterId);
}

function handleRequestMusicStreamState(wss, message) {
    console.log('🎵 收到音樂流狀態查詢請求:', message.viewerId);

    const state = getMusicStreamState(wss, message);
    if (!state) {
        sendJSON(wss, {
            type: 'error',
            error: 'broadcaster_not_found',
            message: '找不到主播音樂狀態'
        });
        return;
    }

    sendJSON(wss, {
        type: 'music_stream_state',
        isPlaying: state.isPlaying,
        currentVideoId: state.currentVideoId,
        volume: state.volume,
        isMuted: state.isMuted,
        broadcasterId: state.broadcasterId,
        timestamp: Date.now()
    });
}

function handleMusicStreamChange(ws, message) {
    console.log('🎵 音樂流狀態變更:', message);

    const state = getMusicStreamState(ws, message);
    if (!state) {
        console.warn('無法更新音樂狀態：缺少主播 ID');
        return false;
    }

    if (message.data) {
        state.isPlaying = message.data.isPlaying === true;
        state.currentVideoId = message.data.currentVideoId || null;
        state.volume = Number.isFinite(message.data.volume) ? message.data.volume : 100;
        state.isMuted = message.data.isMuted === true;
    }

    const broadcastMessage = {
        type: 'music_stream_state_update',
        isPlaying: state.isPlaying,
        currentVideoId: state.currentVideoId,
        volume: state.volume,
        isMuted: state.isMuted,
        broadcasterId: state.broadcasterId,
        timestamp: Date.now()
    };

    broadcastToBroadcasterViewers(state.broadcasterId, broadcastMessage);
    
    console.log('📡 音樂流狀態已廣播給所有觀眾');
    return true;
}

// 主播開始播放音樂時的處理
function handleMusicStart(videoId, broadcasterId) {
    if (!broadcasterId) {
        return;
    }
    
    console.log('🎵 主播開始播放音樂:', videoId);
    
    handleMusicStreamChange(null, {
        type: 'music_start',
        data: {
            isPlaying: true,
            currentVideoId: videoId,
            broadcasterId: broadcasterId
        },
        broadcasterId: broadcasterId
    });
}

// 主播停止播放音樂時的處理
function handleMusicStop(broadcasterId) {
    console.log('🎵 主播停止播放音樂');
    
    handleMusicStreamChange(null, {
        type: 'music_stop',
        data: {
            isPlaying: false,
            currentVideoId: null,
            broadcasterId: broadcasterId
        },
        broadcasterId
    });
}

// 🎵 分頁音訊狀態處理函數
function handleTabAudioChange(ws, message) {
    console.log('🎵 分頁音訊狀態變更:', message);

    const state = getTabAudioState(ws, message);
    if (!state) {
        console.warn('無法更新分頁音訊狀態：缺少主播 ID');
        return false;
    }

    if (message.data) {
        state.enabled = message.data.enabled === true;
        state.audioType = message.data.audioType || 'tab';
    }

    const broadcastMessage = {
        type: 'tab_audio_state_update',
        enabled: state.enabled,
        audioType: state.audioType,
        broadcasterId: state.broadcasterId,
        timestamp: Date.now()
    };

    broadcastToBroadcasterViewers(state.broadcasterId, broadcastMessage);
    
    console.log('📡 分頁音訊狀態已廣播給所有觀眾');
    return true;
}

function handleRequestTabAudioState(wss, message) {
    console.log('🎵 收到分頁音訊狀態查詢請求:', message.viewerId);

    const state = getTabAudioState(wss, message);
    if (!state) {
        sendJSON(wss, {
            type: 'error',
            error: 'broadcaster_not_found',
            message: '找不到主播分頁音訊狀態'
        });
        return;
    }

    sendJSON(wss, {
        type: 'tab_audio_state',
        enabled: state.enabled,
        audioType: state.audioType,
        broadcasterId: state.broadcasterId,
        timestamp: Date.now()
    });
}

// 🎵 處理音訊流狀態查詢請求（整合音樂和分頁音訊）
function handleRequestAudioStreamStatus(wss, message) {
    console.log('🎵 收到音訊流狀態查詢請求:', message.viewerId);

    const musicState = getMusicStreamState(wss, message);
    const tabState = getTabAudioState(wss, message);
    if (!musicState || !tabState) {
        sendJSON(wss, {
            type: 'error',
            error: 'broadcaster_not_found',
            message: '找不到主播音訊狀態'
        });
        return;
    }

    const audioStreamStatus = {
        type: 'audio_stream_status',
        musicStream: {
            isPlaying: musicState.isPlaying,
            currentVideoId: musicState.currentVideoId,
            volume: musicState.volume,
            isMuted: musicState.isMuted,
            broadcasterId: musicState.broadcasterId
        },
        tabAudioStream: {
            enabled: tabState.enabled,
            audioType: tabState.audioType,
            broadcasterId: tabState.broadcasterId
        },
        timestamp: Date.now()
    };
    
    console.log('📡 回應音訊流狀態:', audioStreamStatus);
    sendJSON(wss, audioStreamStatus);
}

// 主播啟用分頁音訊時的處理
function handleTabAudioEnabled(broadcasterId) {
    console.log('🎵 主播啟用分頁音訊分享');
    
    handleTabAudioChange(null, {
        type: 'tab_audio_enabled',
        data: {
            enabled: true,
            audioType: 'tab',
            broadcasterId: broadcasterId
        },
        broadcasterId
    });
}

// 主播停用分頁音訊時的處理
function handleTabAudioDisabled(broadcasterId) {
    console.log('🎵 主播停用分頁音訊分享');
    
    handleTabAudioChange(null, {
        type: 'tab_audio_disabled',
        data: {
            enabled: false,
            audioType: 'tab',
            broadcasterId: broadcasterId
        },
        broadcasterId
    });
}

// 啟動伺服器
const HTTP_PORT = process.env.HTTP_PORT || 3000;
const HTTPS_PORT = process.env.HTTPS_PORT || 3000;

// 先啟動 HTTP（Cloudflare Tunnel 推薦把外網 HTTPS/WSS 終結在 Cloudflare，origin 用 HTTP 即可）
httpServer.on('error', (error) => {
    console.error('❌ HTTP服務器錯誤:', error);
    if (error.code === 'EADDRINUSE') {
        console.error(`❌ HTTP端口 ${HTTP_PORT} 已被占用`);
        process.exit(1);
    }
});

httpServer.listen(HTTP_PORT, '0.0.0.0', () => {
    console.log('🚀 Live platform 直播平台伺服器已啟動');
    console.log(`🌐 HTTP 伺服器運行在: http://0.0.0.0:${HTTP_PORT}`);
    console.log(`🏠 本機訪問: http://localhost:${HTTP_PORT}`);
    console.log(`🌍 外網訪問(Cloudflare Tunnel): https://www.vibelo.live`);
    console.log(`🔌 WebSocket 外網訪問(Cloudflare Tunnel): wss://www.vibelo.live`);

    // HTTP 與 HTTPS 共用同一個 WebSocket 服務，兩種網址的主持人與觀眾才能互相連線
    // （Tunnel 會把外網 wss 轉發成 origin 的 ws 升級，走 HTTP 這一邊）
    wss = new WebSocket.Server({ noServer: true });
    const handleUpgrade = (req, socket, head) => {
        wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
    };
    httpServer.on('upgrade', handleUpgrade);
    if (httpsServer) {
        httpsServer.on('upgrade', handleUpgrade);
    }
    wss.setMaxListeners(20);
    setupWebSocketHandlers();
    console.log(`✅ WebSocket服務器已啟動（${httpsServer ? 'HTTP + HTTPS' : 'HTTP'}）`);
});

// 如有 SSL 證書則額外啟動 HTTPS（可選）
if (isHttps && httpsServer) {
    if (String(HTTPS_PORT) === String(HTTP_PORT)) {
        console.log(`⚠️  HTTPS_PORT (${HTTPS_PORT}) 與 HTTP_PORT 相同，略過HTTPS監聽（避免端口衝突）`);
    } else {
        httpsServer.on('error', (error) => {
            console.error('❌ HTTPS服務器錯誤:', error);
            if (error.code === 'EADDRINUSE') {
                console.error(`❌ HTTPS端口 ${HTTPS_PORT} 已被占用`);
            }
        });

        httpsServer.listen(HTTPS_PORT, '0.0.0.0', () => {
            console.log(`🔒 HTTPS 伺服器運行在: https://0.0.0.0:${HTTPS_PORT}`);
            console.log(`🏠 本機HTTPS: https://localhost:${HTTPS_PORT}`);
        });
    }
} else {
    console.log('ℹ️  未啟用HTTPS（未找到或無法載入SSL證書）；Cloudflare Tunnel 模式下可忽略');
}

// 防止進程意外退出
process.stdin.resume();
