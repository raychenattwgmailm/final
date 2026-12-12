// 全局變數
let localStream = null;
let baseVideoStream = null; // 原始視訊流，用於恢復及特效處理
let isStreaming = false;
let isStartingStream = false;
let isVideoEnabled = false;
let isAudioEnabled = false;
let currentFacingMode = 'user'; // 'user' or 'environment'
let streamStartTime = null;
let durationInterval = null;
let messageCount = 0;
let viewerCount = 0;
let currentQuality = '720';
let dataTransferInterval = null;
let currentAudioOutput = 'default'; // 當前音訊輸出端
let isScreenSharing = false;
let screenShareStream = null;
let isRestoringCamera = false;

// ===== 四個獨立的媒體來源 =====
// 每個來源只由自己的開關函數修改，彼此不得互相停止或覆寫；
// 修改後一律呼叫 updateLocalStreamComposition() 同步到預覽、觀眾與雙主播。
//   鏡頭     currentCameraStream + isVideoEnabled     toggleVideo()
//   麥克風   currentMicStream    + isAudioEnabled     toggleAudio()
//   螢幕畫面 currentScreenStream + isScreenSharing    shareScreen()
//   分頁聲音 tabAudioStream      + isTabAudioEnabled  toggleTabAudio()
let currentCameraStream = null; // 攝影機串流 (僅視訊)
let currentMicStream = null;    // 麥克風串流 (僅音訊)
let currentScreenStream = null; // 螢幕分享串流 (視訊，可能含音訊)
let processedCameraStream = null; // 套用特效後的攝影機串流 (僅視訊)
let processedCameraTrack = null;  // 快速引用特效後的攝影機視訊軌
let cameraEffectType = 'none';    // 目前套用在攝影機上的特效
let baseCameraStream = null;      // 儲存原始攝影機串流供特效使用

const DEVICE_STORAGE_KEYS = {
    camera: 'broadcaster_camera_device_id',
    microphone: 'broadcaster_microphone_device_id',
    audioOutput: 'broadcaster_audio_output_id'
};

if (typeof window !== 'undefined') {
    window.currentAudioOutput = currentAudioOutput;
}

function updateAudioControlUI() {
    const btn = document.getElementById('audioBtn');
    if (!btn) return;

    btn.innerHTML = isAudioEnabled
        ? '<i class="fas fa-microphone" aria-hidden="true"></i>'
        : '<i class="fas fa-microphone" aria-hidden="true"></i>';
    btn.classList.toggle('active', isAudioEnabled);
    btn.dataset.state = isAudioEnabled ? 'on' : 'off';
    btn.setAttribute('aria-pressed', String(isAudioEnabled));
    btn.setAttribute('aria-label', isAudioEnabled ? '關閉麥克風' : '開啟麥克風');
    btn.title = isAudioEnabled ? '關閉麥克風' : '開啟麥克風';
}

function updateVideoControlUI() {
    const btn = document.getElementById('videoBtn');
    if (!btn) return;

    btn.innerHTML = isVideoEnabled
        ? '<i class="fas fa-video" aria-hidden="true"></i>'
        : '<i class="fas fa-video" aria-hidden="true"></i>';
    btn.classList.toggle('active', isVideoEnabled);
    btn.dataset.state = isVideoEnabled ? 'on' : 'off';
    btn.setAttribute('aria-pressed', String(isVideoEnabled));
    btn.setAttribute('aria-label', isVideoEnabled ? '關閉攝影機' : '開啟攝影機');
    btn.title = isVideoEnabled ? '關閉攝影機' : '開啟攝影機';
}

function updateScreenControlUI() {
    const btn = document.getElementById('screenBtn');
    if (!btn) return;

    btn.innerHTML = isScreenSharing
        ? '<i class="fas fa-stop-circle" aria-hidden="true"></i>'
        : '<i class="fas fa-desktop" aria-hidden="true"></i>';
    btn.classList.toggle('active', isScreenSharing);
    btn.dataset.state = isScreenSharing ? 'on' : 'off';
    btn.setAttribute('aria-pressed', String(isScreenSharing));
    btn.setAttribute('aria-label', isScreenSharing ? '停止螢幕分享' : '開始螢幕分享');
    btn.title = isScreenSharing ? '停止螢幕分享' : '開始螢幕分享';
}

function updateTabAudioControlUI() {
    const btn = document.getElementById('tabAudioBtn');
    if (!btn) return;

    btn.innerHTML = isTabAudioEnabled
        ? '<i class="fas fa-volume-up" aria-hidden="true"></i>'
        : '<i class="fas fa-volume-off" aria-hidden="true"></i>';
    btn.classList.toggle('active', isTabAudioEnabled);
    btn.dataset.state = isTabAudioEnabled ? 'on' : 'off';
    btn.setAttribute('aria-pressed', String(isTabAudioEnabled));
    btn.setAttribute('aria-label', isTabAudioEnabled ? '停止背景音樂分享' : '開始背景音樂分享');
    btn.title = isTabAudioEnabled ? '停止背景音樂分享' : '開始背景音樂分享';
}

function getStoredDeviceId(type) {
    const key = DEVICE_STORAGE_KEYS[type];
    if (!key || typeof localStorage === 'undefined') {
        return null;
    }
    try {
        return localStorage.getItem(key);
    } catch (err) {
        console.warn('讀取裝置偏好失敗:', err);
        return null;
    }
}

function scheduleBroadcasterPeerReconnect(viewerId, peerConnection) {
    if (peerReconnectTimers.has(viewerId) || !isStreaming) {
        return;
    }

    const attempt = peerReconnectAttempts.get(viewerId) || 0;
    if (attempt >= 5) {
        addMessage('系統', `❌ 觀眾 ${viewerId.substr(-3)} 連線失敗，請重新整理直播頁面`);
        return;
    }

    const delay = Math.min(1000 * (2 ** attempt), 15000);
    peerReconnectAttempts.set(viewerId, attempt + 1);
    const timer = setTimeout(() => {
        peerReconnectTimers.delete(viewerId);
        if (peerConnections.get(viewerId) !== peerConnection || !isStreaming || !localStream) {
            return;
        }
        closeBroadcasterPeerConnection(viewerId);
        const replacement = createPeerConnection(viewerId);
        if (replacement) {
            sendStreamToViewer(viewerId);
        }
    }, delay);
    peerReconnectTimers.set(viewerId, timer);
}

function rememberDeviceSelection(type, deviceId) {
    const key = DEVICE_STORAGE_KEYS[type];
    if (!key || typeof localStorage === 'undefined') {
        return;
    }
    try {
        if (deviceId) {
            localStorage.setItem(key, deviceId);
        }
    } catch (err) {
        console.warn('儲存裝置偏好失敗:', err);
    }
}

function populateDeviceSelect(selectEl, devices, type, placeholder) {
    console.log(`📝 [populateDeviceSelect] 開始填充 ${placeholder}:`, {
        selectEl: !!selectEl,
        deviceCount: devices.length,
        type: type
    });

    if (!selectEl) {
        console.error(`❌ ${placeholder}選擇器元素不存在 (ID: ${type}Select)`);
        return null;
    }

    // 清空現有選項
    selectEl.innerHTML = '';
    console.log(`✅ 已清空 ${placeholder} 選擇器`);

    if (!devices.length) {
        const option = document.createElement('option');
        option.value = '';
        option.textContent = `未找到${placeholder}`;
        option.disabled = true;
        option.selected = true;
        selectEl.appendChild(option);
        console.warn(`⚠️ 未找到任何${placeholder}裝置`);
        return null;
    }

    const storedId = getStoredDeviceId(type);
    const existingValue = selectEl.value;
    const deviceIds = devices.map(device => device.deviceId || '');

    console.log(`📋 ${placeholder} 裝置列表:`, devices.map(d => ({
        id: d.deviceId,
        label: d.label || '無標籤'
    })));

    // 添加所有設備選項
    devices.forEach((device, index) => {
        const option = document.createElement('option');
        option.value = device.deviceId || '';
        option.textContent = device.label || `${placeholder} ${index + 1}`;
        selectEl.appendChild(option);
    });

    console.log(`✅ 已添加 ${devices.length} 個${placeholder}選項`);

    // 選擇優先的設備
    const preferredId = [storedId, existingValue].find(id => id && deviceIds.includes(id));
    if (preferredId) {
        selectEl.value = preferredId;
        console.log(`✅ ${placeholder}已選擇儲存的裝置:`, preferredId);
    } else if (devices.length > 0) {
        selectEl.selectedIndex = 0;
        const firstDevice = devices[0];
        console.log(`✅ ${placeholder}已選擇第一個裝置:`, firstDevice.label || firstDevice.deviceId);
    }

    const finalValue = selectEl.value || null;
    if (finalValue) {
        rememberDeviceSelection(type, finalValue);
        console.log(`💾 已儲存 ${placeholder} 選擇:`, finalValue);
    }

    return finalValue;
}

// 控制直播開始延遲訊息的計時器，避免停止後又被延遲任務喚起
let streamStartTimer = null;
let streamStartRetryTimer = null;

// 主播ID相關 - 使用 livestream-platform.js 中宣告的版本

// 獲取主播ID的函數 - 使用 livestream-platform.js 中的版本
function getBroadcasterId() {
    if (!myBroadcasterId) {
        myBroadcasterId = getBroadcasterIdFromUrl();
    }
    return myBroadcasterId;
}

// 分頁音訊相關變數
let tabAudioStream = null;
let isTabAudioEnabled = false;

// WebSocket 連接
let streamingSocket = null;
window.streamingSocket = null; // 讓其他模組可以透過 window 訪問
let peerConnections = new Map(); // viewerId -> RTCPeerConnection
let peerSessions = new Map(); // viewerId -> LiveConnectionCore.PeerSession
let peerReconnectTimers = new Map();
let peerReconnectAttempts = new Map();
let streamingReconnectTimer = null;
let streamingReconnectAttempts = 0;
let streamAnnouncedSocket = null;
let isPageUnloading = false;
window.peerConnections = peerConnections;

// WebRTC 配置 - 優化視頻編碼兼容性
const constraints = {
    video: {
        width: { ideal: 1280, max: 1920 },
        height: { ideal: 720, max: 1080 },
        frameRate: { ideal: 30, max: 60 },
        facingMode: 'user'
    },
    audio: {
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
        sampleRate: { ideal: 48000 },
        channelCount: { ideal: 2 }
    }
};

// WebRTC 連接配置 - 增強 NAT 穿透和防火牆支援
const rtcConfiguration = {
    iceServers: [
        // 多個 STUN 服務器提供冗餘 - Google 免費服務
        { urls: 'stun:stun.l.google.com:19302' },
        { urls: 'stun:stun1.l.google.com:19302' },
        { urls: 'stun:stun2.l.google.com:19302' },
        { urls: 'stun:stun3.l.google.com:19302' },
        { urls: 'stun:stun4.l.google.com:19302' },
        
        // 其他供應商的 STUN 服務器
        { urls: 'stun:stun.services.mozilla.com' },
        { urls: 'stun:stun.stunprotocol.org:3478' },
        { urls: 'stun:stun.cloudflare.com:3478' },
        { urls: 'stun:stun.nextcloud.com:443' },
        
        // OpenRelay 免費 TURN 服務器 - UDP
        {
            urls: 'turn:openrelay.metered.ca:80',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turn:openrelay.metered.ca:443',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        // OpenRelay 免費 TURN 服務器 - TCP（防火牆友好）
        {
            urls: 'turn:openrelay.metered.ca:443?transport=tcp',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        {
            urls: 'turns:openrelay.metered.ca:443?transport=tcp',
            username: 'openrelayproject',
            credential: 'openrelayproject'
        },
        
        // OpenRelay credentials are public shared demo credentials, not private TURN credentials.
    ],
    iceCandidatePoolSize: 32,           // 更大的候選池以處理複雜網路
    bundlePolicy: 'max-bundle',         // 最大化束結策略減少延遲
    rtcpMuxPolicy: 'require',           // 要求 RTCP 復用節省埠口
    iceTransportPolicy: 'all',          // 允許所有傳輸類型（UDP/TCP）
    
    // 額外的企業級配置
    enableDtlsSrtp: true,               // 啟用 DTLS-SRTP 加密
    
    // 針對嚴格 NAT 環境的優化
    sdpSemantics: 'unified-plan',       // 使用統一計劃 SDP
    
    // ICE 連接參數優化
    iceCheckingTimeout: 5000,           // ICE 檢查超時 5 秒
    iceDisconnectedTimeout: 20000,      // ICE 斷線超時 20 秒
    iceFailedTimeout: 30000,            // ICE 失敗超時 30 秒
    iceRestartTimeout: 20000,           // ICE 重啟超時 20 秒
    
    // 強制使用 IPv4（避免 IPv6 問題）
    iceTransportPolicy: 'all',
    iceCandidatePoolSize: 32
};

// 統一初始化函數
async function initializeBroadcaster() {
    console.log('🚀 開始初始化主播端...');
    updateAudioControlUI();
    updateVideoControlUI();
    updateScreenControlUI();
    updateTabAudioControlUI();
    
    // 等待 DOM 完全載入
    if (document.readyState !== 'complete') {
        console.log('⏳ 等待 DOM 完全載入...');
        await new Promise(resolve => {
            if (document.readyState === 'complete') {
                resolve();
            } else {
                window.addEventListener('load', resolve, { once: true });
            }
        });
    }
    
    // 先行初始化設備列表，避免下拉選單停留在「載入中...」
    await initializeDeviceSelectors();
    
    // 首先載入用戶資料
    if (typeof loadCurrentUser === 'function') {
        const userLoaded = await loadCurrentUser();
        console.log('🔍 [DEBUG] loadCurrentUser 結果:', userLoaded);
        
        // 如果用戶未登入，停止初始化
        if (!userLoaded) {
            console.log('❌ 用戶未登入，停止初始化直播功能');
            return;
        }
    }
    
    // 檢查用戶是否已登入
    console.log('🔍 [DEBUG] 檢查 currentUser:', currentUser);
    if (!currentUser || currentUser.isGuest) {
        console.log('❌ 尚未選擇主持人身份，停止初始化直播功能');
        return;
    }
    
    console.log('✅ 用戶已登入，繼續初始化直播功能');

    if (!myBroadcasterId) {
        myBroadcasterId = getBroadcasterIdFromUrl();
        console.log('✅ 主播ID已初始化:', myBroadcasterId);
    }
    window.myBroadcasterId = myBroadcasterId;

    // 再次刷新裝置列表（確保權限授權後取得完整標籤）
    await initializeDeviceSelectors(true);
    simulateInitialActivity();
    
    // 初始化標題輸入
    const titleInput = document.getElementById('streamTitleInput');
    if (titleInput && typeof currentStreamTitle !== 'undefined') {
        titleInput.value = currentStreamTitle;
    }
    
    // 統一建立 WebSocket 連接（替代多個連接）
    console.log('🔍 [DEBUG] 準備調用 connectToStreamingServer');
    connectToStreamingServer();

    // 先綁定聊天控制項，不必等待 WebSocket 連線完成。
    if (!window.chatSystem) {
        initializeChat();
    }
    
    // 🎵 初始化分頁音訊重連管理器
    setTimeout(() => {
        if (window.tabAudioReconnectManager && streamingSocket) {
            window.tabAudioReconnectManager.initialize(streamingSocket, myBroadcasterId || 'unknown');
            console.log('✅ 分頁音訊重連管理器已初始化');
        }
    }, 1000);
    
    // 延遲視頻編碼優化
    setTimeout(() => {
        optimizeVideoEncodingForCompatibility();
    }, 3000);
    
    // 載入其他主播列表
    setTimeout(() => {
        if (typeof loadOtherBroadcasters === 'function') {
            loadOtherBroadcasters();
        }
    }, 4000);
    
    // 主持人進入後自動建立直播
    setTimeout(async () => {
        console.log('🔄 自動初始化並開始直播...');
        await startStream();
    }, 1000);
    
    console.log('✅ 主播端初始化完成');
}

// 主初始化
document.addEventListener('DOMContentLoaded', initializeBroadcaster);

// 檢查音訊輸出端支援
function checkAudioOutputSupport() {
    const localVideo = document.getElementById('localVideo');
    if (!localVideo.setSinkId) {
        addMessage('系統', '⚠️ 您的瀏覽器不支援音訊輸出端切換功能，將使用預設輸出端');
        console.warn('瀏覽器不支援 setSinkId API');
        return false;
    }
    
    // 檢查是否支援音訊輸出端列舉
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices) {
        addMessage('系統', '⚠️ 您的瀏覽器不支援裝置列舉功能');
        console.warn('瀏覽器不支援 enumerateDevices API');
        return false;
    }
    
    console.log('音訊輸出端功能支援正常');
    return true;
}

// 載入可用裝置
async function loadDevices(forceRefresh = false) {
    console.log('🔍 [loadDevices] 開始載入裝置...', { forceRefresh });

    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
        console.error('❌ 瀏覽器不支援裝置列舉');
        return;
    }

    // 驗證 DOM 元素存在
    const cameraSelect = document.getElementById('cameraSelect');
    const microphoneSelect = document.getElementById('microphoneSelect');
    const audioOutputSelect = document.getElementById('audioOutputSelect');
    
    console.log('🔍 [loadDevices] DOM 元素檢查:', {
        cameraSelect: !!cameraSelect,
        microphoneSelect: !!microphoneSelect,
        audioOutputSelect: !!audioOutputSelect
    });

    if (!cameraSelect || !microphoneSelect || !audioOutputSelect) {
        console.error('❌ 設備選擇器元素不存在，延遲 500ms 後重試...');
        setTimeout(() => loadDevices(forceRefresh), 500);
        return;
    }

    try {
        let devices = await navigator.mediaDevices.enumerateDevices();
        console.log(`📋 初始裝置列表 (${devices.length} 個):`, devices.map(d => ({
            kind: d.kind,
            label: d.label || '(無標籤)',
            deviceId: d.deviceId
        })));

        let hasLabels = devices.some(device => !!device.label);
        console.log('🏷️ 裝置標籤狀態:', hasLabels ? '已有標籤' : '無標籤');

        const shouldAttemptPermission = (!hasLabels && !window.__deviceLabelAttempted) || (forceRefresh && !hasLabels);
        if (shouldAttemptPermission && typeof navigator.mediaDevices.getUserMedia === 'function') {
            console.log('🔐 嘗試請求裝置權限以獲取標籤...');
            try {
                window.__deviceLabelAttempted = true;
                const tempStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
                console.log('✅ 權限請求成功，停止臨時流');
                tempStream.getTracks().forEach(track => track.stop());
                devices = await navigator.mediaDevices.enumerateDevices();
                hasLabels = devices.some(device => !!device.label);
                console.log(`📋 重新列舉裝置 (${devices.length} 個):`, devices.map(d => ({
                    kind: d.kind,
                    label: d.label || '(無標籤)',
                    deviceId: d.deviceId
                })));
            } catch (permError) {
                console.warn('⚠️ 無法預先取得裝置權限:', permError);
            }
        }

        const cameras = devices.filter(device => device.kind === 'videoinput');
        const microphones = devices.filter(device => device.kind === 'audioinput');
        const audioOutputs = devices
            .filter(device => device.kind === 'audiooutput')
            .map(device => ({ deviceId: device.deviceId || 'default', label: device.label }));

        console.log('📊 裝置統計:', {
            cameras: cameras.length,
            microphones: microphones.length,
            audioOutputs: audioOutputs.length
        });

        if (!audioOutputs.some(output => output.deviceId === 'default')) {
            audioOutputs.unshift({ deviceId: 'default', label: '預設音訊輸出端' });
            console.log('➕ 添加預設音訊輸出端');
        }

        console.log('📝 開始填充設備選擇器...');
        const selectedCamera = populateDeviceSelect(cameraSelect, cameras, 'camera', '攝影機');
        const selectedMicrophone = populateDeviceSelect(microphoneSelect, microphones, 'microphone', '麥克風');

        let selectedOutput = null;
        if (audioOutputSelect) {
            selectedOutput = populateDeviceSelect(audioOutputSelect, audioOutputs, 'audioOutput', '音訊輸出端');
        }

        if (selectedCamera) {
            rememberDeviceSelection('camera', selectedCamera);
        }
        if (selectedMicrophone) {
            rememberDeviceSelection('microphone', selectedMicrophone);
        }
        if (selectedOutput) {
            rememberDeviceSelection('audioOutput', selectedOutput);
            currentAudioOutput = selectedOutput;
        } else if (!currentAudioOutput) {
            currentAudioOutput = 'default';
        }

        window.currentAudioOutput = currentAudioOutput;

        console.log('📊 設備檢測完成:', {
            攝影機: cameras.length,
            麥克風: microphones.length,
            音訊輸出: audioOutputs.length,
            已選擇攝影機: selectedCamera,
            已選擇麥克風: selectedMicrophone,
            已選擇音訊輸出: selectedOutput
        });

        // 在控制台顯示載入的裝置詳情
        console.log('📹 攝影機列表:', cameras.map(c => ({ id: c.deviceId, label: c.label })));
        console.log('🎤 麥克風列表:', microphones.map(m => ({ id: m.deviceId, label: m.label })));
        console.log('🔊 音訊輸出列表:', audioOutputs.map(o => ({ id: o.deviceId, label: o.label })));

        if (!hasLabels && typeof addMessage === 'function') {
            addMessage('系統', '⚠️ 無法取得裝置名稱，可能未授權存取裝置');
        } else if (hasLabels) {
            console.log('✅ 成功取得所有裝置標籤');
        }

    } catch (error) {
        console.error('無法載入裝置列表:', error);
        if (typeof addMessage === 'function') {
            addMessage('系統', '⚠️ 無法檢測音視訊裝置，請檢查瀏覽器權限');
        }
    }
}

async function initializeDeviceSelectors(forceRefresh = false) {
    console.log('🚦 [initializeDeviceSelectors] 執行', { forceRefresh });

    if (!navigator.mediaDevices) {
        console.warn('⚠️ mediaDevices API 不支援，無法初始化設備選擇器');
        return;
    }

    const canRequestPermission = typeof navigator.mediaDevices.getUserMedia === 'function';
    if (canRequestPermission && !window.__devicePermissionRequested) {
        window.__devicePermissionRequested = true;
        try {
            const tempStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
            console.log('✅ (initializeDeviceSelectors) 已取得裝置權限');
            tempStream.getTracks().forEach(track => track.stop());
        } catch (err) {
            console.warn('⚠️ (initializeDeviceSelectors) 無法預先取得裝置權限:', err);
        }
    }

    await loadDevices(forceRefresh);

    if (!window.__deviceChangeListenerRegistered) {
        const handleDeviceChange = () => initializeDeviceSelectors(true);
        if (typeof navigator.mediaDevices.addEventListener === 'function') {
            navigator.mediaDevices.addEventListener('devicechange', handleDeviceChange);
        } else {
            navigator.mediaDevices.ondevicechange = handleDeviceChange;
        }
        window.__deviceChangeListenerRegistered = true;
        console.log('🔄 已註冊裝置變更監聽器');
    }

    checkAudioOutputSupport();
}

// ===== 來源共用工具 =====
function getLiveTrack(stream, kind) {
    if (!stream) return null;
    return stream.getTracks().find(track => track.kind === kind && track.readyState === 'live') || null;
}

function stopMediaStream(stream) {
    if (stream) {
        stream.getTracks().forEach(track => track.stop());
    }
}

// ===== 音訊混音 =====
const AUDIO_SOURCE_GAINS = { mic: 1.0, screen: 1.0, tab: 0.8, cohost: 1.0 };
let audioMixer = null;

// 取得混音器(第一次呼叫時建立)。整場直播只有一個混音器與兩條固定的輸出軌道，
// 聲音來源只會改變「接進來的東西」，不會改變送出去的軌道。
//   給觀眾     ：自己的麥克風 + 螢幕 + 分頁聲音 + 對方主播的聲音
//   給對方主播 ：自己的麥克風 + 螢幕 + 分頁聲音 (不含對方的聲音，否則對方會聽到自己的回音)
function getAudioMixer() {
    if (!audioMixer) {
        const AudioContext = window.AudioContext || window.webkitAudioContext;
        const context = new AudioContext();
        audioMixer = {
            context,
            viewerOutput: context.createMediaStreamDestination(),
            cohostOutput: context.createMediaStreamDestination(),
            inputs: new Map() // 來源名稱 -> { track, source, gain }
        };
        // 瀏覽器可能要求使用者先與頁面互動才允許 AudioContext 運作
        document.addEventListener('click', resumeAudioMixer);
    }
    return audioMixer;
}

function resumeAudioMixer() {
    if (audioMixer && audioMixer.context.state === 'suspended') {
        audioMixer.context.resume().catch(error => console.warn('AudioContext 尚無法啟動:', error));
    }
}

// 讓混音器的輸入與各聲音來源的現況一致，並回傳兩條固定的輸出軌道
function getMixedAudioTracks() {
    const mixer = getAudioMixer();
    resumeAudioMixer();

    const tracks = {
        mic: getLiveTrack(currentMicStream, 'audio'),
        screen: getLiveTrack(currentScreenStream, 'audio'),
        tab: getLiveTrack(tabAudioStream, 'audio'),
        cohost: getLiveTrack(cohostRemoteMediaStream, 'audio')
    };

    for (const [name, track] of Object.entries(tracks)) {
        const current = mixer.inputs.get(name);
        if ((current ? current.track : null) === track) {
            continue;
        }
        if (current) {
            current.source.disconnect();
            current.gain.disconnect();
            mixer.inputs.delete(name);
        }
        if (track) {
            const source = mixer.context.createMediaStreamSource(new MediaStream([track]));
            const gain = mixer.context.createGain();
            gain.gain.value = AUDIO_SOURCE_GAINS[name];
            source.connect(gain).connect(mixer.viewerOutput);
            if (name !== 'cohost') {
                gain.connect(mixer.cohostOutput);
            }
            mixer.inputs.set(name, { track, source, gain });
        }
    }

    return {
        viewer: mixer.viewerOutput.stream.getAudioTracks()[0],
        cohost: mixer.cohostOutput.stream.getAudioTracks()[0]
    };
}

const CAMERA_PIP_ONLY_EFFECTS = new Set(['bright', 'wrinkle']);

function getEffectiveCameraVideoTrack() {
    const track = processedCameraTrack && processedCameraTrack.readyState === 'live'
        ? processedCameraTrack
        : getLiveTrack(currentCameraStream, 'video');
    if (track) {
        track.enabled = isVideoEnabled;
    }
    return track;
}

function clearCameraEffectState({ stopProcessor = false } = {}) {
    if (processedCameraStream) {
        processedCameraStream.getTracks().forEach(track => track.stop());
    }
    processedCameraStream = null;
    processedCameraTrack = null;
    cameraEffectType = 'none';
    baseCameraStream = null;

    if (stopProcessor && typeof window !== 'undefined' && window.videoEffectsProcessor) {
        window.videoEffectsProcessor.stopProcessing();
        window.videoEffectsProcessor.setEffect('none');
    }
}

// 目前應該送出的軌道，由四個來源的狀態推導而來(沒有的來源為 null)
function getOutputTracks() {
    return {
        audio: getMixedAudioTracks().viewer,
        camera: isVideoEnabled ? getEffectiveCameraVideoTrack() : null,
        screen: getLiveTrack(currentScreenStream, 'video'),
        'cohost-camera': getCohostVideoTrack('cohost-camera'),
        'cohost-screen': getCohostVideoTrack('cohost-screen')
    };
}

// 取得對方主播目前啟用中的鏡頭或螢幕軌道
function getCohostVideoTrack(role) {
    if (!cohostRemoteMediaStream) return null;
    return cohostRemoteMediaStream.getVideoTracks().find(track =>
        track.readyState === 'live' && cohostRemoteVideoTrackRoleById.get(track.id) === role
    ) || null;
}

// 四個來源有任何變動後，唯一的同步入口：本地預覽、雙主播與所有觀眾。
// 同步會依序執行；執行期間又有變動時，完成後會再以最新狀態同步一次。
let outputSyncRequested = false;
let outputSyncPromise = null;

function updateLocalStreamComposition() {
    outputSyncRequested = true;
    if (!outputSyncPromise) {
        outputSyncPromise = runOutputSync().finally(() => {
            outputSyncPromise = null;
        });
    }
    return outputSyncPromise;
}

async function runOutputSync() {
    while (outputSyncRequested) {
        outputSyncRequested = false;

        const tracks = getOutputTracks();
        localStream = new MediaStream([
            tracks.screen,
            tracks.camera,
            tracks['cohost-screen'],
            tracks['cohost-camera'],
            tracks.audio
        ].filter(Boolean));
        window.localStream = localStream;

        updateLocalPreviewUI();
        await updateCohostPeerConnectionTracks();
        await updateAllPeerConnections();
    }
}

// ===== 固定媒體通道 =====
// 每條 WebRTC 連線在建立時就為每個來源保留一個通道，之後切換來源只需更換該通道的
// 軌道(replaceTrack)，不必重新協商，也不會動到其他來源的通道。
const VIEWER_SLOTS = ['audio', 'camera', 'screen', 'cohost-camera', 'cohost-screen'];
const COHOST_SLOTS = ['audio', 'cohost-camera', 'cohost-screen'];
const mediaSlots = new WeakMap(); // RTCPeerConnection -> Map(通道名稱 -> RTCRtpTransceiver)

function addMediaSlots(peerConnection, slotNames, direction, tracks) {
    const stream = new MediaStream();
    mediaSlots.set(peerConnection, new Map(slotNames.map(name => [
        name,
        peerConnection.addTransceiver(
            tracks[name] || (name === 'audio' ? 'audio' : 'video'),
            { direction, streams: [stream] }
        )
    ])));
}

async function syncMediaSlots(peerConnection, tracks) {
    for (const [name, transceiver] of mediaSlots.get(peerConnection)) {
        const track = tracks[name] || null;
        if (transceiver.sender.track !== track) {
            await transceiver.sender.replaceTrack(track);
        }
    }
}

// mid -> 通道名稱；沒有畫面的通道標為 inactive，讓對方知道要收起該畫面
function getVideoTrackRoles(peerConnection) {
    const roles = {};
    for (const [name, transceiver] of mediaSlots.get(peerConnection) || []) {
        if (name !== 'audio' && transceiver.mid !== null) {
            roles[transceiver.mid] = transceiver.sender.track ? name : 'inactive';
        }
    }
    return roles;
}

// 更新本地預覽 UI
function updateLocalPreviewUI() {
    const localVideo = document.getElementById('localVideo');
    const placeholder = document.getElementById('previewPlaceholder');
    
    if (!localVideo) return;
    
    const localScreenTrack = getLiveTrack(currentScreenStream, 'video');
    const localCameraTrack = isVideoEnabled ? getEffectiveCameraVideoTrack() : null;
    const mainTrack = localScreenTrack || localCameraTrack;
    const cohostScreenTrack = getCohostVideoTrack('cohost-screen');
    const cohostCameraTrack = getCohostVideoTrack('cohost-camera');
    const cohostTrack = cohostScreenTrack || cohostCameraTrack;
    const cohostAudioTracks = cohostRemoteMediaStream
        ? cohostRemoteMediaStream.getAudioTracks().filter(track => track.readyState === 'live')
        : [];
    // 對方關閉鏡頭時仍保留面板，才聽得到對方聲音、也才能掛斷
    const cohostConnected = Boolean(cohostTrack) || cohostAudioTracks.length > 0;
    if (!mainTrack) {
        localVideo.srcObject = null;
        localVideo.style.display = 'none';
        if (placeholder) placeholder.style.display = 'flex';
        const pipVideo = document.getElementById('localPipVideo');
        const pipWrapper = document.getElementById('localPipWrapper');
        if (pipVideo) {
            pipVideo.srcObject = null;
            pipVideo.style.display = 'none';
        }
        if (pipWrapper) pipWrapper.style.display = 'none';
    } else {
        const mainStream = new MediaStream([mainTrack]);
        if (localVideo.srcObject?.getVideoTracks()[0]?.id !== mainTrack.id) {
            localVideo.srcObject = mainStream;
        }

        localVideo.style.display = 'block';
        if (placeholder) placeholder.style.display = 'none';
    }

    const cohostVideo = document.getElementById('cohostVideo');
    const cohostPanel = document.getElementById('cohostVideoPanel');
    const cohostPipVideo = document.getElementById('cohostPipVideo');
    const cohostPipWrapper = document.getElementById('cohostPipWrapper');
    if (cohostVideo && cohostPanel) {
        if (cohostConnected) {
            const cohostPreviewTracks = [cohostTrack, ...cohostAudioTracks].filter(Boolean);
            const currentTrackIds = cohostVideo.srcObject?.getTracks().map(track => track.id) || [];
            const nextTrackIds = cohostPreviewTracks.map(track => track.id);
            if (currentTrackIds.length !== nextTrackIds.length ||
                nextTrackIds.some((trackId, index) => trackId !== currentTrackIds[index])) {
                cohostVideo.srcObject = new MediaStream(cohostPreviewTracks);
            }
            cohostPanel.style.display = 'block';
        } else {
            cohostVideo.srcObject = null;
            cohostPanel.style.display = 'none';
        }
    }

    if (cohostPipVideo && cohostPipWrapper) {
        if (cohostScreenTrack && cohostCameraTrack) {
            if (cohostPipVideo.srcObject?.getVideoTracks()[0]?.id !== cohostCameraTrack.id) {
                cohostPipVideo.srcObject = new MediaStream([cohostCameraTrack]);
            }
            cohostPipWrapper.style.display = 'block';
        } else {
            cohostPipVideo.srcObject = null;
            cohostPipWrapper.style.display = 'none';
        }
    }

    const videoContainer = localVideo.parentElement;
    if (videoContainer) {
        videoContainer.classList.toggle('cohost-active', cohostConnected);
    }

    // 分享螢幕時，即使正在雙主播連線也保留本機攝影機畫中畫
    let pipVideo = document.getElementById('localPipVideo');
    let pipWrapper = document.getElementById('localPipWrapper');
    
    if (localScreenTrack && localCameraTrack) {
        // 顯示畫中畫
        const pipTrack = localCameraTrack;
        const hostContainer = localVideo.parentElement;

        if (!pipWrapper) {
            pipWrapper = document.createElement('div');
            pipWrapper.id = 'localPipWrapper';
        }

        // 樣式設定 (與觀眾端一致並提供覆蓋層定位)
        pipWrapper.style.position = 'absolute';
        pipWrapper.style.bottom = '40px';
        pipWrapper.style.right = '20px';
        pipWrapper.style.width = '30%';
        pipWrapper.style.maxWidth = '400px';
        pipWrapper.style.borderRadius = '12px';
        pipWrapper.style.boxShadow = '0 8px 24px rgba(0,0,0,0.5)';
        pipWrapper.style.zIndex = '100';
        pipWrapper.style.border = '2px solid rgba(255, 255, 255, 0.8)';
        pipWrapper.style.transition = 'all 0.3s ease';
        pipWrapper.style.backgroundColor = 'black';
        pipWrapper.style.overflow = 'visible';

        if (window.getComputedStyle(hostContainer).position === 'static') {
            hostContainer.style.position = 'relative';
        }
        if (pipWrapper.parentElement !== hostContainer) {
            hostContainer.appendChild(pipWrapper);
        }

        if (!pipVideo) {
            pipVideo = document.createElement('video');
            pipVideo.id = 'localPipVideo';
            pipVideo.autoplay = true;
            pipVideo.playsInline = true;
            pipVideo.muted = true;
            pipVideo.style.width = '100%';
            pipVideo.style.height = 'auto';
            pipVideo.style.display = 'block';
            pipVideo.style.borderRadius = '12px';
        }

        if (pipVideo.parentElement !== pipWrapper) {
            pipWrapper.appendChild(pipVideo);
        }
        
        pipVideo.srcObject = new MediaStream([pipTrack]);
        pipVideo.style.display = 'block';
        pipWrapper.style.display = 'block';
    } else {
        // 隱藏畫中畫
        if (pipVideo) {
            pipVideo.style.display = 'none';
            pipVideo.srcObject = null;
        }
        if (pipWrapper) {
            pipWrapper.style.display = 'none';
        }
    }
}

// 擷取攝影機。只會動到攝影機，不影響麥克風、螢幕與分頁聲音。
let cameraCaptureId = 0;

async function captureCamera() {
    const captureId = ++cameraCaptureId;
    clearCameraEffectState({ stopProcessor: true });
    stopMediaStream(currentCameraStream);
    currentCameraStream = null;

    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            video: getConstraints().video,
            audio: false
        });
    } catch (error) {
        if (captureId !== cameraCaptureId) return; // 已有較新的擷取要求
        throw error;
    }
    if (captureId !== cameraCaptureId) {
        stopMediaStream(stream);
        return;
    }

    currentCameraStream = stream;
    const track = stream.getVideoTracks()[0];
    track.enabled = isVideoEnabled;
    track.addEventListener('ended', () => {
        if (currentCameraStream !== stream) return;
        currentCameraStream = null;
        isVideoEnabled = false;
        updateVideoControlUI();
        addMessage('系統', '⚠️ 攝影機已中斷');
        updateLocalStreamComposition();
    }, { once: true });
}

// 擷取麥克風。只會動到麥克風，不影響攝影機、螢幕與分頁聲音。
let microphoneCaptureId = 0;

async function captureMicrophone() {
    const captureId = ++microphoneCaptureId;

    let stream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({
            video: false,
            audio: getConstraints().audio
        });
    } catch (error) {
        if (captureId !== microphoneCaptureId) return; // 已有較新的擷取要求
        throw error;
    }
    if (captureId !== microphoneCaptureId) {
        stopMediaStream(stream);
        return;
    }

    stopMediaStream(currentMicStream);
    currentMicStream = stream;
    const track = stream.getAudioTracks()[0];
    track.enabled = isAudioEnabled;
    track.addEventListener('ended', () => {
        if (currentMicStream !== stream) return;
        currentMicStream = null;
        isAudioEnabled = false;
        updateAudioControlUI();
        addMessage('系統', '⚠️ 麥克風已中斷');
        updateLocalStreamComposition();
    }, { once: true });
}

// 初始化串流 (開播前設定)：攝影機與麥克風各自擷取，其中一個失敗不影響另一個
async function initializeStream() {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== 'function') {
        addMessage('系統', '❌ 此瀏覽器不支援攝影機與麥克風擷取');
        return;
    }

    if (!getLiveTrack(currentCameraStream, 'video')) {
        try {
            await captureCamera();
        } catch (error) {
            console.error('攝影機擷取失敗:', error);
            addMessage('系統', `❌ 無法存取攝影機: ${error.name} - ${error.message}`);
        }
    }

    if (!getLiveTrack(currentMicStream, 'audio')) {
        try {
            await captureMicrophone();
        } catch (error) {
            console.error('麥克風擷取失敗:', error);
            addMessage('系統', `❌ 無法存取麥克風: ${error.name} - ${error.message}`);
        }
    }

    await updateLocalStreamComposition();
}

// 開始直播
async function startStream() {
    if (isStreaming || isStartingStream) {
        return;
    }

    // 檢查用戶是否已登入
    if (!currentUser || currentUser.isGuest) {
        console.log('❌ 尚未選擇主持人身份，無法開始直播');
        addMessage('系統', '❌ 請先輸入名稱並選擇主持人');
        return;
    }
    
    isStartingStream = true;
    try {
        // 開播時預設開啟攝影機；沒有攝影機時仍可開播，再分享麥克風、螢幕或分頁聲音
        await initializeStream();
        isVideoEnabled = Boolean(getLiveTrack(currentCameraStream, 'video'));
        updateVideoControlUI();
        await updateLocalStreamComposition();
        if (!isVideoEnabled) {
            addMessage('系統', '⚠️ 沒有可用的攝影機，觀眾暫時看不到畫面，可改用螢幕分享');
        }

        console.log('直播流已啟動，YouTube音訊將通過系統音效混入');

        // 設置音訊輸出端（如果已選擇）
        const localVideo = document.getElementById('localVideo');
        if (currentAudioOutput && currentAudioOutput !== 'default') {
            try {
                if (localVideo.setSinkId) {
                    await localVideo.setSinkId(currentAudioOutput);
                    console.log('已設置音訊輸出端:', currentAudioOutput);
                    
                    // 獲取裝置名稱並顯示
                    const devices = await navigator.mediaDevices.enumerateDevices();
                    const selectedDevice = devices.find(device => 
                        device.kind === 'audiooutput' && device.deviceId === currentAudioOutput
                    );
                    const deviceName = selectedDevice ? selectedDevice.label : '預設音訊輸出端';
                    addMessage('系統', `🔊 音訊輸出端已設置為: ${deviceName}`);
                    
                    // 確保音訊播放
                    try {
                        if (localVideo.srcObject) await localVideo.play();
                        console.log('音訊已開始播放');
                    } catch (playError) {
                        console.warn('自動播放失敗:', playError);
                        addMessage('系統', '⚠️ 請點擊視訊畫面以開始播放音訊');
                    }
                }
            } catch (error) {
                console.warn('設置音訊輸出端失敗:', error);
                addMessage('系統', '⚠️ 音訊輸出端設置失敗，使用預設輸出端');
            }
        } else {
            // addMessage('系統', '🔊 使用預設音訊輸出端');
            
            // 確保音訊播放
            try {
                if (localVideo.srcObject) await localVideo.play();
                console.log('音訊已開始播放');
            } catch (playError) {
                console.warn('自動播放失敗:', playError);
                addMessage('系統', '⚠️ 請點擊視訊畫面以開始播放音訊');
            }
        }

        // 更新 UI 狀態
        isStreaming = true;
        window.isStreaming = isStreaming; // 確保全局可訪問
        window.localStream = localStream; // 確保全局可訪問
        updateStreamStatus(true);
        startStreamTimer();
        // simulateViewers();

        addMessage('系統', '🎉 直播已開始！觀眾可以看到你的畫面了');

        // 模擬數據傳輸
        simulateDataTransfer();
        
        // 確保 WebSocket 連接已建立（通常已在頁面載入時建立）
        if (!streamingSocket || streamingSocket.readyState !== WebSocket.OPEN) {
            connectToStreamingServer();
        }
        
        // 等待 WebSocket 連接建立後通知服務器直播已開始
        streamStartTimer = setTimeout(() => {
                // 若已停止直播，則不再送出任何開始訊息
                if (!isStreaming) {
                    console.log('� 已停止直播，取消延遲的 stream_start 動作');
                    return;
                }
            console.log('�🔍 [DEBUG] 檢查 streamingSocket 狀態:', streamingSocket ? streamingSocket.readyState : 'undefined');
            
            if (streamingSocket && streamingSocket.readyState === WebSocket.OPEN) {
                // 獲取直播標題
                const titleInput = document.getElementById('streamTitleInput');
                const streamTitle = titleInput ? titleInput.value.trim() : '';
                const finalTitle = streamTitle || '精彩直播中';
                
                // 確保主播端的標題顯示也更新
                if (titleInput && !streamTitle) {
                    titleInput.value = finalTitle;
                }
                
                // 更新主播端標題顯示
                updateStreamTitle();
                
                console.log('發送直播開始事件，標題:', finalTitle);
                
                // 通知服務器直播開始，並請求已在線觀眾列表
                streamingSocket.send(JSON.stringify({
                    type: 'stream_start',
                    broadcasterId: getBroadcasterId(), // 添加主播ID
                    title: finalTitle,
                    message: '主播已開始直播',
                    timestamp: Date.now(),
                    requestViewers: true // 請求當前在線觀眾列表
                }));
                
                addMessage('系統', `標題: ${finalTitle}`);
                // addMessage('系統', '🔄 正在為現有觀眾建立連接...');
            } else {
                console.warn('⚠️ streamingSocket 未連接，嘗試重新連接');
                connectToStreamingServer();
                
                // 延遲重試發送 stream_start
                streamStartRetryTimer = setTimeout(() => {
                    // 若已停止直播，則不再重試
                    if (!isStreaming) {
                        console.log('🛑 已停止直播，取消重試的 stream_start 動作');
                        return;
                    }
                    if (streamingSocket && streamingSocket.readyState === WebSocket.OPEN) {
                        const titleInput = document.getElementById('streamTitleInput');
                        const streamTitle = titleInput ? titleInput.value.trim() : '';
                        const finalTitle = streamTitle || '精彩直播中';
                        
                        streamingSocket.send(JSON.stringify({
                            type: 'stream_start',
                            broadcasterId: getBroadcasterId(), // 添加主播ID
                            title: finalTitle,
                            message: '主播已開始直播',
                            timestamp: Date.now(),
                            requestViewers: true
                        }));
                        
                        console.log('✅ 重連後成功發送 stream_start');
                        addMessage('系統', `🔄 直播已開始，標題: ${finalTitle}`);
                    } else {
                        console.error('❌ 重連失敗，無法發送 stream_start');
                        addMessage('系統', '❌ 無法通知服務器直播開始，請檢查網路連接');
                    }
                }, 3000);
            }
        }, 1000);

    } catch (error) {
        console.error('無法啟動直播:', error);
        
        let errorMessage = '無法啟動直播: ';
        if (error.name === 'NotAllowedError') {
            errorMessage += '請允許存取攝影機和麥克風權限';
        } else if (error.name === 'NotFoundError') {
            errorMessage += '找不到攝影機或麥克風裝置';
        } else {
            errorMessage += error.message;
        }
        
        addMessage('系統', '❌ ' + errorMessage);
        
        // 顯示權限請求提示
        showPermissionRequest();
    } finally {
        isStartingStream = false;
    }
}

// 獲取約束條件
function getConstraints() {
    const quality = getQualitySettings(currentQuality);
    const cameraSelectEl = document.getElementById('cameraSelect');
    const microphoneSelectEl = document.getElementById('microphoneSelect');
    const selectedCameraId = cameraSelectEl ? cameraSelectEl.value : getStoredDeviceId('camera');
    const selectedMicrophoneId = microphoneSelectEl ? microphoneSelectEl.value : getStoredDeviceId('microphone');
    return {
        video: {
            ...quality,
            facingMode: currentFacingMode,
            deviceId: selectedCameraId || undefined
        },
        audio: {
            echoCancellation: true,
            noiseSuppression: true,
            autoGainControl: true,
            deviceId: selectedMicrophoneId || undefined
        }
    };
}

// 獲取畫質設定
function getQualitySettings(quality) {
    const settings = {
        '480': { width: { ideal: 854 }, height: { ideal: 480 } },
        '720': { width: { ideal: 1280 }, height: { ideal: 720 } },
        '1080': { width: { ideal: 1920 }, height: { ideal: 1080 } }
    };
    return settings[quality] || settings['720'];
}

// 切換視訊 (控制 PiP 攝影機)
async function toggleVideo() {
    isVideoEnabled = !isVideoEnabled;
    updateVideoControlUI();

    if (isVideoEnabled && !getLiveTrack(currentCameraStream, 'video')) {
        try {
            await captureCamera();
        } catch (error) {
            console.error('攝影機擷取失敗:', error);
            isVideoEnabled = false;
            updateVideoControlUI();
            addMessage('系統', `❌ 無法存取攝影機: ${error.name} - ${error.message}`);
            return;
        }
    }

    addMessage('系統', isVideoEnabled ? '📹 攝影機已開啟' : '📹 攝影機已關閉');
    await updateLocalStreamComposition();
}

// 切換音訊
async function toggleAudio() {
    isAudioEnabled = !isAudioEnabled;
    updateAudioControlUI();

    if (isAudioEnabled && !getLiveTrack(currentMicStream, 'audio')) {
        try {
            await captureMicrophone();
        } catch (error) {
            console.error('麥克風擷取失敗:', error);
            isAudioEnabled = false;
            updateAudioControlUI();
            addMessage('系統', `❌ 無法存取麥克風: ${error.name} - ${error.message}`);
            return;
        }
    }

    // 只靜音麥克風本身；螢幕與分頁的聲音不受影響
    const micTrack = getLiveTrack(currentMicStream, 'audio');
    if (micTrack) {
        micTrack.enabled = isAudioEnabled;
    }

    addMessage('系統', isAudioEnabled ? '🎤 麥克風已開啟' : '🎤 麥克風已關閉');
    await updateLocalStreamComposition();
}

// 切換鏡頭
async function switchCamera() {
    currentFacingMode = currentFacingMode === 'user' ? 'environment' : 'user';
    try {
        await captureCamera();
        const cameraType = currentFacingMode === 'user' ? '前鏡頭' : '後鏡頭';
        addMessage('系統', `🔄 已切換到${cameraType}`);
    } catch (error) {
        console.error('切換鏡頭失敗:', error);
        isVideoEnabled = false;
        updateVideoControlUI();
        addMessage('系統', '❌ 鏡頭切換失敗');
    }
    await updateLocalStreamComposition();
}

// 全局變數用於合成串流
let compositeCanvas = null;
let compositeCtx = null;
let compositeAnimationId = null;
let hiddenScreenVideo = null;
let hiddenCameraVideo = null;
let lastDrawTime = 0;
const TARGET_FPS = 30; // 限制為 30 FPS 以提升效能
const FRAME_INTERVAL = 1000 / TARGET_FPS;

// 啟動合成串流（螢幕分享 + 攝影機）
function startCompositeStream(screenStream, cameraStream) {
    return new Promise((resolve) => {
        compositeCanvas = document.createElement('canvas');
        // 優化：關閉 alpha 通道以提升效能
        compositeCtx = compositeCanvas.getContext('2d', { alpha: false });
        
        hiddenScreenVideo = document.createElement('video');
        hiddenScreenVideo.srcObject = screenStream;
        hiddenScreenVideo.muted = true;
        hiddenScreenVideo.play();

        hiddenCameraVideo = document.createElement('video');
        hiddenCameraVideo.srcObject = cameraStream;
        hiddenCameraVideo.muted = true;
        hiddenCameraVideo.play();

        hiddenScreenVideo.onloadedmetadata = () => {
            // 優化：限制最大解析度為 1080p，避免 4K 螢幕導致效能問題
            const MAX_WIDTH = 1920;
            let width = hiddenScreenVideo.videoWidth;
            let height = hiddenScreenVideo.videoHeight;
            
            if (width > MAX_WIDTH) {
                const scale = MAX_WIDTH / width;
                width = MAX_WIDTH;
                height = Math.round(hiddenScreenVideo.videoHeight * scale);
            }
            
            compositeCanvas.width = width;
            compositeCanvas.height = height;
            
            drawComposite();
            
            // 優化：設定 captureStream 的 FPS
            const compositeStream = compositeCanvas.captureStream(TARGET_FPS);
            resolve(compositeStream);
        };
    });
}

// 繪製合成畫面
function drawComposite(timestamp) {
    if (!compositeCtx || !hiddenScreenVideo || !hiddenCameraVideo) return;

    compositeAnimationId = requestAnimationFrame(drawComposite);

    // 優化：控制幀率
    if (timestamp - lastDrawTime < FRAME_INTERVAL) return;
    lastDrawTime = timestamp;

    // 繪製螢幕畫面（全螢幕）
    compositeCtx.drawImage(hiddenScreenVideo, 0, 0, compositeCanvas.width, compositeCanvas.height);

    // 繪製攝影機畫面（右下角）
    // 計算攝影機畫面大小（寬度為畫布的 20%）
    const camWidth = compositeCanvas.width * 0.4;
    const camAspectRatio = hiddenCameraVideo.videoWidth / hiddenCameraVideo.videoHeight;
    const camHeight = camWidth / (camAspectRatio || (16/9));
    const padding = 20;

    // 繪製邊框
    compositeCtx.strokeStyle = '#ffffff';
    compositeCtx.lineWidth = 2;
    compositeCtx.strokeRect(
        compositeCanvas.width - camWidth - padding, 
        compositeCanvas.height - camHeight - padding, 
        camWidth, camHeight
    );

    // 繪製攝影機影像
    compositeCtx.drawImage(hiddenCameraVideo, 
        compositeCanvas.width - camWidth - padding, 
        compositeCanvas.height - camHeight - padding, 
        camWidth, camHeight
    );
}

// 停止合成串流
function stopCompositeStream() {
    if (compositeAnimationId) {
        cancelAnimationFrame(compositeAnimationId);
        compositeAnimationId = null;
    }
    
    if (hiddenScreenVideo) {
        hiddenScreenVideo.pause();
        hiddenScreenVideo.srcObject = null;
        hiddenScreenVideo = null;
    }
    
    if (hiddenCameraVideo) {
        hiddenCameraVideo.pause();
        hiddenCameraVideo.srcObject = null;
        hiddenCameraVideo = null;
    }
    
    compositeCanvas = null;
    compositeCtx = null;
}

// 分享螢幕 (控制主畫面)
const SCREEN_SHARE_CONSTRAINTS = {
    width: { max: 1920, ideal: 1600 },
    height: { max: 1080, ideal: 900 },
    frameRate: { max: 24, ideal: 20 }
};

async function applyScreenShareOptimizations(track) {
    if (!track) {
        return;
    }

    if (typeof track.applyConstraints === 'function') {
        try {
            await track.applyConstraints({
                width: SCREEN_SHARE_CONSTRAINTS.width,
                height: SCREEN_SHARE_CONSTRAINTS.height,
                frameRate: SCREEN_SHARE_CONSTRAINTS.frameRate
            });
            console.log('✅ 已替螢幕分享軌道套用解析度/幀率限制');
        } catch (error) {
            console.warn('⚠️ 螢幕分享 applyConstraints 失敗，使用預設設定', error);
        }
    }

    if ('contentHint' in track) {
        track.contentHint = 'detail';
        console.log('🎯 已將 contentHint 設為 detail 以優化文字/投影片');
    }
}

let isSelectingScreen = false; // 選擇視窗開啟中，避免重複點擊開出第二個

async function shareScreen() {
    // 如果已經在分享，則停止
    if (currentScreenStream) {
        await stopScreenShare();
        return;
    }
    if (isSelectingScreen) {
        return;
    }

    isSelectingScreen = true;
    let screenStream;
    try {
        screenStream = await navigator.mediaDevices.getDisplayMedia({
            video: {
                displaySurface: 'window',
                cursor: 'always',
                width: SCREEN_SHARE_CONSTRAINTS.width,
                height: SCREEN_SHARE_CONSTRAINTS.height,
                frameRate: SCREEN_SHARE_CONSTRAINTS.frameRate
            },
            audio: {
                restrictOwnAudio: true, // 排除本頁播放的聲音(對方主播)，避免對方聽到回音
                echoCancellation: true,
                noiseSuppression: true,
                sampleRate: 48000
            }
        });
    } catch (error) {
        console.error('螢幕分享失敗:', error);
        addMessage('系統', error.name === 'NotAllowedError' ? '🖥️ 已取消螢幕分享' : '❌ 螢幕分享失敗');
        return;
    } finally {
        isSelectingScreen = false;
    }

    currentScreenStream = screenStream;
    isScreenSharing = true;
    window.isScreenSharing = true;
    window.screenShareStream = screenStream;
    updateScreenControlUI();

    // 監聽螢幕分享結束 (例如使用者點擊瀏覽器的停止分享按鈕)
    const screenTrack = screenStream.getVideoTracks()[0];
    screenTrack.addEventListener('ended', () => {
        if (currentScreenStream === screenStream) {
            stopScreenShare();
        }
    }, { once: true });

    await applyScreenShareOptimizations(screenTrack);
    if (currentScreenStream === screenStream) {
        addMessage('系統', '🖥️ 螢幕分享已開始');
    }
    await updateLocalStreamComposition();
}

// 停止螢幕分享的輔助函數
async function stopScreenShare() {
    stopMediaStream(currentScreenStream);
    currentScreenStream = null;
    isScreenSharing = false;
    window.isScreenSharing = false;
    window.screenShareStream = null;
    updateScreenControlUI();
    addMessage('系統', '🖥️ 螢幕分享已結束');
    await updateLocalStreamComposition();
}

// 切換畫質
async function changeQuality() {
    currentQuality = document.getElementById('qualitySelect').value;
    document.getElementById('currentQuality').textContent = currentQuality + 'p';

    // 畫質設定只套用在攝影機；尚未開啟時會在下次擷取時生效
    const cameraTrack = getLiveTrack(currentCameraStream, 'video');
    if (!cameraTrack) {
        return;
    }
    try {
        await cameraTrack.applyConstraints(getQualitySettings(currentQuality));
        addMessage('系統', `📺 攝影機畫質已切換為 ${currentQuality}p`);
    } catch (error) {
        console.error('畫質切換失敗:', error);
        addMessage('系統', '❌ 畫質切換失敗');
    }
}

// 切換視訊裝置
async function switchVideoDevice() {
    const cameraSelect = document.getElementById('cameraSelect');
    if (!cameraSelect) {
        console.warn('找不到攝影機選擇器');
        return;
    }

    rememberDeviceSelection('camera', cameraSelect.value);

    try {
        await captureCamera();
        addMessage('系統', '📹 攝影機已切換');
    } catch (error) {
        console.error('攝影機切換失敗:', error);
        isVideoEnabled = false;
        updateVideoControlUI();
        addMessage('系統', '❌ 攝影機切換失敗');
    }
    await updateLocalStreamComposition();
}

// 檢查當前音訊輸出端狀態
async function checkAudioOutputStatus() {
    try {
        const localVideo = document.getElementById('localVideo');
        
        if (!localVideo.setSinkId) {
            addMessage('系統', '⚠️ 瀏覽器不支援音訊輸出端切換');
            return;
        }
        
        // 獲取當前音訊輸出端
        const currentSinkId = localVideo.sinkId || 'default';
        
        // 獲取所有音訊輸出端
        const devices = await navigator.mediaDevices.enumerateDevices();
        const audioOutputs = devices.filter(device => device.kind === 'audiooutput');
        
        // 找到當前使用的輸出端
        const currentDevice = audioOutputs.find(device => device.deviceId === currentSinkId);
        const deviceName = currentDevice ? currentDevice.label : '預設音訊輸出端';
        
        // 檢查音訊軌道狀態
        const audioTracks = localStream ? localStream.getAudioTracks() : [];
        const enabledTracks = audioTracks.filter(track => track.enabled);
        
        let statusMessage = `🔊 當前音訊輸出端: ${deviceName}\n`;
        statusMessage += `📊 音訊軌道: ${audioTracks.length} 個 (${enabledTracks.length} 個啟用)\n`;
        statusMessage += `▶️ 播放狀態: ${localVideo.paused ? '暫停' : '播放中'}\n`;
        statusMessage += `🔊 音量: ${Math.round(localVideo.volume * 100)}%`;
        
        addMessage('系統', statusMessage);
        
        console.log('音訊輸出端狀態:', {
            sinkId: currentSinkId,
            deviceName: deviceName,
            audioTracks: audioTracks.length,
            enabledTracks: enabledTracks.length,
            paused: localVideo.paused,
            volume: localVideo.volume
        });
        
    } catch (error) {
        console.error('檢查音訊輸出端狀態失敗:', error);
        addMessage('系統', '❌ 檢查音訊輸出端狀態失敗');
    }
}

// 測試音訊輸出端
async function testAudioOutput() {
    try {
        const selectedOutputId = document.getElementById('audioOutputSelect').value;
        const localVideo = document.getElementById('localVideo');
        
        if (!localVideo.setSinkId) {
            addMessage('系統', '⚠️ 您的瀏覽器不支援音訊輸出端切換功能');
            return;
        }

        // 如果正在直播，使用實際的視訊元素測試
        if (isStreaming && localStream) {
            try {
                // 切換到選擇的音訊輸出端
                await localVideo.setSinkId(selectedOutputId);
                
                // 獲取裝置名稱
                const devices = await navigator.mediaDevices.enumerateDevices();
                const selectedDevice = devices.find(device => 
                    device.kind === 'audiooutput' && device.deviceId === selectedOutputId
                );
                const deviceName = selectedDevice ? selectedDevice.label : '預設音訊輸出端';
                
                addMessage('系統', `🔊 正在測試音訊輸出端: ${deviceName}`);
                
                // 確保視訊播放
                if (localVideo.paused) {
                    await localVideo.play();
                }
                
                // 3秒後恢復原來的輸出端
                setTimeout(async () => {
                    if (currentAudioOutput && currentAudioOutput !== 'default') {
                        await localVideo.setSinkId(currentAudioOutput);
                    }
                    addMessage('系統', '🔊 音訊測試完成，已恢復原輸出端');
                }, 3000);
                
            } catch (error) {
                console.error('音訊測試失敗:', error);
                addMessage('系統', '❌ 音訊測試失敗: ' + error.message);
            }
        } else {
            // 如果沒有直播，創建測試音訊
            const audioContext = new (window.AudioContext || window.webkitAudioContext)();
            const oscillator = audioContext.createOscillator();
            const gainNode = audioContext.createGain();
            
            oscillator.connect(gainNode);
            gainNode.connect(audioContext.destination);
            
            oscillator.frequency.setValueAtTime(440, audioContext.currentTime); // A4 音符
            gainNode.gain.setValueAtTime(0.1, audioContext.currentTime); // 降低音量
            
            oscillator.start();
            
            // 播放 1 秒後停止
            setTimeout(() => {
                oscillator.stop();
                addMessage('系統', '🔊 音訊測試完成');
            }, 1000);
        }
        
    } catch (error) {
        console.error('音訊測試失敗:', error);
        addMessage('系統', '❌ 音訊測試失敗');
    }
}

// 切換音訊輸出端
async function switchAudioOutput() {
    try {
        const audioOutputSelect = document.getElementById('audioOutputSelect');
        if (!audioOutputSelect) {
            console.warn('找不到音訊輸出選擇器');
            return;
        }

        const selectedOutputId = audioOutputSelect.value;
        rememberDeviceSelection('audioOutput', selectedOutputId);
        const localVideo = document.getElementById('localVideo');
        
        // 檢查瀏覽器是否支援 setSinkId
        if (!localVideo.setSinkId) {
            addMessage('系統', '⚠️ 您的瀏覽器不支援音訊輸出端切換功能');
            return;
        }

        if (!isStreaming) {
            currentAudioOutput = selectedOutputId;
            addMessage('系統', '🔊 音訊輸出端已設定，開始直播後生效');
            return;
        }

        // 切換音訊輸出端
        await localVideo.setSinkId(selectedOutputId);
        currentAudioOutput = selectedOutputId;
        
        // 獲取裝置名稱
        const devices = await navigator.mediaDevices.enumerateDevices();
        const selectedDevice = devices.find(device => 
            device.kind === 'audiooutput' && device.deviceId === selectedOutputId
        );
        const deviceName = selectedDevice ? selectedDevice.label : '預設音訊輸出端';
        
        addMessage('系統', `🔊 音訊輸出端已切換至: ${deviceName}`);
        
        console.log('音訊輸出端已切換至:', deviceName, 'ID:', selectedOutputId);
        
        // 確保音訊播放
        if (localVideo.paused) {
            try {
                await localVideo.play();
                console.log('音訊已開始播放');
                addMessage('系統', '▶️ 音訊已開始播放');
            } catch (error) {
                console.warn('自動播放失敗:', error);
                addMessage('系統', '⚠️ 請點擊視訊畫面以開始播放音訊');
            }
        } else {
            console.log('視訊已在播放中');
        }
        
        // 檢查音訊軌道狀態
        const audioTracks = localStream ? localStream.getAudioTracks() : [];
        const enabledTracks = audioTracks.filter(track => track.enabled);
        console.log('音訊軌道狀態:', {
            total: audioTracks.length,
            enabled: enabledTracks.length,
            tracks: audioTracks.map(track => ({
                id: track.id,
                enabled: track.enabled,
                readyState: track.readyState
            }))
        });
        
    } catch (error) {
        console.error('切換音訊輸出端失敗:', error);
        
        let errorMessage = '切換音訊輸出端失敗: ';
        if (error.name === 'NotAllowedError') {
            errorMessage += '請允許存取音訊輸出端權限';
        } else if (error.name === 'NotFoundError') {
            errorMessage += '找不到指定的音訊輸出端';
        } else {
            errorMessage += error.message;
        }
        
        addMessage('系統', '❌ ' + errorMessage);
    }
}

// 切換音訊裝置
async function switchAudioDevice() {
    const microphoneSelect = document.getElementById('microphoneSelect');
    if (!microphoneSelect) {
        console.warn('找不到麥克風選擇器');
        return;
    }

    rememberDeviceSelection('microphone', microphoneSelect.value);

    try {
        await captureMicrophone();
        addMessage('系統', '🎤 麥克風已切換');
    } catch (error) {
        // 擷取失敗時仍保留原本的麥克風
        console.error('麥克風切換失敗:', error);
        addMessage('系統', '❌ 麥克風切換失敗');
    }
    await updateLocalStreamComposition();
}

// 截圖功能
function takeScreenshot() {
    if (!localStream) return;

    const canvas = document.createElement('canvas');
    const video = document.getElementById('localVideo');
    const ctx = canvas.getContext('2d');

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    ctx.drawImage(video, 0, 0);

    // 下載截圖
    const link = document.createElement('a');
    link.download = `screenshot_${new Date().toISOString().slice(0, 19).replace(/:/g, '-')}.png`;
    link.href = canvas.toDataURL();
    link.click();

    addMessage('系統', '📸 截圖已下載');
}

// 全螢幕切換
function updatePreviewFullscreenButton() {
    const videoContainer = document.querySelector('.video-container');
    const fullscreenButton = document.getElementById('previewFullscreenBtn');
    if (!videoContainer || !fullscreenButton) return;

    const isFullscreen = document.fullscreenElement === videoContainer;
    fullscreenButton.setAttribute('aria-pressed', String(isFullscreen));
    fullscreenButton.setAttribute('aria-label', isFullscreen ? '縮小預覽畫面' : '放大預覽畫面');
    fullscreenButton.title = isFullscreen ? '縮小預覽畫面' : '放大預覽畫面';
    const icon = fullscreenButton.querySelector('i');
    if (icon) {
        icon.classList.toggle('fa-expand', !isFullscreen);
        icon.classList.toggle('fa-compress', isFullscreen);
    }
}

async function toggleFullscreen() {
    const videoContainer = document.querySelector('.video-container');
    if (!videoContainer) {
        console.error('找不到直播預覽畫面容器');
        return;
    }

    try {
        if (document.fullscreenElement === videoContainer) {
            await document.exitFullscreen();
        } else {
            await videoContainer.requestFullscreen();
        }
    } catch (error) {
        console.error('切換預覽畫面全螢幕失敗:', error);
    }

    updatePreviewFullscreenButton();
}

document.addEventListener('fullscreenchange', updatePreviewFullscreenButton);

// 更新直播狀態
function updateStreamStatus(isLive) {
    const statusDot = document.getElementById('statusDot');
    const statusText = document.getElementById('statusText');

    if (!statusDot || !statusText) {
        console.error('無法找到必要的UI元素:', {
            statusDot: !!statusDot,
            statusText: !!statusText
        });
        return;
    }

    if (isLive) {
        statusDot.classList.add('live');
        statusText.textContent = '直播中';
        statusText.classList.add('live-status'); // 添加直播狀態類
        
        // 也更新直播畫面區域的狀態
        const streamStatusDot = document.getElementById('streamStatusDot');
        const streamStatusText = document.getElementById('streamStatusText');
        if (streamStatusDot && streamStatusText) {
            streamStatusDot.classList.add('live');
            streamStatusText.textContent = '直播中';
            streamStatusText.classList.add('live-status');
        }
    } else {
        statusDot.classList.remove('live');
        statusText.classList.remove('live-status'); // 移除直播狀態類
        
        // 也更新直播畫面區域的狀態
        const streamStatusDot = document.getElementById('streamStatusDot');
        const streamStatusText = document.getElementById('streamStatusText');
        if (streamStatusDot && streamStatusText) {
            streamStatusDot.classList.remove('live');
            streamStatusText.classList.remove('live-status');
        }
    }
}

// 開始直播計時器
function startStreamTimer() {
    streamStartTime = Date.now();
    durationInterval = setInterval(updateDuration, 1000);
}

// 停止直播計時器
function stopStreamTimer() {
    if (durationInterval) {
        clearInterval(durationInterval);
        durationInterval = null;
    }
    streamStartTime = null;
}

// 更新直播時長
function updateDuration() {
    if (!streamStartTime) return;

    const elapsed = Date.now() - streamStartTime;
    const minutes = Math.floor(elapsed / 60000);
    const seconds = Math.floor((elapsed % 60000) / 1000);
    
    const durationElement = document.getElementById('duration');
    if (durationElement) {
        durationElement.textContent = 
            `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
    }
}

// 模擬觀眾數量
function simulateViewers() {
    if (!isStreaming) return;

    // 隨機增加觀眾
    const viewerIncrease = Math.floor(Math.random() * 3) + 1;
    viewerCount += viewerIncrease;
    
    const viewerCountElement = document.getElementById('viewerCount');
    const chatViewerCountElement = document.getElementById('chatViewerCount');
    
    if (viewerCountElement) {
        viewerCountElement.textContent = viewerCount;
    }
    if (chatViewerCountElement) {
        chatViewerCountElement.textContent = viewerCount;
    }

    // 隨機發送觀眾訊息
    if (Math.random() < 0.3) {
        const messages = [
            '主播好！',
            '畫面很清晰呢',
            '支持主播！',
            '請問主播在玩什麼遊戲？',
            '主播的聲音很好聽',
            '這個直播間很棒！',
            '主播加油！',
            '請問主播幾歲？',
            '主播的技術很棒',
            '這個直播很有趣'
        ];
        
        const randomMessage = messages[Math.floor(Math.random() * messages.length)];
        const usernames = ['觀眾A', '觀眾B', '觀眾C', '觀眾D', '觀眾E', '觀眾F'];
        const randomUsername = usernames[Math.floor(Math.random() * usernames.length)];
        
        addMessage(randomUsername, randomMessage);
    }

    // 繼續模擬
    setTimeout(simulateViewers, Math.random() * 5000 + 3000);
}

// 模擬數據傳輸
function simulateDataTransfer() {
    if (!isStreaming) return;

    const dataRate = Math.floor(Math.random() * 1000) + 100;
    const dataRateElement = document.getElementById('dataRate');
    if (dataRateElement) {
        dataRateElement.textContent = `${dataRate} KB/s`;
    }

    dataTransferInterval = setTimeout(simulateDataTransfer, 2000);
}

// 重置統計數據
function resetStats() {
    viewerCount = 0;
    messageCount = 0;
    
    // 安全地重置所有統計元素
    const elements = {
        'viewerCount': '0',
        'chatViewerCount': '0',
        'messageCount': '0',
        'duration': '00:00',
        'dataRate': '0 KB/s'
    };
    
    for (const [id, value] of Object.entries(elements)) {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = value;
        }
    }

    if (dataTransferInterval) {
        clearTimeout(dataTransferInterval);
        dataTransferInterval = null;
    }
}

// 添加聊天訊息
function isChatNearBottom(chatMessages) {
    return chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight <= 24;
}

function addMessage(username, content) {
    const chatMessages = document.getElementById('chatMessages');
    if (!chatMessages) return;
    const shouldFollowNewMessages = isChatNearBottom(chatMessages);
    
    const messageDiv = document.createElement('div');
    messageDiv.className = 'message';
    
    // 根據用戶類型設置不同的樣式
    if (username === '系統') {
        messageDiv.classList.add('system');
    } else if (username === '主播' || username === getCurrentUser()) {
        messageDiv.classList.add('broadcaster');
    }
    
    const timestamp = new Date().toLocaleTimeString('zh-TW', { 
        hour: '2-digit', 
        minute: '2-digit' 
    });
    
    // 獲取用戶頭像
    const avatar = getUserAvatar(username);
    
    messageDiv.innerHTML = `
        <div class="message-avatar">
            ${avatar}
        </div>
        <div class="message-content-wrapper">
            <div class="message-bubble">
                <div class="message-header">
                    <span class="username">${username}</span>
                    <span class="timestamp">${timestamp}</span>
                </div>
                <div class="message-content">${content}</div>
            </div>
        </div>
    `;
    
    chatMessages.appendChild(messageDiv);
    
    if (shouldFollowNewMessages) {
        scrollChatToBottom();
        setTimeout(() => {
            if (isChatNearBottom(chatMessages)) scrollChatToBottom();
        }, 50);
        setTimeout(() => {
            if (isChatNearBottom(chatMessages)) scrollChatToBottom();
        }, 100);
    }
    
    // 更新訊息計數
    if (username !== '系統') {
        messageCount++;
        const messageCountElement = document.getElementById('messageCount');
        if (messageCountElement) {
            messageCountElement.textContent = messageCount;
        }
    }
}

// 獲取用戶頭像
function getUserAvatar(username) {
    if (username === '系統') {
        return '<i class="fas fa-cog"></i>';
    } else if (username === '主播' || username === getCurrentUser()) {
        // 使用當前用戶的頭像
        if (window.getCurrentUserAvatar) {
            return window.getCurrentUserAvatar();
        } else {
            return '<i class="fas fa-star"></i>';
        }
    } else {
        // 普通用戶顯示用戶名的第一個字母
        return username.charAt(0).toUpperCase();
    }
}

// 獲取當前用戶名稱
function getCurrentUser() {
    const user = window.currentUser || (typeof currentUser !== 'undefined' ? currentUser : null);
    if (typeof user === 'string' && user.trim()) {
        return user.trim();
    }
    if (user && typeof user === 'object') {
        return user.displayName || user.username || '主播';
    }
    return '主播';
}

// 獲取當前用戶完整信息
function getCurrentUserInfo() {
    console.log('🔍 [DEBUG] getCurrentUserInfo 被調用');
    console.log('🔍 [DEBUG] window.currentUser:', window.currentUser);
    console.log('🔍 [DEBUG] currentUser:', currentUser);
    
    // 首先檢查全局變數 currentUser
    if (window.currentUser || currentUser) {
        const user = window.currentUser || currentUser;
        console.log('🔍 [DEBUG] 找到用戶:', user);
        
        // 如果是訪客，返回 null
        if (user.isGuest) {
            console.log('❌ 訪客無法使用主播功能');
            return null;
        }
        
        const userInfo = {
            displayName: user.displayName || user.username,
            avatarUrl: user.avatarUrl || user.avatar || null,
            isLoggedIn: true,
            isGuest: false
        };
        
        console.log('✅ 返回用戶資訊:', userInfo);
        return userInfo;
    }
    
    console.log('❌ 未找到主持人資訊');
    return null;
}

// 發送訊息 - 僅作為後備，優先使用ChatSystem
function sendMessage() {
    console.log('[SCRIPT] sendMessage被調用');
    
    // 檢查ChatSystem是否可用，如果可用則委託給ChatSystem處理
    if (window.chatSystem && 
        window.chatSystem.isReady && 
        typeof window.chatSystem.sendMessage === 'function') {
        console.log('[SCRIPT] 檢測到ChatSystem可用，委託給ChatSystem處理');
        window.chatSystem.sendMessage();
        return;
    }
    
    console.log('[SCRIPT] ChatSystem不可用，使用後備處理');
    
    const messageInput = document.getElementById('messageInput');
    if (!messageInput) {
        console.error('[SCRIPT] 找不到messageInput元素');
        return;
    }
    
    const message = messageInput.value.trim();
    
    if (!message) {
        console.warn('[SCRIPT] 消息為空，忽略發送');
        return;
    }

    console.log('[SCRIPT] sendMessage invoked. socketState=', streamingSocket? streamingSocket.readyState : 'null', 'raw=', message);
    
    // 獲取當前用戶名稱
    const currentUserName = getCurrentUser();
    
    // 通過 WebSocket 發送訊息給所有觀眾
    if (streamingSocket && streamingSocket.readyState === WebSocket.OPEN) {
        const messageData = {
            type: 'chat',  // 使用統一的聊天消息類型
            role: 'broadcaster',
            username: currentUserName,
            message: message,
            timestamp: new Date().toISOString()
        };
        
        streamingSocket.send(JSON.stringify(messageData));
        console.log('[SCRIPT] 已發送訊息給所有觀眾 payload=', messageData);
        
        // 不立即在本地顯示消息，讓 ChatSystem 處理服務器回傳的消息
        // addMessage(currentUserName, message, 'broadcaster');
        
    } else {
        console.warn('[SCRIPT] WebSocket 未連接，無法發送訊息');
        addMessage('系統', '⚠️ 網路連接異常，訊息無法發送', 'system');
    }
    
    messageInput.value = '';
}

// 滾動聊天室到底部
function scrollChatToBottom() {
    const chatMessages = document.getElementById('chatMessages');
    if (chatMessages) {
        chatMessages.scrollTop = chatMessages.scrollHeight;
        console.log('聊天室強制滾動 - scrollTop:', chatMessages.scrollTop, 'scrollHeight:', chatMessages.scrollHeight);
    }
}

// 處理Enter鍵發送
function handleEnter(event) {
    if (event.key === 'Enter') {
        event.preventDefault();
        sendMessage();
    }
}

// 顯示權限請求提示
function showPermissionRequest() {
    const videoContainer = document.querySelector('.video-container');
    
    // 檢查是否已經有提示
    if (videoContainer.querySelector('.permission-request')) return;
    
    const permissionDiv = document.createElement('div');
    permissionDiv.className = 'permission-request';
    permissionDiv.innerHTML = `
        <h3>🔐 需要權限</h3>
        <p>請允許瀏覽器存取您的攝影機和麥克風來開始直播</p>
        <button class="btn btn-primary" onclick="requestPermissions()">重新請求權限</button>
    `;
    
    videoContainer.appendChild(permissionDiv);
}

// 重新請求權限
async function requestPermissions() {
    try {
        await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
        addMessage('系統', '✅ 權限已獲得，請重新點擊開始直播');
        
        // 移除權限提示
        const permissionRequest = document.querySelector('.permission-request');
        if (permissionRequest) {
            permissionRequest.remove();
        }
        
    } catch (error) {
        addMessage('系統', '❌ 權限請求失敗，請檢查瀏覽器設定');
    }
}

// 模擬初始活動
function simulateInitialActivity() {
    // 模擬一些初始的聊天訊息
    setTimeout(() => {
        addMessage('系統', '👋 歡迎來到直播平台！');
    }, 1000);
    
    setTimeout(() => {
        addMessage('系統', '💡 提示：點擊開始直播來啟動您的攝影機');
    }, 3000);
}

// 連接到直播服務器
function connectToStreamingServer() {
    if (!currentUser || currentUser.isGuest) {
        console.warn('尚未選擇主持人身份，無法連接主播信令服務');
        return;
    }

    if (streamingSocket && (streamingSocket.readyState === WebSocket.OPEN || streamingSocket.readyState === WebSocket.CONNECTING)) {
        return;
    }

    if (streamingReconnectTimer) {
        clearTimeout(streamingReconnectTimer);
        streamingReconnectTimer = null;
    }

    try {
        const wsScheme = window.location.protocol === 'https:' ? 'wss://' : 'ws://';
        const wsUrl = wsScheme + window.location.host;

        const ws = new WebSocket(wsUrl);
        streamingSocket = ws;
        window.streamingSocket = ws;

        const connectionTimeout = setTimeout(() => {
            if (streamingSocket === ws && ws.readyState === WebSocket.CONNECTING) {
                ws.close(4001, 'connection_timeout');
            }
        }, 10000);

        ws.onopen = function() {
            if (streamingSocket !== ws) {
                ws.close();
                return;
            }
            clearTimeout(connectionTimeout);
            streamingReconnectAttempts = 0;
            console.log('主播信令服務已連線');
            addMessage('系統', '🔗 已連接到直播服務器');

            const userInfo = getCurrentUserInfo();
            if (!userInfo) {
                ws.close(4003, 'missing_user_info');
                return;
            }

            ws.send(JSON.stringify({
                type: 'broadcaster_join',
                connectionRole: 'stream',
                broadcasterId: getBroadcasterId(),
                userInfo: userInfo
            }));

            if (!window.chatSystem) {
                initializeChat();
            } else if (window.chatSystem.setSocket) {
                window.chatSystem.setSocket(ws);
            }

            if (isStreaming) {
                announceStreamStart();
            }
        };

        ws.onmessage = function(event) {
            let data;
            try {
                data = JSON.parse(event.data);
            } catch (error) {
                console.error('主播端收到無效的信令資料:', error);
                return;
            }
            if (streamingSocket === ws) {
                handleServerMessage(data);
            }
        };

        ws.onclose = function(event) {
            clearTimeout(connectionTimeout);
            if (streamingSocket !== ws) {
                return;
            }
            window.streamingSocket = null;
            streamingSocket = null;
            streamAnnouncedSocket = null;
            closeBroadcasterPeerConnections();
            console.warn('主播信令服務已中斷:', event.code, event.reason);
            addMessage('系統', `⚠️ 與直播服務器斷開連接 (Code: ${event.code})`);

            if (!isPageUnloading && currentUser && !currentUser.isGuest) {
                const delay = Math.min(1000 * (2 ** streamingReconnectAttempts), 15000);
                streamingReconnectAttempts += 1;
                streamingReconnectTimer = setTimeout(() => {
                    streamingReconnectTimer = null;
                    if (!isPageUnloading) {
                        connectToStreamingServer();
                    }
                }, delay);
            }
        };

        ws.onerror = function(error) {
            if (streamingSocket === ws) {
                console.error('主播信令服務連線錯誤:', error);
            }
        };
    } catch (error) {
        console.error('無法建立主播信令連線:', error);
        if (!isPageUnloading && currentUser && !currentUser.isGuest && !streamingReconnectTimer) {
            const delay = Math.min(1000 * (2 ** streamingReconnectAttempts), 15000);
            streamingReconnectAttempts += 1;
            streamingReconnectTimer = setTimeout(() => {
                streamingReconnectTimer = null;
                connectToStreamingServer();
            }, delay);
        }
    }
}

function announceStreamStart() {
    const ws = streamingSocket;
    if (!isStreaming || !ws || ws.readyState !== WebSocket.OPEN || streamAnnouncedSocket === ws) {
        return false;
    }

    const titleInput = document.getElementById('streamTitleInput');
    const title = titleInput && titleInput.value.trim()
        ? titleInput.value.trim()
        : '精彩直播中';
    if (titleInput && !titleInput.value.trim()) {
        titleInput.value = title;
    }

    const sent = sendStreamingMessage({
        type: 'stream_start',
        broadcasterId: getBroadcasterId(),
        title,
        message: '主播已開始直播',
        timestamp: Date.now(),
        requestViewers: true
    });

    if (sent) {
        streamAnnouncedSocket = ws;
        updateStreamTitle();
        addMessage('系統', `標題: ${title}`);
    }
    return sent;
}

function sendStreamingMessage(payload) {
    if (!streamingSocket || streamingSocket.readyState !== WebSocket.OPEN) {
        return false;
    }
    streamingSocket.send(JSON.stringify(payload));
    return true;
}

function closeBroadcasterPeerConnections() {
    for (const timer of peerReconnectTimers.values()) {
        clearTimeout(timer);
    }
    peerReconnectTimers.clear();
    peerReconnectAttempts.clear();
    for (const [viewerId, session] of peerSessions.entries()) {
        session.close();
        peerSessions.delete(viewerId);
    }
    peerConnections.clear();
}

function closeBroadcasterPeerConnection(viewerId) {
    const timer = peerReconnectTimers.get(viewerId);
    if (timer) {
        clearTimeout(timer);
        peerReconnectTimers.delete(viewerId);
    }
    const session = peerSessions.get(viewerId);
    if (session) {
        session.close();
        peerSessions.delete(viewerId);
    }
    peerConnections.delete(viewerId);
}

// 處理服務器訊息
function handleServerMessage(data) {
    console.log('🔔 主播端收到服務器消息:', data.type, data);
    // addMessage('系統', `📨 收到消息: ${data.type}`);
    const chatSystemReady = !!(window.chatSystem && window.chatSystem.isReady && window.chatSystem.isConnected);
    
    switch (data.type) {
        case 'broadcaster_joined':
            // addMessage('系統', '✅ 主播已成功加入直播間');
            // 信令斷線期間的切換無法通知對方主播，重新連上後補送
            sendCohostTrackRoles();
            break;
            
        case 'viewer_join':
            handleViewerJoin(data);
            break;

        case 'negotiation_required':
            handleViewerJoin(data);
            break;
            
        case 'viewers_need_connection':
            handleViewersNeedConnection(data);
            break;
            
        case 'online_viewers':
            // 處理服務器返回的在線觀眾列表
            console.log('🎯 處理在線觀眾列表消息');
            // addMessage('系統', `🎯 收到在線觀眾列表: ${data.viewers ? data.viewers.length : 0} 個`);
            handleOnlineViewers(data);
            break;
            
        case 'answer':
            handleAnswer(data);
            break;

        case 'cohost_invite':
            handleCohostInvite(data);
            break;

        case 'cohost_accept':
            startCohostOffer(data.fromBroadcasterId);
            break;

        case 'cohost_offer':
            handleCohostOffer(data);
            break;

        case 'cohost_answer':
            handleCohostAnswer(data);
            break;

        case 'cohost_ice':
            handleCohostIce(data);
            break;

        case 'cohost_track_roles':
            handleCohostTrackRoles(data);
            break;

        case 'cohost_restart_request':
            handleCohostRestartRequest(data);
            break;

        case 'cohost_end':
            endCohost(false);
            break;

        case 'cohost_error':
            addMessage('系統', '邀請失敗：對方主播目前不在線');
            break;
            
        case 'ice_candidate':
            handleIceCandidate(data);
            break;
            
        case 'chat_message':
            if (!chatSystemReady) {
                handleChatMessage(data);
            }
            break;
            
        // 多主播相關事件處理
        case 'broadcaster_online':
        case 'broadcaster_offline':
        case 'broadcaster_stream_started':
        case 'broadcaster_stream_ended':
            if (typeof handleMultiBroadcasterMessage === 'function') {
                handleMultiBroadcasterMessage(data);
            }
            break;
        case 'chat': // 新的聊天協議處理
            if (!chatSystemReady) {
                const legacyPayload = {
                    username: data.role === 'system' ? '系統' : data.username,
                    message: data.text || data.message,
                    text: data.text || data.message,
                    isStreamer: data.role === 'broadcaster',
                    isSystemMessage: data.role === 'system',
                    viewerId: data.viewerId,
                    timestamp: data.timestamp || Date.now()
                };
                handleChatMessage(legacyPayload);
            }
            break;
            
        case 'viewer_count_update':
            updateViewerCount(data.count);
            break;

        case 'gift':
            handleGiftMessage(data);
            break;
            
        default:
            console.log('未知訊息類型:', data.type);
    }
}

// 處理服務器返回的在線觀眾列表
function handleOnlineViewers(data) {
    console.log('🚨 [FORCE DEBUG] handleOnlineViewers 被調用:', data);
    console.log(`📊 [INFO] 觀眾數量: ${data.viewers ? data.viewers.length : 0}`);
    
    console.log('收到在線觀眾列表:', data.viewers);
    console.log('當前直播狀態:', isStreaming, '本地媒體流:', localStream ? '已建立' : '未建立');
    console.log('全局變量檢查:', {
        'window.isStreaming': window.isStreaming,
        'window.localStream': window.localStream ? '已建立' : '未建立',
        'isStreaming': isStreaming,
        'localStream': localStream ? '已建立' : '未建立'
    });
    
    if (!isStreaming || !localStream) {
        console.log('❌ 無法為觀眾建立連接：直播未開始或媒體流未建立');
        addMessage('系統', '❌ 無法為觀眾建立連接：請確保直播已開始');
        console.log(`❌ [ERROR] 條件檢查失敗: isStreaming=${isStreaming}, localStream=${localStream ? '存在' : '不存在'}`);
        return;
    }
    
    const viewers = data.viewers || [];
    
    if (viewers.length === 0) {
        console.log('📺 目前沒有觀眾在線');
        addMessage('系統', '📺 等待觀眾加入...');
        return;
    }
    
    console.log(`📺 為 ${viewers.length} 個在線觀眾建立連接...`);
    // addMessage('系統', `📺 正在為 ${viewers.length} 個觀眾建立連接...`);
    
    // 為每個在線觀眾建立 WebRTC 連接
    viewers.forEach((viewerId, index) => {
        if (!peerConnections.has(viewerId)) {
            console.log(`🔄 為觀眾 ${viewerId.substr(-3)} 建立 WebRTC 連接...`);
            // addMessage('系統', `🔄 正在為觀眾 ${viewerId.substr(-3)} 建立連接...`);
            
            // 延遲建立連接，避免同時建立太多連接
            setTimeout(() => {
                try {
                    console.log(`🚨 [FORCE DEBUG] 開始為觀眾 ${viewerId} 建立 PeerConnection`);
                    createPeerConnection(viewerId);
                    setTimeout(() => {
                        console.log(`🚨 [FORCE DEBUG] 開始為觀眾 ${viewerId} 發送 Stream`);
                        sendStreamToViewer(viewerId);
                    }, 500); // 等待 PeerConnection 建立完成
                } catch (error) {
                    console.error(`為觀眾 ${viewerId.substr(-3)} 建立連接失敗:`, error);
                    addMessage('系統', `❌ 為觀眾 ${viewerId.substr(-3)} 建立連接失敗`);
                }
            }, index * 500); // 順序延遲避免衝突
        } else {
            console.log(`ℹ️ 觀眾 ${viewerId.substr(-3)} 已有連接`);
        }
    });
}

// 處理觀眾加入
function handleViewerJoin(data) {
    console.log('觀眾加入:', data.viewerId);
    console.log(`👥 觀眾 ${data.viewerId.substr(-3)} 已加入直播間`);
    
    // 詳細調試信息
    console.log('當前直播狀態 isStreaming:', isStreaming);
    console.log('本地媒體流 localStream:', localStream ? '已建立' : '未建立');
    console.log('已有的 PeerConnection 數量:', peerConnections.size);
    
    // 如果正在直播，為新觀眾建立連接
    if (isStreaming && localStream) {
        if ((data.reconnect || data.restart) && peerConnections.has(data.viewerId)) {
            closeBroadcasterPeerConnection(data.viewerId);
        }
        // 檢查是否已經有連接
        if (!peerConnections.has(data.viewerId)) {
            console.log(`🔄 為觀眾 ${data.viewerId.substr(-3)} 建立視訊連接...`);
            // addMessage('系統', `🔄 正在為觀眾 ${data.viewerId.substr(-3)} 建立連接...`);
            
            // 建立 WebRTC 連接
            createPeerConnection(data.viewerId);
            
            // 發送直播串流
            sendStreamToViewer(data.viewerId);
        } else {
            // addMessage('系統', `ℹ️ 觀眾 ${data.viewerId.substr(-3)} 已有連接`);
        }
    } else {
        if (!isStreaming) {
            console.log('⚠️ 主播尚未開始直播');
            // addMessage('系統', `⚠️ 觀眾 ${data.viewerId.substr(-3)} 加入，但直播尚未開始`);
        }
        if (!localStream) {
            console.log('⚠️ 本地媒體流未建立');
            // addMessage('系統', `⚠️ 無法為觀眾建立連接：攝影機未啟用`);
        }
    }
}

// 處理觀眾需要連接
function handleViewersNeedConnection(data) {
    console.log('觀眾需要連接:', data.viewers);
    console.log('當前直播狀態 isStreaming:', isStreaming);
    console.log('本地媒體流 localStream:', localStream ? '已建立' : '未建立');
    addMessage('系統', data.message);
    
    if (!isStreaming) {
        console.log('⚠️ 直播尚未開始，無法建立觀眾連接');
        addMessage('系統', '⚠️ 直播尚未開始，無法建立觀眾連接');
        return;
    }
    
    if (!localStream) {
        console.log('⚠️ 本地媒體流未建立，無法建立觀眾連接');
        addMessage('系統', '⚠️ 攝影機未啟用，無法建立觀眾連接');
        return;
    }
    
    // 為所有等待的觀眾建立連接
    data.viewers.forEach(viewerId => {
        if (!peerConnections.has(viewerId)) {
            console.log('為觀眾', viewerId, '建立連接');
            addMessage('系統', `🔄 正在為等待的觀眾 ${viewerId.substr(-3)} 建立連接...`);
            createPeerConnection(viewerId);
            sendStreamToViewer(viewerId);
        } else {
            console.log('觀眾', viewerId, '已有連接，跳過');
        }
    });
}

// 建立 WebRTC 連接
function createPeerConnection(viewerId) {
    try {
        const existing = peerConnections.get(viewerId);
        if (existing && !['closed', 'failed'].includes(existing.connectionState)) {
            return existing;
        }
        if (existing) {
            closeBroadcasterPeerConnection(viewerId);
        }

        console.log('為觀眾', viewerId, '建立 WebRTC 連接');
        const peerConnection = new RTCPeerConnection(rtcConfiguration);
        const peerSession = new LiveConnectionCore.PeerSession(peerConnection);
        peerSessions.set(viewerId, peerSession);
        
        // 為每個來源建立固定通道，並放入目前的軌道
        addMediaSlots(peerConnection, VIEWER_SLOTS, 'sendonly', getOutputTracks());
        
        // 處理 ICE 候選 - 增強 NAT 穿透診斷
        peerConnection.onicecandidate = function(event) {
            if (event.candidate && streamingSocket && streamingSocket.readyState === WebSocket.OPEN) {
                const candidate = event.candidate;
                console.log('🎯 發送 ICE 候選給觀眾:', viewerId.substr(-3), {
                    type: candidate.type,
                    protocol: candidate.protocol,
                    address: candidate.address,
                    port: candidate.port,
                    priority: candidate.priority,
                    candidate: candidate.candidate.substring(0, 50) + '...'
                });
                
                // 分析候選類型以判斷 NAT 穿透狀況
                if (candidate.type === 'host') {
                    console.log('✅ 本地候選 (直連可能)');
                } else if (candidate.type === 'srflx') {
                    console.log('🔄 伺服器反射候選 (STUN 通過 NAT)');
                } else if (candidate.type === 'relay') {
                    console.log('🔀 中繼候選 (TURN 伺服器)');
                    if (typeof addMessage === 'function') {
                        addMessage('系統', '🔀 使用 TURN 中繼伺服器，可能因 NAT/防火牆限制');
                    }
                }
                
                streamingSocket.send(JSON.stringify({
                    type: 'ice_candidate',
                    candidate: typeof candidate.toJSON === 'function' ? candidate.toJSON() : candidate,
                    broadcasterId: getBroadcasterId(),
                    viewerId: viewerId,
                    connectionId: peerSession.connectionId
                }));
            } else if (!event.candidate) {
                console.log('✅ ICE 候選收集完成 for 觀眾:', viewerId.substr(-3));
            }
        };
        
        // 監聽連接狀態
        peerConnection.onconnectionstatechange = function() {
            const state = peerConnection.connectionState;
            console.log(`觀眾 ${viewerId.substr(-3)} 連接狀態:`, state);
            if (state === 'connected') {
                peerReconnectAttempts.delete(viewerId);
                const timer = peerReconnectTimers.get(viewerId);
                if (timer) {
                    clearTimeout(timer);
                    peerReconnectTimers.delete(viewerId);
                }
            }
            
            switch (state) {
                case 'connecting':
                    // addMessage('系統', `🔄 正在與觀眾 ${viewerId.substr(-3)} 建立連接...`);
                    break;
                case 'connected':
                    console.log(`✅ 觀眾 ${viewerId.substr(-3)} 視訊連接成功`);
                    // addMessage('系統', `✅ 觀眾 ${viewerId.substr(-3)} 連接成功！`);
                    break;
                case 'disconnected':
                    console.log(`⚠️ 觀眾 ${viewerId.substr(-3)} 連接中斷`);
                    // addMessage('系統', `⚠️ 觀眾 ${viewerId.substr(-3)} 連接中斷`);
                    break;
                case 'failed':
                    console.log(`❌ 觀眾 ${viewerId.substr(-3)} 連接失敗`);
                    scheduleBroadcasterPeerReconnect(viewerId, peerConnection);
                    break;
                case 'closed':
                    console.log(`🔒 觀眾 ${viewerId.substr(-3)} 連接已關閉`);
                    if (peerConnections.get(viewerId) === peerConnection) {
                        peerConnections.delete(viewerId);
                        peerSessions.delete(viewerId);
                    }
                    break;
            }
        };
        
        // 監聽 ICE 連接狀態
        peerConnection.oniceconnectionstatechange = function() {
            console.log('觀眾', viewerId, 'ICE 狀態:', peerConnection.iceConnectionState);
            
            if (peerConnection.iceConnectionState === 'failed') {
                console.log(`❌ 觀眾 ${viewerId.substr(-3)} ICE 連接失敗`);
            } else if (peerConnection.iceConnectionState === 'connected') {
                console.log(`✅ 觀眾 ${viewerId.substr(-3)} ICE 連接成功`);
            }
        };
        
        // 監聽信令狀態
        peerConnection.onsignalingstatechange = function() {
            console.log('觀眾', viewerId, '信令狀態:', peerConnection.signalingState);
        };
        
        // 儲存連接
        peerConnections.set(viewerId, peerConnection);
        window.peerConnections = peerConnections;
        console.log('WebRTC 連接已建立並儲存');
        return peerConnection;
        
    } catch (error) {
        console.error('建立 WebRTC 連接失敗:', error);
        addMessage('系統', `❌ 為觀眾 ${viewerId.substr(-3)} 建立連接失敗`);
    }
}

// 發送串流給觀眾
async function sendStreamToViewer(viewerId) {
    const peerConnection = peerConnections.get(viewerId);
    const peerSession = peerSessions.get(viewerId);
    if (!peerConnection || !peerSession) {
        console.error('找不到觀眾的 PeerConnection:', viewerId);
        // addMessage('系統', `❌ 找不到觀眾 ${viewerId.substr(-3)} 的連接`);
        return;
    }
    
    try {
        console.log('為觀眾', viewerId, '創建 WebRTC offer');
        // addMessage('系統', `🔄 正在為觀眾 ${viewerId.substr(-3)} 創建連接...`);
        
        const offer = await peerSession.createLocalDescription('offer');
        if (!offer) {
            return;
        }
        
        console.log('Offer 創建成功，準備發送給觀眾:', viewerId);
        
        // 發送 offer 給觀眾
        if (streamingSocket && streamingSocket.readyState === WebSocket.OPEN) {
            const offerMessage = {
                type: 'offer',
                offer: offer,
                videoTrackRoles: getVideoTrackRoles(peerConnection),
                broadcasterId: getBroadcasterId(),
                viewerId: viewerId,
                connectionId: peerSession.connectionId
            };
            console.log('發送 offer 給觀眾:', viewerId, '- Offer SDP 長度:', offer.sdp.length);
            streamingSocket.send(JSON.stringify(offerMessage));
            // addMessage('系統', `📤 已向觀眾 ${viewerId.substr(-3)} 發送連接請求`);
        } else {
            console.error('WebSocket 連接不可用，無法發送 offer');
            addMessage('系統', `❌ 無法發送連接請求：WebSocket 未連接`);
        }
        
    } catch (error) {
        console.error('發送串流失敗:', error);
        addMessage('系統', `❌ 發送串流給觀眾 ${viewerId.substr(-3)} 失敗: ${error.message}`);
    }
}

// 處理觀眾的 answer
async function handleAnswer(data) {
    console.log('收到觀眾 answer:', data.viewerId);
    const peerConnection = peerConnections.get(data.viewerId);
    const peerSession = peerSessions.get(data.viewerId);
    
    if (peerConnection && peerSession) {
        try {
            const applied = await peerSession.setRemoteDescription(data.answer, data.connectionId);
            if (!applied) {
                console.warn('忽略過期的觀眾 answer:', data.viewerId);
                return;
            }
            console.log('已設置觀眾 answer 為遠端描述');
            console.log(`✅ 觀眾 ${data.viewerId.substr(-3)} 連接回應已處理`);
        } catch (error) {
            console.log('設置觀眾 answer 失敗:', error);
            console.log(`❌ 處理觀眾 ${data.viewerId.substr(-3)} 回應失敗`);
        }
    } else {
        console.error('找不到觀眾的 WebRTC 連接:', data.viewerId);
        // addMessage('系統', `❌ 找不到觀眾 ${data.viewerId.substr(-3)} 的連接`);
    }
}

// 處理 ICE 候選
async function handleIceCandidate(data) {
    console.log('收到觀眾 ICE 候選:', data.viewerId);
    const peerSession = peerSessions.get(data.viewerId);
    
    if (peerSession && data.candidate) {
        try {
            const added = await peerSession.addRemoteCandidate(data.candidate, data.connectionId);
            console.log(added ? '已處理觀眾 ICE 候選' : '忽略過期的觀眾 ICE 候選');
        } catch (error) {
            console.error('添加觀眾 ICE 候選失敗:', error);
            addMessage('系統', `❌ 處理觀眾 ${data.viewerId.substr(-3)} ICE 候選失敗`);
        }
    } else {
        console.error('無法處理 ICE 候選:', data);
    }
}

// 處理聊天訊息
function handleChatMessage(data) {
    // 獲取消息文本（支持新舊格式）
    const messageText = data.text || data.message || '';
    const userName = data.username || '未知用戶';
    
    if (data.viewerId && data.viewerId !== 'system') { 
        // 來自觀眾的訊息
        const viewerName = data.username || `觀眾${data.viewerId.substr(-3)}`;
        addMessage(viewerName, messageText);
        console.log('收到觀眾訊息:', viewerName, messageText);
    } else if (data.isStreamer) {
        // 來自主播的訊息（回顯確認）
        console.log('收到主播訊息回顯:', userName, messageText);
        addMessage(userName, messageText);
    } else if (data.isSystemMessage || data.viewerId === 'system') {
        // 系統消息
        addMessage('系統', messageText);
        console.log('收到系統訊息:', messageText);
    } else {
        // 其他消息
        addMessage(userName, messageText);
        console.log('收到其他訊息:', userName, messageText);
    }
}

// 更新觀眾數量
function updateViewerCount(count) {
    viewerCount = count;
    document.getElementById('viewerCount').textContent = count;
    document.getElementById('chatViewerCount').textContent = count;
}

// 更新所有 WebRTC 連接的軌道
async function updateAllPeerConnections() {
    for (const viewerId of Array.from(peerConnections.keys())) {
        await updatePeerConnectionTracks(viewerId);
    }
}

// 更新單個 WebRTC 連接的軌道（用於視訊開關等）
async function updatePeerConnectionTracks(viewerId) {
    const peerConnection = peerConnections.get(viewerId);
    const peerSession = peerSessions.get(viewerId);
    if (!peerConnection || !peerSession) return;

    try {
        const previousRoles = JSON.stringify(getVideoTrackRoles(peerConnection));
        await syncMediaSlots(peerConnection, getOutputTracks());

        const videoTrackRoles = getVideoTrackRoles(peerConnection);
        if (JSON.stringify(videoTrackRoles) !== previousRoles) {
            sendStreamingMessage({
                type: 'video_track_roles',
                viewerId,
                videoTrackRoles,
                connectionId: peerSession.connectionId
            });
        }
    } catch (error) {
        // 連線可能在同步途中關閉，屬於正常情況
        if (!peerSession.closed) {
            console.error(`更新觀眾 ${viewerId} 的軌道失敗:`, error);
        }
    }
}

// 頁面卸載時清理資源
window.addEventListener('beforeunload', function() {
    if (streamingSocket) {
        streamingSocket.close();
    }
    
    // 關閉所有 WebRTC 連接
    peerConnections.forEach(connection => {
        connection.close();
    });
    peerConnections.clear();
});

// 初始化聊天室功能
function initializeChat() {
    const chatMessages = document.getElementById('chatMessages');
    const messageInput = document.getElementById('messageInput');
    
    if (chatMessages) {
        console.log('初始化聊天室容器');
        
        // 確保容器有正確的滾動屬性
        chatMessages.style.overflowY = 'auto';
        chatMessages.style.overflowX = 'hidden';
        
        // 確保聊天室初始就滾動到底部
        scrollChatToBottom();
        
        // 監聽新訊息添加，自動滾動
        const observer = new MutationObserver((mutations) => {
            mutations.forEach((mutation) => {
                if (mutation.type === 'childList' && mutation.addedNodes.length > 0) {
                    if (isChatNearBottom(chatMessages)) {
                        console.log('檢測到新訊息，自動滾動');
                        scrollChatToBottom();
                    }
                }
            });
        });
        
        observer.observe(chatMessages, {
            childList: true,
            subtree: false
        });
        
        // 監聽滾動事件，用於調試
        // chatMessages.addEventListener('scroll', () => {
        //     // console.log('聊天室滾動位置:', chatMessages.scrollTop, '/', chatMessages.scrollHeight);
        // });
    }
    
    // 為輸入框添加實時滾動
    if (messageInput) {
        messageInput.addEventListener('input', () => {
            // 當用戶正在輸入時也保持在底部
            setTimeout(scrollChatToBottom, 50);
        });
        
        // 當輸入框獲得焦點時，滾動到底部
        messageInput.addEventListener('focus', () => {
            setTimeout(scrollChatToBottom, 100);
        });
    }
    
    // 創建 ChatSystem 實例
    if (typeof ChatSystem !== 'undefined') {
        console.log('🚀 創建主播端 ChatSystem 實例');
        
        // 獲取主播用戶信息
        let username = '主播';
        if (currentUser && currentUser.displayName) {
            username = currentUser.displayName;
        } else if (currentUser && currentUser.username) {
            username = currentUser.username;
        }
        
        // 創建 ChatSystem 實例
        window.chatSystem = new ChatSystem({
            isStreamer: true,
            username: username,
            socket: streamingSocket, // 使用現有的 WebSocket 連接
            selectors: {
                chatContainer: '#chatMessages',
                messageInput: '#messageInput',
                sendButton: '.btn-send'
            }
        });
        
        console.log('✅ 主播端 ChatSystem 已創建');
    } else {
        console.warn('⚠️ ChatSystem 類別未定義，聊天功能可能無法正常工作');
    }
}

// 聊天初始化已移至 initializeBroadcaster() 統一處理

// 分頁音訊捕獲功能
async function captureTabWithAudio() {
    try {
        console.log('開始捕獲分頁音訊...');
        addMessage('系統', '🎵 正在啟用分頁音訊分享...');
        
        // 請求分頁螢幕共享（包含音訊）
        const stream = await navigator.mediaDevices.getDisplayMedia({ 
            video: {
                mediaSource: 'tab'
            },
            audio: {
                restrictOwnAudio: true, // 排除本頁播放的聲音(對方主播)，避免對方聽到回音
                echoCancellation: false,
                noiseSuppression: false,
                autoGainControl: false,
                googEchoCancellation: false,
                googAutoGainControl: false,
                googNoiseSuppression: false,
                googHighpassFilter: false,
                googAudioMirroring: false
            }
        });
        
        // 檢查是否包含音訊軌道
        const audioTracks = stream.getAudioTracks();
        if (audioTracks.length === 0) {
            addMessage('系統', '⚠️ 所選分頁沒有音訊，請選擇包含音訊的分頁（如YouTube等音樂網站）');
            stream.getTracks().forEach(track => track.stop());
            return null;
        }
        
        console.log('分頁音訊軌道信息:', audioTracks[0].getSettings());
        
        // 停止視訊軌道（我們只需要音訊）
        stream.getVideoTracks().forEach(track => track.stop());
        
        addMessage('系統', '✅ 分頁音訊已成功啟用，觀眾現在可以聽到背景音樂');
        return stream;
    } catch (error) {
        console.error('捕獲分頁音訊失敗:', error);
        if (error.name === 'NotAllowedError') {
            addMessage('系統', '❌ 用戶拒絕了分頁音訊權限，請重試並允許音訊分享');
        } else if (error.name === 'NotFoundError') {
            addMessage('系統', '❌ 未找到音訊源，請確保選擇的分頁有音訊播放');
        } else {
            addMessage('系統', '❌ 啟用分頁音訊失敗，請確保使用支援的瀏覽器');
        }
        return null;
    }
}

// 切換分頁音訊功能
let isSelectingTabAudio = false; // 選擇視窗開啟中，避免重複點擊開出第二個

async function toggleTabAudio() {
    if (tabAudioStream) {
        await stopTabAudio();
        return;
    }
    if (isSelectingTabAudio) {
        return;
    }

    isSelectingTabAudio = true;
    const stream = await captureTabWithAudio();
    isSelectingTabAudio = false;
    if (!stream) {
        return; // 失敗原因已由 captureTabWithAudio 顯示
    }

    tabAudioStream = stream;
    isTabAudioEnabled = true;
    updateTabAudioControlUI();

    // 使用者按下瀏覽器的「停止共用」或關閉該分頁
    stream.getAudioTracks()[0].addEventListener('ended', () => {
        if (tabAudioStream === stream) {
            stopTabAudio();
        }
    }, { once: true });

    await updateLocalStreamComposition();
    notifyTabAudioState();
}

async function stopTabAudio() {
    stopMediaStream(tabAudioStream);
    tabAudioStream = null;
    isTabAudioEnabled = false;
    updateTabAudioControlUI();
    await updateLocalStreamComposition();
    addMessage('系統', '🔇 背景音樂分享已停用');
    notifyTabAudioState();
}

function notifyTabAudioState() {
    if (window.tabAudioReconnectManager) {
        window.tabAudioReconnectManager.toggleTabAudio(isTabAudioEnabled, 'tab');
    }
}

// ========== 視頻編碼優化功能 ==========

// 優化視頻編碼器設定，提高觀眾端解碼成功率
function optimizeVideoEncodingForCompatibility() {
    console.log('🔧 [編碼優化] 開始優化視頻編碼設定...');
    
    // 檢查發送端能力
    if (window.RTCRtpSender && RTCRtpSender.getCapabilities) {
        const videoCapabilities = RTCRtpSender.getCapabilities('video');
        if (videoCapabilities && videoCapabilities.codecs) {
            console.log('🎥 [發送端] 支援的視頻編解碼器:');
            videoCapabilities.codecs.forEach(codec => {
                console.log(`  ${codec.mimeType} - ${codec.clockRate || 'N/A'}Hz`);
            });
            
            // 尋找最佳編解碼器
            const preferredCodecs = [
                'video/H264', // 最廣泛支援
                'video/VP8',  // WebRTC 標準
                'video/VP9'   // 較新但支援良好
            ];
            
            const availableCodecs = videoCapabilities.codecs.filter(codec => 
                preferredCodecs.some(preferred => codec.mimeType.includes(preferred))
            );
            
            console.log('🎯 [編碼優化] 可用的首選編解碼器:', availableCodecs.length);
            availableCodecs.forEach(codec => {
                console.log(`  ✅ ${codec.mimeType}`);
            });
            
            // addMessage('系統', `🎥 檢測到 ${availableCodecs.length} 個兼容的視頻編解碼器`);
        }
    }
    
    return true;
}

// 為 PeerConnection 設定首選編解碼器
function setPreferredVideoCodecs(peerConnection) {
    if (!peerConnection || !RTCRtpSender.getCapabilities) {
        return;
    }
    
    try {
        const transceivers = peerConnection.getTransceivers();
        const videoTransceiver = transceivers.find(t => 
            t.sender && t.sender.track && t.sender.track.kind === 'video'
        );
        
        if (videoTransceiver) {
            const capabilities = RTCRtpSender.getCapabilities('video');
            if (capabilities && capabilities.codecs) {
                // 按偏好排序編解碼器
                const sortedCodecs = capabilities.codecs.sort((a, b) => {
                    const preferenceOrder = [
                        'video/H264',
                        'video/VP8', 
                        'video/VP9',
                        'video/AV1'
                    ];
                    
                    const aIndex = preferenceOrder.findIndex(p => a.mimeType.includes(p));
                    const bIndex = preferenceOrder.findIndex(p => b.mimeType.includes(p));
                    
                    if (aIndex === -1) return 1;
                    if (bIndex === -1) return -1;
                    
                    return aIndex - bIndex;
                });
                
                // 設定編解碼器偏好
                videoTransceiver.setCodecPreferences(sortedCodecs);
                console.log('✅ [編碼優化] 已設定編解碼器偏好順序');
                addMessage('系統', '✅ 視頻編碼器已優化');
            }
        }
    } catch (error) {
        console.warn('⚠️ [編碼優化] 設定編解碼器偏好失敗:', error);
        // 不影響主要功能，繼續執行
    }
}

// 在建立 PeerConnection 後呼叫編碼優化
function isScreenShareTrack(track, index) {
    if (!track) {
        return index === 0;
    }

    const label = (track.label || '').toLowerCase();
    if (label.includes('screen') || label.includes('display') || label.includes('window')) {
        return true;
    }

    if (typeof track.getSettings === 'function') {
        const settings = track.getSettings();
        if (settings?.displaySurface && settings.displaySurface !== 'camera') {
            return true;
        }
    }

    return index === 0; // localStream 預設 Track 0 為螢幕
}

function optimizeVideoSenderEncoding(sender, track, index) {
    if (!sender || typeof sender.getParameters !== 'function' || typeof sender.setParameters !== 'function') {
        return;
    }

    const screenTrack = isScreenShareTrack(track, index);

    sender.getParameters().then((params) => {
        if (!params.encodings || !params.encodings.length) {
            params.encodings = [{}];
        }

        const encoding = params.encodings[0];
        if (screenTrack) {
            encoding.maxBitrate = 4_000_000;
            encoding.maxFramerate = 24;
            encoding.scaleResolutionDownBy = 1;
        } else {
            encoding.maxBitrate = 800_000;
            encoding.maxFramerate = 30;
            encoding.scaleResolutionDownBy = encoding.scaleResolutionDownBy || 1.25;
        }

        return sender.setParameters(params);
    }).then(() => {
        console.log(`✅ 已優化 ${screenTrack ? '螢幕分享' : '攝影機'} 視訊軌道 ${index} 編碼參數`);
    }).catch((error) => {
        console.warn(`⚠️ 優化視訊軌道 ${index} 編碼參數失敗:`, error);
    });
}

function createOptimizedPeerConnection(viewerId) {
    try {
        console.log('為觀眾', viewerId, '建立優化的 WebRTC 連接');
        const peerConnection = new RTCPeerConnection(rtcConfiguration);
        
        // 添加本地串流軌道
        if (localStream) {
            console.log('本地串流軌道數量:', localStream.getTracks().length);
            
            const videoTracks = localStream.getVideoTracks();
            const audioTracks = localStream.getAudioTracks();
            
            console.log(`視訊軌道: ${videoTracks.length}, 音訊軌道: ${audioTracks.length}`);
            
            // 添加視訊軌道
            videoTracks.forEach((track, index) => {
                try {
                    const sender = peerConnection.addTrack(track, localStream);
                    console.log(`✅ 已添加視訊軌道 ${index}:`, track.readyState, track.id);
                    
                    // 嘗試優化此發送器的編碼參數
                    optimizeVideoSenderEncoding(sender, track, index);
                } catch (error) {
                    console.error(`❌ 添加視訊軌道 ${index} 失敗:`, error);
                }
            });
            
            // 添加音訊軌道
            audioTracks.forEach((track, index) => {
                try {
                    const sender = peerConnection.addTrack(track, localStream);
                    console.log(`✅ 已添加音訊軌道 ${index}:`, track.readyState, track.id);
                } catch (error) {
                    console.error(`❌ 添加音訊軌道 ${index} 失敗:`, error);
                }
            });
            
            // addMessage('系統', `📹 已為觀眾 ${viewerId.substr(-3)} 添加 ${videoTracks.length} 個視訊軌道和 ${audioTracks.length} 個音訊軌道`);
            
            // 延遲設定編解碼器偏好，確保軌道已添加
            setTimeout(() => {
                setPreferredVideoCodecs(peerConnection);
            }, 100);
            
        } else {
            console.error('❌ 本地串流不存在');
            addMessage('系統', `❌ 無法為觀眾 ${viewerId.substr(-3)} 建立連接：本地串流不存在`);
            return null;
        }
        
        return peerConnection;
        
    } catch (error) {
        console.error('建立優化 WebRTC 連接失敗:', error);
        addMessage('系統', `❌ 為觀眾 ${viewerId.substr(-3)} 建立優化連接失敗`);
        return null;
    }
}

// 視頻編碼優化已移至 initializeBroadcaster() 統一處理

console.log('✅ 視頻編碼優化功能已載入');

// 确保所有函数都在全局作用域中可用
// 應用視頻特效 - 基於 WebRTC 教學和 Webcam Toy 概念
function applyVideoEffect(effectType) {
    console.log(`🎨 應用視頻特效: ${effectType}`);
    
    if (!window.videoEffectsProcessor) {
        console.error('視頻特效處理器未初始化');
        addMessage('系統', '❌ 特效系統未就緒');
        return;
    }
    
    const localVideo = document.getElementById('localVideo');
    if (!localVideo || !localVideo.srcObject) {
        console.error('本地視頻元素或流不存在');
        addMessage('系統', '❌ 請先開始直播才能使用特效');
        return;
    }

    if (CAMERA_PIP_ONLY_EFFECTS.has(effectType)) {
        applyCameraOnlyVideoEffect(effectType);
        return;
    }

    if (processedCameraStream) {
        clearCameraEffectState();
        if (window.videoEffectsProcessor) {
            window.videoEffectsProcessor.stopProcessing();
        }
    }
    
    try {
        // 儲存原始視訊流，避免重複處理造成顏色累積
        if (!baseVideoStream) {
            baseVideoStream = localStream || localVideo.srcObject;
            console.log('📼 保存原始視訊流供特效處理');
        }

        const sourceStream = baseVideoStream;
        if (!sourceStream) {
            console.error('找不到可用的原始視訊流');
            addMessage('系統', '❌ 無法取得原始畫面進行特效處理');
            return;
        }

        // 使用原始視訊流作為特效輸入
        window.videoEffectsProcessor.setVideoSource(sourceStream);

        // 應用特效
        window.videoEffectsProcessor.setEffect(effectType);

        // 開始處理
        window.videoEffectsProcessor.startProcessing();

        // 等待一小段時間後獲取處理後的流
        setTimeout(() => {
            const processedStream = window.videoEffectsProcessor.getProcessedStream();
            if (processedStream) {
                // 補上原始音訊軌道，確保直播聲音不受影響
                if (sourceStream.getAudioTracks().length > 0 && processedStream.getAudioTracks().length === 0) {
                    sourceStream.getAudioTracks().forEach(track => {
                        const clonedTrack = track.clone();
                        processedStream.addTrack(clonedTrack);
                    });
                }

                // 替換本地視頻顯示
                localVideo.srcObject = processedStream;

                // 更新全局流引用，確保後續操作使用特效後的流
                localStream = processedStream;

                // 更新所有觀眾的流
                updateStreamForAllViewers(processedStream);

                addMessage('系統', `🎨 已套用 ${getEffectDisplayName(effectType)} 特效`);
                console.log(`✅ 特效 ${effectType} 已成功應用`);
            }
        }, 150);

    } catch (error) {
        console.error('應用特效時出錯:', error);
        addMessage('系統', `❌ 特效應用失敗: ${error.message}`);
    }
}

function applyCameraOnlyVideoEffect(effectType) {
    if (!currentCameraStream || !currentCameraStream.active) {
        addMessage('系統', '❌ 無法取得攝影機畫面');
        return;
    }

    try {
        baseCameraStream = baseCameraStream || currentCameraStream;
        if (!baseCameraStream) {
            addMessage('系統', '❌ 沒有可處理的攝影機畫面');
            return;
        }

        if (window.videoEffectsProcessor) {
            window.videoEffectsProcessor.stopProcessing();
            window.videoEffectsProcessor.setVideoSource(baseCameraStream);
            window.videoEffectsProcessor.setEffect(effectType);
            window.videoEffectsProcessor.startProcessing();
        }

        setTimeout(() => {
            if (!window.videoEffectsProcessor) return;
            const processedStream = window.videoEffectsProcessor.getProcessedStream();
            if (!processedStream) {
                console.warn('⚠️ 無法取得處理後的攝影機串流');
                return;
            }

            const processedTrack = processedStream.getVideoTracks()[0];
            if (!processedTrack) {
                console.warn('⚠️ 處理後的攝影機串流缺少視訊軌');
                return;
            }

            processedCameraStream = processedStream;
            processedCameraTrack = processedTrack;
            cameraEffectType = effectType;
            processedCameraTrack.enabled = isVideoEnabled;

            updateLocalStreamComposition();
            addMessage('系統', `🎨 已在畫中畫套用 ${getEffectDisplayName(effectType)} 特效`);
            console.log(`✅ 特效 ${effectType} 已應用於攝影機畫面`);
        }, 150);
    } catch (error) {
        console.error('應用攝影機特效時出錯:', error);
        addMessage('系統', `❌ 無法在畫中畫套用特效: ${error.message}`);
    }
}

// 恢復原始視頻流
function restoreOriginalStream() {
    console.log('🔄 恢復原始視頻流');
    
    let restored = false;

    if (processedCameraStream) {
        clearCameraEffectState({ stopProcessor: true });
        updateLocalStreamComposition();
        restored = true;
        addMessage('系統', '🔄 已移除攝影機特效');
        console.log('✅ 攝影機畫面已恢復原狀');
    } else if (window.videoEffectsProcessor) {
        window.videoEffectsProcessor.stopProcessing();
    }

    const originalStream = baseVideoStream || localStream;
    
    if (baseVideoStream && originalStream) {
        const localVideo = document.getElementById('localVideo');
        if (localVideo) {
            localVideo.srcObject = originalStream;

            // 更新全局流引用
            localStream = originalStream;

            // 更新所有觀眾的流
            updateStreamForAllViewers(originalStream);

            restored = true;
            addMessage('系統', '🔄 已恢復原始畫面');
            console.log('✅ 原始視頻流已恢復');
        }
    }

    if (window.videoEffectsProcessor) {
        window.videoEffectsProcessor.setEffect('none');
    }
    baseVideoStream = null;
}

// 更新所有觀眾的視頻流
async function updateStreamForAllViewers(newStream) {
    console.log('📡 更新所有觀眾的視頻流');
    
    if (!newStream) {
        console.error('新視頻流不存在');
        return;
    }
    
    // 更新全局流
    const videoTrack = newStream.getVideoTracks()[0];
    if (videoTrack) {
        // 更新所有 PeerConnection 的視頻軌道
        for (const [viewerId, peerConnection] of peerConnections) {
            const sender = peerConnection.getSenders().find(s => 
                s.track && s.track.kind === 'video'
            );
            
            if (sender) {
                try {
                    await sender.replaceTrack(videoTrack);
                    console.log(`✅ 已為觀眾 ${viewerId.substr(-3)} 更新視頻軌道`);
                } catch (error) {
                    console.error(`❌ 更新觀眾 ${viewerId.substr(-3)} 視頻軌道失敗:`, error);
                }
            }
        }
    }
}

// 獲取特效顯示名稱
function getEffectDisplayName(effectType) {
    const displayNames = {
        'none': '無特效',
        'vintage': '復古濾鏡',
        'blackwhite': '黑白濾鏡',
        'sepia': '懷舊濾鏡',
        'invert': '反相濾鏡',
        'glasses': '戴眼鏡特效',
        'edge': '邊緣檢測',
        'emboss': '浮雕效果',
        'blur': '模糊效果',
        'bright': '消皺特徵點',
        'wrinkle': '消皺平滑',
        'rainbow': '彩虹效果'
    };
    
    return displayNames[effectType] || effectType;
}

// 兼容性函數 - 僅在 UI 版本未載入時才提供後備處理
if (!window.applyEffect) {
    window.applyEffect = function(effectType) {
        applyVideoEffect(effectType);
    };
}

console.log('=== 检查全局函数可用性 ===');
console.log('toggleVideo:', typeof toggleVideo);
console.log('toggleAudio:', typeof toggleAudio);
console.log('shareScreen:', typeof shareScreen);
console.log('toggleTabAudio:', typeof toggleTabAudio);
console.log('applyVideoEffect:', typeof applyVideoEffect);
console.log('🎨 視頻特效功能已就緒');
console.log('============================');

// 更新直播標題顯示
function updateStreamTitle() {
    const titleInput = document.getElementById('streamTitleInput');
    const streamTitle = document.getElementById('streamTitle');

    // 優先從輸入框取得標題，否則使用全局暫存或預設
    const currentTitle = (titleInput && titleInput.value && titleInput.value.trim()) ? titleInput.value.trim() : (window.currentStreamTitle || '精彩直播中');

    if (streamTitle) {
        streamTitle.textContent = currentTitle;
        console.log('✅ 直播標題已更新（DOM）:', currentTitle);
    } else {
        console.log('ℹ️ 找不到 streamTitle DOM 元素，但仍會廣播標題更新');
    }

    // 保存到全局變數以便其他模組使用
    window.currentStreamTitle = currentTitle;

    // 如果有全域的 sendTitleUpdate，使用主要 WebSocket 廣播標題更新
    if (typeof window.sendTitleUpdate === 'function') {
        window.sendTitleUpdate(currentTitle);
    } else {
        console.log('ℹ️ sendTitleUpdate 未定義，跳過廣播');
    }
}

// === 禮物系統功能 ===

// 處理收到的禮物訊息
function handleGiftMessage(data) {
    console.log('🎁 收到禮物:', data.giftType, '來自:', data.username);
    showGiftEffect(data.giftType, data.username);
    
    // 如果有聊天系統，也在聊天室顯示
    if (window.chatSystem) {
        const giftNames = {
            'heart': '愛心 ❤️',
            'rocket': '火箭 🚀',
            'diamond': '鑽石 💎',
            'car': '跑車 🏎️'
        };
        
        const giftName = giftNames[data.giftType] || '禮物';
        
        window.chatSystem.addSystemMessage(`${data.username} 送出了 ${giftName}`);
    }
}

let cohostPeerConnection = null;
let cohostPeerSession = null;
let cohostRemoteMediaStream = null;
let cohostRemoteBroadcasterId = null;
let cohostRemoteVideoTrackId = null;
let cohostRemoteVideoRoles = {};
let cohostRemoteVideoTrackRoleById = new Map();
let pendingCohostInvite = null;
let pendingCohostIceCandidates = [];
let cohostRecoveryTimer = null;
let cohostRestartTimeout = null;
let cohostRestartInProgress = false;
let cohostRestartAttempts = 0;
const COHOST_RECOVERY_DELAY_MS = 4000;
const COHOST_RESTART_TIMEOUT_MS = 12000;

function sendCohostMessage(payload) {
    if (!streamingSocket || streamingSocket.readyState !== WebSocket.OPEN) {
        addMessage('系統', '雙主播連線失敗：WebSocket 尚未連線');
        return false;
    }
    streamingSocket.send(JSON.stringify(payload));
    return true;
}

function inviteCohost(targetBroadcasterId) {
    if (!targetBroadcasterId || targetBroadcasterId === getBroadcasterId()) {
        return;
    }
    cohostRemoteBroadcasterId = String(targetBroadcasterId);
    sendCohostMessage({
        type: 'cohost_invite',
        fromBroadcasterId: getBroadcasterId(),
        toBroadcasterId: String(targetBroadcasterId),
        fromName: currentUser?.displayName || currentUser?.username || '主播'
    });
    addMessage('系統', '已送出雙主播連線邀請，等待對方接受');
}

function handleCohostInvite(data) {
    pendingCohostInvite = data;
    cohostRemoteBroadcasterId = String(data.fromBroadcasterId);

    const modal = document.getElementById('cohostInviteModal');
    const text = document.getElementById('cohostInviteText');
    if (text) {
        text.textContent = `${data.fromName || '另一位主播'} 邀請你進行雙主播連線。`;
    }
    if (modal) {
        modal.style.display = 'flex';
    }
    addMessage('系統', `收到 ${data.fromName || '另一位主播'} 的雙主播連線邀請`);
}

function acceptCohostInvite() {
    if (!pendingCohostInvite) return;
    const invite = pendingCohostInvite;
    pendingCohostInvite = null;

    const modal = document.getElementById('cohostInviteModal');
    if (modal) modal.style.display = 'none';

    cohostRemoteBroadcasterId = String(invite.fromBroadcasterId);
    sendCohostMessage({
        type: 'cohost_accept',
        fromBroadcasterId: getBroadcasterId(),
        toBroadcasterId: invite.fromBroadcasterId
    });
    addMessage('系統', '已接受雙主播連線邀請');
}

function rejectCohostInvite() {
    if (!pendingCohostInvite) return;
    const invite = pendingCohostInvite;
    pendingCohostInvite = null;

    const modal = document.getElementById('cohostInviteModal');
    if (modal) modal.style.display = 'none';

    sendCohostMessage({
        type: 'cohost_end',
        fromBroadcasterId: getBroadcasterId(),
        toBroadcasterId: invite.fromBroadcasterId
    });
    cohostRemoteBroadcasterId = null;
    addMessage('系統', '已拒絕雙主播連線邀請');
}

function createCohostPeerConnection(remoteBroadcasterId, connectionId) {
    clearCohostRecoveryTimers();
    if (cohostPeerSession) {
        cohostPeerSession.close();
    } else if (cohostPeerConnection) {
        cohostPeerConnection.close();
    }

    cohostRemoteBroadcasterId = String(remoteBroadcasterId);
    cohostPeerConnection = new RTCPeerConnection(rtcConfiguration);
    cohostPeerSession = new LiveConnectionCore.PeerSession(cohostPeerConnection, connectionId);
    const activePeerConnection = cohostPeerConnection;
    const activePeerSession = cohostPeerSession;
    const activeRemoteBroadcasterId = cohostRemoteBroadcasterId;
    cohostRestartInProgress = false;
    cohostRestartAttempts = 0;
    cohostRemoteMediaStream = new MediaStream();
    cohostRemoteVideoTrackRoleById = new Map();
    cohostPeerConnection.ontrack = event => {
        if (cohostPeerConnection !== activePeerConnection ||
            cohostPeerSession !== activePeerSession ||
            activePeerSession.closed) {
            return;
        }
        if (event.track) {
            if (!cohostRemoteMediaStream.getTracks().some(track => track.id === event.track.id)) {
                cohostRemoteMediaStream.addTrack(event.track);
            }
            if (event.track.kind === 'video') {
                cohostRemoteVideoTrackId = event.track.id;
                const mid = event.transceiver && event.transceiver.mid;
                const role = cohostRemoteVideoRoles[mid];
                if (role && role !== 'inactive') {
                    cohostRemoteVideoTrackRoleById.set(event.track.id, role);
                }
            }
            event.track.addEventListener('ended', () => {
                if (cohostRemoteMediaStream) {
                    cohostRemoteMediaStream.removeTrack(event.track);
                    if (event.track.kind === 'video' && cohostRemoteVideoTrackId === event.track.id) {
                        cohostRemoteVideoTrackId = null;
                    }
                    cohostRemoteVideoTrackRoleById.delete(event.track.id);
                    updateLocalStreamComposition();
                }
            }, { once: true });
        }
        updateLocalStreamComposition();
    };

    cohostPeerConnection.onicecandidate = event => {
        if (event.candidate &&
            cohostPeerConnection === activePeerConnection &&
            cohostPeerSession === activePeerSession &&
            !activePeerSession.closed) {
            sendCohostMessage({
                type: 'cohost_ice',
                fromBroadcasterId: getBroadcasterId(),
                toBroadcasterId: activeRemoteBroadcasterId,
                candidate: typeof event.candidate.toJSON === 'function'
                    ? event.candidate.toJSON()
                    : event.candidate,
                connectionId: activePeerSession.connectionId
            });
        }
    };

    activePeerConnection.onconnectionstatechange = () => {
        if (cohostPeerConnection !== activePeerConnection ||
            cohostPeerSession !== activePeerSession ||
            activePeerSession.closed) {
            return;
        }
        const state = activePeerConnection.connectionState;
        if (state === 'connected') {
            clearCohostRecoveryTimers();
            cohostRestartInProgress = false;
            cohostRestartAttempts = 0;
            addMessage('系統', '雙主播視訊已連線');
        } else if (state === 'disconnected' || state === 'failed') {
            scheduleCohostRecovery(state === 'failed' ? 1000 : COHOST_RECOVERY_DELAY_MS);
        }
    };

    return cohostPeerConnection;
}

function clearCohostRecoveryTimers() {
    if (cohostRecoveryTimer) {
        clearTimeout(cohostRecoveryTimer);
        cohostRecoveryTimer = null;
    }
    if (cohostRestartTimeout) {
        clearTimeout(cohostRestartTimeout);
        cohostRestartTimeout = null;
    }
}

function scheduleCohostRecovery(delay) {
    if (cohostRecoveryTimer || !cohostPeerConnection || !cohostPeerSession) {
        return;
    }

    cohostRecoveryTimer = setTimeout(() => {
        cohostRecoveryTimer = null;
        if (!cohostPeerConnection || !cohostPeerSession ||
            cohostPeerSession.closed ||
            cohostPeerConnection.connectionState === 'connected') {
            return;
        }

        const localBroadcasterId = String(getBroadcasterId());
        const remoteBroadcasterId = String(cohostRemoteBroadcasterId || '');
        if (localBroadcasterId.localeCompare(remoteBroadcasterId) < 0) {
            restartCohostIce();
        } else {
            sendCohostMessage({
                type: 'cohost_restart_request',
                fromBroadcasterId: localBroadcasterId,
                toBroadcasterId: remoteBroadcasterId
            });
        }
    }, delay);
}

function handleCohostRestartRequest(data) {
    if (!cohostPeerConnection || !cohostPeerSession ||
        cohostPeerSession.closed ||
        cohostPeerConnection.connectionState === 'connected' ||
        String(data.fromBroadcasterId) !== String(cohostRemoteBroadcasterId)) {
        return;
    }

    if (String(getBroadcasterId()).localeCompare(String(cohostRemoteBroadcasterId)) < 0) {
        restartCohostIce();
    }
}

async function restartCohostIce() {
    const peerConnection = cohostPeerConnection;
    const peerSession = cohostPeerSession;
    const remoteBroadcasterId = cohostRemoteBroadcasterId;
    if (!peerConnection || !peerSession || peerSession.closed ||
        !remoteBroadcasterId || cohostRestartInProgress) {
        return;
    }

    if (String(getBroadcasterId()).localeCompare(String(remoteBroadcasterId)) >= 0) {
        return;
    }
    if (cohostRestartAttempts >= 2) {
        addMessage('系統', '雙主播連線仍不穩定，請重新邀請連線');
        return;
    }
    if (peerConnection.signalingState !== 'stable' ||
        !streamingSocket || streamingSocket.readyState !== WebSocket.OPEN) {
        scheduleCohostRecovery(2000);
        return;
    }

    cohostRestartInProgress = true;
    cohostRestartAttempts += 1;
    try {
        const offer = await peerSession.createLocalDescription('offer', { iceRestart: true });
        if (!offer || peerConnection !== cohostPeerConnection || peerSession !== cohostPeerSession) {
            cohostRestartInProgress = false;
            return;
        }

        if (!sendCohostMessage({
            type: 'cohost_offer',
            fromBroadcasterId: getBroadcasterId(),
            toBroadcasterId: remoteBroadcasterId,
            offer,
            videoTrackRoles: getVideoTrackRoles(peerConnection),
            connectionId: peerSession.connectionId
        })) {
            throw new Error('雙主播 ICE 重新連線訊息傳送失敗');
        }

        addMessage('系統', '雙主播連線不穩定，正在重新連接');
        cohostRestartTimeout = setTimeout(() => {
            cohostRestartTimeout = null;
            if (peerConnection !== cohostPeerConnection ||
                peerSession !== cohostPeerSession ||
                peerConnection.connectionState === 'connected') {
                return;
            }
            cohostRestartInProgress = false;
            if (cohostRestartAttempts < 2 && peerConnection.signalingState === 'stable') {
                scheduleCohostRecovery(1000);
            } else {
                addMessage('系統', '雙主播連線尚未恢復，請重新邀請連線');
            }
        }, COHOST_RESTART_TIMEOUT_MS);
    } catch (error) {
        cohostRestartInProgress = false;
        console.error('雙主播 ICE 重新連線失敗:', error);
        if (cohostRestartAttempts < 2 && peerConnection.signalingState === 'stable') {
            scheduleCohostRecovery(2000);
        } else {
            addMessage('系統', '雙主播連線重新建立失敗，請重新邀請連線');
        }
    }
}

// 送給對方主播的軌道：自己的鏡頭、螢幕與全部聲音(麥克風、螢幕、分頁)
function getCohostOutputTracks() {
    return {
        audio: getMixedAudioTracks().cohost,
        'cohost-camera': isVideoEnabled ? getEffectiveCameraVideoTrack() : null,
        'cohost-screen': getLiveTrack(currentScreenStream, 'video')
    };
}

async function updateCohostPeerConnectionTracks() {
    const peerConnection = cohostPeerConnection;
    const peerSession = cohostPeerSession;
    // 受邀方在處理完 offer 後才會取得通道，屆時會直接套用最新的軌道
    if (!peerConnection || !peerSession || peerSession.closed || !mediaSlots.has(peerConnection)) {
        return;
    }

    try {
        const previousRoles = JSON.stringify(getVideoTrackRoles(peerConnection));
        await syncMediaSlots(peerConnection, getCohostOutputTracks());
        if (JSON.stringify(getVideoTrackRoles(peerConnection)) !== previousRoles) {
            sendCohostTrackRoles();
        }
    } catch (error) {
        if (!peerSession.closed) {
            console.error('更新雙主播視訊軌道失敗:', error);
            addMessage('系統', '雙主播視訊軌道更新失敗');
        }
    }
}

function sendCohostTrackRoles() {
    if (!cohostPeerConnection || !cohostPeerSession) return;
    sendStreamingMessage({
        type: 'cohost_track_roles',
        fromBroadcasterId: getBroadcasterId(),
        toBroadcasterId: cohostRemoteBroadcasterId,
        videoTrackRoles: getVideoTrackRoles(cohostPeerConnection),
        connectionId: cohostPeerSession.connectionId
    });
}

function handleCohostTrackRoles(data) {
    if (!cohostPeerConnection || !cohostPeerSession ||
        String(data.fromBroadcasterId) !== String(cohostRemoteBroadcasterId) ||
        !cohostPeerSession.matchesConnection(data.connectionId)) {
        return;
    }
    cohostRemoteVideoRoles = data.videoTrackRoles || {};
    syncCohostRemoteVideoTrackRoles(cohostPeerConnection);
    updateLocalStreamComposition();
}

// 受邀方：依照邀請方建立通道的順序認領，並放入自己的軌道
async function claimCohostSlots(peerConnection) {
    const transceivers = peerConnection.getTransceivers();
    const slots = new Map(COHOST_SLOTS.map((name, index) => [name, transceivers[index]]));
    for (const transceiver of slots.values()) {
        transceiver.direction = 'sendrecv';
    }
    mediaSlots.set(peerConnection, slots);
    await syncMediaSlots(peerConnection, getCohostOutputTracks());
}

async function startCohostOffer(remoteBroadcasterId) {
    try {
        const peerConnection = createCohostPeerConnection(remoteBroadcasterId);
        addMediaSlots(peerConnection, COHOST_SLOTS, 'sendrecv', getCohostOutputTracks());
        const offer = await cohostPeerSession.createLocalDescription('offer');
        if (!offer) return;
        sendCohostMessage({
            type: 'cohost_offer',
            fromBroadcasterId: getBroadcasterId(),
            toBroadcasterId: remoteBroadcasterId,
            offer,
            videoTrackRoles: getVideoTrackRoles(peerConnection),
            connectionId: cohostPeerSession.connectionId
        });
    } catch (error) {
        console.error('建立雙主播 offer 失敗:', error);
        addMessage('系統', '雙主播連線建立失敗');
    }
}

function syncCohostRemoteVideoTrackRoles(peerConnection) {
    peerConnection.getTransceivers().forEach(transceiver => {
        if (transceiver.receiver.track.kind !== 'video' || transceiver.mid === null) {
            return;
        }
        const role = cohostRemoteVideoRoles[transceiver.mid];
        if (role && role !== 'inactive') {
            cohostRemoteVideoTrackRoleById.set(transceiver.receiver.track.id, role);
        } else if (role === 'inactive') {
            cohostRemoteVideoTrackRoleById.delete(transceiver.receiver.track.id);
        }
    });
}

async function handleCohostOffer(data) {
    try {
        const remoteBroadcasterId = String(data.fromBroadcasterId);
        const peerConnection = cohostPeerConnection &&
            cohostRemoteBroadcasterId === remoteBroadcasterId
            ? cohostPeerConnection
            : createCohostPeerConnection(remoteBroadcasterId, null);
        if (!cohostPeerSession) {
            cohostPeerSession = new LiveConnectionCore.PeerSession(peerConnection, null);
        }
        const activePeerSession = cohostPeerSession;
        const earlyCandidates = pendingCohostIceCandidates.filter(candidate =>
            candidate.fromBroadcasterId === remoteBroadcasterId &&
            candidate.connectionId === data.connectionId
        );
        pendingCohostIceCandidates = pendingCohostIceCandidates.filter(candidate =>
            candidate.fromBroadcasterId !== remoteBroadcasterId
        );
        cohostRemoteVideoRoles = data.videoTrackRoles || {};
        for (const candidate of earlyCandidates) {
            await activePeerSession.addRemoteCandidate(candidate.candidate, candidate.connectionId);
        }
        const applied = await activePeerSession.setRemoteDescription(data.offer, data.connectionId);
        if (!applied) return;
        syncCohostRemoteVideoTrackRoles(peerConnection);
        if (!mediaSlots.has(peerConnection)) {
            await claimCohostSlots(peerConnection);
        }
        updateLocalStreamComposition();
        const answer = await activePeerSession.createLocalDescription('answer');
        if (!answer) return;
        sendCohostMessage({
            type: 'cohost_answer',
            fromBroadcasterId: getBroadcasterId(),
            toBroadcasterId: data.fromBroadcasterId,
            answer,
            videoTrackRoles: getVideoTrackRoles(peerConnection),
            connectionId: activePeerSession.connectionId
        });
    } catch (error) {
        console.error('處理雙主播 offer 失敗:', error);
        addMessage('系統', '雙主播連線建立失敗');
    }
}

async function handleCohostAnswer(data) {
    if (!cohostPeerSession) return;
    try {
        cohostRemoteVideoRoles = data.videoTrackRoles || {};
        const applied = await cohostPeerSession.setRemoteDescription(data.answer, data.connectionId);
        if (applied && cohostPeerConnection) {
            syncCohostRemoteVideoTrackRoles(cohostPeerConnection);
            updateLocalStreamComposition();
        }
    } catch (error) {
        console.error('處理雙主播 answer 失敗:', error);
    }
}

async function handleCohostIce(data) {
    if (!data.candidate ||
        String(data.fromBroadcasterId) !== String(cohostRemoteBroadcasterId)) {
        return;
    }
    if (!cohostPeerSession) {
        pendingCohostIceCandidates.push(data);
        return;
    }
    try {
        await cohostPeerSession.addRemoteCandidate(data.candidate, data.connectionId);
    } catch (error) {
        console.error('處理雙主播 ICE 候選失敗:', error);
    }
}

function endCohost(notifyOther = true) {
    if (notifyOther && cohostRemoteBroadcasterId) {
        sendCohostMessage({
            type: 'cohost_end',
            fromBroadcasterId: getBroadcasterId(),
            toBroadcasterId: cohostRemoteBroadcasterId
        });
    }
    clearCohostRecoveryTimers();
    cohostRestartInProgress = false;
    cohostRestartAttempts = 0;
    if (cohostPeerSession) cohostPeerSession.close();
    cohostPeerConnection = null;
    cohostPeerSession = null;
    cohostRemoteMediaStream = null;
    cohostRemoteVideoTrackId = null;
    cohostRemoteVideoRoles = {};
    cohostRemoteVideoTrackRoleById.clear();
    cohostRemoteBroadcasterId = null;
    pendingCohostIceCandidates = [];
    const remoteVideo = document.getElementById('cohostVideo');
    if (remoteVideo) remoteVideo.srcObject = null;
    const cohostPipVideo = document.getElementById('cohostPipVideo');
    if (cohostPipVideo) cohostPipVideo.srcObject = null;
    const cohostPipWrapper = document.getElementById('cohostPipWrapper');
    if (cohostPipWrapper) cohostPipWrapper.style.display = 'none';
    const panel = document.getElementById('cohostVideoPanel');
    if (panel) panel.style.display = 'none';
    const container = document.querySelector('.video-container');
    if (container) container.classList.remove('cohost-active');
    updateLocalStreamComposition();
    addMessage('系統', '已結束雙主播連線');
}

window.inviteCohost = inviteCohost;
window.endCohost = endCohost;
window.acceptCohostInvite = acceptCohostInvite;
window.rejectCohostInvite = rejectCohostInvite;

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('cohostAcceptBtn')?.addEventListener('click', acceptCohostInvite);
    document.getElementById('cohostRejectBtn')?.addEventListener('click', rejectCohostInvite);
});

// 顯示禮物特效
function showGiftEffect(giftType, senderName) {
    const container = document.getElementById('giftEffectContainer');
    if (!container) return;
    
    const giftImages = {
        'heart': 'https://cdn-icons-png.flaticon.com/512/833/833472.png',
        'rocket': 'images/firece.png',
        'diamond': 'images/diamond.png',
        'car': 'images/runcar.png'
    };
    
    const imgUrl = giftImages[giftType];
    if (!imgUrl) return;
    
    const effectDiv = document.createElement('div');
    effectDiv.className = 'gift-animation';
    
    // 為愛心添加特殊樣式類
    if (giftType === 'heart') {
        effectDiv.classList.add('heart-effect');
    }
    
    effectDiv.innerHTML = `
        <img src="${imgUrl}" alt="${giftType}">
        <div class="sender-info">${senderName} 送出禮物</div>
    `;
    
    container.appendChild(effectDiv);
    
    // 動畫結束後移除元素
    setTimeout(() => {
        effectDiv.remove();
    }, 3000);
}
