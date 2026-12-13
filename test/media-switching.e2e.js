// 端對端測試：鏡頭 / 麥克風 / 螢幕畫面 / 分頁聲音 四個來源切換時必須互不影響。
//
// 用真的 Chrome 開啟主持人與觀眾頁面，並以可辨識的假來源取代裝置：
//   鏡頭 = 綠色(第二支為黃色)、螢幕 = 紅色 + 900Hz、麥克風 = 440Hz(第二支 600Hz)、分頁聲音 = 1400Hz
//   第二位主持人的聲音使用不同頻率(b-mic / b-screen / b-tab)，以分辨聲音是誰的
// 再從「觀眾端收到的畫面顏色與聲音頻率」判斷結果。
//
// 執行：npm run test:e2e   (可用 CHROME_PATH 指定瀏覽器位置)
const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const WebSocket = require('ws');

const ROOT = process.env.APP_ROOT || path.join(__dirname, '..');
const PORT = 32131;
const CDP_PORT = 32132;
const BASE_URL = `http://localhost:${PORT}`;
const VERBOSE = process.argv.includes('--verbose');

const CHROME = [
    process.env.CHROME_PATH,
    'C:/Program Files/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Google/Chrome/Application/chrome.exe',
    'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium'
].find(candidate => candidate && fs.existsSync(candidate));

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

// ---------- 注入頁面的程式 ----------

function installFakeMedia(isSecondHost) {
    const tones = isSecondHost
        ? { mic1: 520, mic2: 680, screen: 1100, tab: 1700 }
        : { mic1: 440, mic2: 600, screen: 900, tab: 1400 };
    const contexts = [];
    function videoTrack(color, width, height) {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        let frame = 0;
        const draw = () => {
            frame += 1;
            ctx.fillStyle = color;
            ctx.fillRect(0, 0, width, height);
            // 左上角的移動方塊，用來判斷畫面是否還在更新
            ctx.fillStyle = '#fff';
            ctx.fillRect((frame * 8) % (width / 2), 0, width / 10, height / 10);
        };
        draw();
        setInterval(draw, 50);
        return canvas.captureStream(20).getVideoTracks()[0];
    }
    function audioTrack(frequency) {
        const ctx = new AudioContext();
        contexts.push(ctx);
        const oscillator = ctx.createOscillator();
        const gain = ctx.createGain();
        const destination = ctx.createMediaStreamDestination();
        oscillator.frequency.value = frequency;
        gain.gain.value = 0.2;
        oscillator.connect(gain).connect(destination);
        oscillator.start();
        return destination.stream.getAudioTracks()[0];
    }
    const deviceOf = constraint => {
        const id = constraint && constraint.deviceId;
        return { exact: id && id.exact, ideal: id && (id.ideal || (typeof id === 'string' ? id : '')) };
    };
    // 與手機相同：第一支是前鏡頭，第二支是後鏡頭
    const deviceList = [
        { kind: 'videoinput', deviceId: 'cam1', label: 'cam1', facing: 'user' },
        { kind: 'videoinput', deviceId: 'cam2', label: 'cam2', facing: 'environment' },
        { kind: 'audioinput', deviceId: 'mic1', label: 'mic1' },
        { kind: 'audioinput', deviceId: 'mic2', label: 'mic2' },
        { kind: 'audiooutput', deviceId: 'default', label: 'default' },
        { kind: 'audiooutput', deviceId: 'speaker2', label: 'speaker2' }
    ];
    window.__fake = {
        displayMode: 'screen', denyCamera: false, denyDisplay: false, lastDisplay: null, gumCalls: [],
        unplugged: [], // 已拔除的裝置
        busy: []       // 被其他程式占用的裝置
    };
    const available = kind => deviceList.filter(device => device.kind === kind && !window.__fake.unplugged.includes(device.deviceId));
    // 依照瀏覽器的規則挑選裝置：exact 必須符合；其餘條件只是偏好，不符合的項目越少越優先，同分取第一個
    const pickDevice = (kind, constraint) => {
        const wanted = deviceOf(constraint);
        const candidates = available(kind).filter(device => !wanted.exact || device.deviceId === wanted.exact);
        if (!candidates.length) {
            throw wanted.exact
                ? Object.assign(new Error('no match'), { name: 'OverconstrainedError', constraint: 'deviceId' })
                : new DOMException('no device', 'NotFoundError');
        }
        const distance = device =>
            (wanted.ideal && device.deviceId !== wanted.ideal ? 1 : 0) +
            (constraint.facingMode && device.facing !== constraint.facingMode ? 1 : 0);
        const chosen = candidates.reduce((best, device) => distance(device) < distance(best) ? device : best);
        if (window.__fake.busy.includes(chosen.deviceId)) {
            throw new DOMException('in use', 'NotReadableError');
        }
        return chosen;
    };
    const fromDevice = (track, device) => {
        track.getSettings = () => ({ deviceId: device.deviceId });
        Object.defineProperty(track, 'label', { value: device.label });
        return track;
    };
    const sinks = new WeakMap();
    HTMLMediaElement.prototype.setSinkId = async function (id) { sinks.set(this, id); };
    Object.defineProperty(HTMLMediaElement.prototype, 'sinkId', { get() { return sinks.get(this) || ''; } });
    const devices = navigator.mediaDevices;
    devices.enumerateDevices = async () => ['videoinput', 'audioinput', 'audiooutput'].flatMap(available);
    devices.getUserMedia = async constraints => {
        window.__fake.gumCalls.push(constraints);
        if (constraints.video && window.__fake.denyCamera) {
            throw new DOMException('no camera', 'NotFoundError');
        }
        const tracks = [];
        if (constraints.video) {
            const device = pickDevice('videoinput', constraints.video);
            tracks.push(fromDevice(videoTrack(device.deviceId === 'cam2' ? '#ffff00' : '#00c000', 640, 480), device));
        }
        if (constraints.audio) {
            const device = pickDevice('audioinput', constraints.audio);
            tracks.push(fromDevice(audioTrack(device.deviceId === 'mic2' ? tones.mic2 : tones.mic1), device));
        }
        return new MediaStream(tracks);
    };
    devices.getDisplayMedia = async () => {
        if (window.__fake.denyDisplay) {
            throw new DOMException('denied', 'NotAllowedError');
        }
        const isTab = window.__fake.displayMode === 'tab';
        const stream = new MediaStream([
            videoTrack(isTab ? '#0000ff' : '#e00000', 1280, 720),
            audioTrack(isTab ? tones.tab : tones.screen)
        ]);
        window.__fake.lastDisplay = stream;
        return stream;
    };
}

// 列出 video 元素目前播放的聲音來源
async function measureAudio(video) {
    const audio = [];
    const audioTracks = video && video.srcObject ? video.srcObject.getAudioTracks().filter(t => t.readyState === 'live') : [];
    if (audioTracks.length) {
        const context = new AudioContext();
        await context.resume();
        const analyser = context.createAnalyser();
        analyser.fftSize = 8192;
        analyser.smoothingTimeConstant = 0;
        context.createMediaStreamSource(new MediaStream(audioTracks)).connect(analyser);
        await new Promise(resolve => setTimeout(resolve, 500));
        const data = new Float32Array(analyser.frequencyBinCount);
        analyser.getFloatFrequencyData(data);
        const level = frequency => {
            const bin = Math.round(frequency / (context.sampleRate / analyser.fftSize));
            return Math.max(...data.slice(bin - 2, bin + 3));
        };
        for (const [name, frequency] of [['mic', 440], ['mic2', 600], ['screen', 900], ['tab', 1400],
            ['b-mic', 520], ['b-screen', 1100], ['b-tab', 1700]]) {
            if (level(frequency) > -50) audio.push(name);
        }
        await context.close();
    }
    return audio.join('+') || 'none';
}

async function measureViewer() {
    const names = [['camera', 0, 192, 0], ['camera2', 255, 255, 0], ['screen', 224, 0, 0], ['tab', 0, 0, 255]];
    const canvas = document.createElement('canvas');
    canvas.width = 64;
    canvas.height = 36;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const visible = video => video && video.srcObject && video.getClientRects().length > 0 &&
        getComputedStyle(video).visibility !== 'hidden';
    const grab = video => {
        ctx.fillStyle = '#000';
        ctx.fillRect(0, 0, 64, 36);
        if (video.videoWidth) ctx.drawImage(video, 0, 0, 64, 36);
        const pixel = ctx.getImageData(32, 28, 1, 1).data;
        const bar = Array.from(ctx.getImageData(0, 1, 40, 1).data).map(v => v >> 5).join('');
        return { pixel, bar };
    };
    const inspect = async video => {
        if (!visible(video)) return 'none';
        const bars = new Set();
        let pixel;
        for (let i = 0; i < 8; i += 1) {
            const shot = grab(video);
            pixel = shot.pixel;
            bars.add(shot.bar);
            await new Promise(resolve => setTimeout(resolve, 100));
        }
        if (pixel[0] < 40 && pixel[1] < 40 && pixel[2] < 40) return 'none';
        const match = names.find(([, r, g, b]) =>
            Math.abs(pixel[0] - r) + Math.abs(pixel[1] - g) + Math.abs(pixel[2] - b) < 170);
        return `${match ? match[0] : `rgb(${pixel.slice(0, 3)})`}${bars.size > 2 ? '' : '(frozen)'}`;
    };
    const main = document.getElementById('remoteVideo');
    const others = Array.from(document.querySelectorAll('#streamVideo video, #pipVideo'))
        .filter(video => video !== main);
    const mainResult = await inspect(main);
    const pipResults = [];
    for (const video of new Set(others)) {
        const result = await inspect(video);
        if (result !== 'none') pipResults.push(result);
    }

    return {
        main: mainResult,
        pip: pipResults.sort().join('+') || 'none',
        audio: await window.__measureAudio(main),
        muted: Boolean(main && main.muted)
    };
}

// ---------- Chrome DevTools Protocol ----------

function getJson(url, method = 'GET') {
    return new Promise((resolve, reject) => {
        const request = http.request(url, { method }, response => {
            let body = '';
            response.on('data', chunk => { body += chunk; });
            response.on('end', () => {
                try { resolve(JSON.parse(body)); } catch (error) { reject(error); }
            });
        });
        request.on('error', reject);
        request.end();
    });
}

async function waitFor(check, label, timeoutMs = 20000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            const value = await check();
            if (value) return value;
        } catch { /* 尚未就緒 */ }
        await sleep(200);
    }
    throw new Error(`等待逾時：${label}`);
}

const openPages = new Set();

async function openPage(participant, url) {
    const target = await getJson(`http://127.0.0.1:${CDP_PORT}/json/new?about:blank`, 'PUT');
    const socket = new WebSocket(target.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
        socket.once('open', resolve);
        socket.once('error', reject);
    });
    let nextId = 0;
    const pending = new Map();
    const page = { errors: [] };
    socket.on('message', raw => {
        const message = JSON.parse(raw);
        if (message.id) {
            pending.get(message.id)?.(message);
            pending.delete(message.id);
        } else if (message.method === 'Runtime.exceptionThrown') {
            const details = message.params.exceptionDetails;
            page.errors.push(details.exception?.description || details.text);
        } else if (message.method === 'Runtime.consoleAPICalled' && message.params.type === 'error') {
            page.errors.push(message.params.args.map(arg => arg.description || arg.value).join(' '));
        }
    });
    const send = (method, params = {}) => new Promise(resolve => {
        nextId += 1;
        pending.set(nextId, resolve);
        socket.send(JSON.stringify({ id: nextId, method, params }));
    });
    page.evaluate = async expression => {
        const response = await send('Runtime.evaluate', {
            expression, awaitPromise: true, returnByValue: true, userGesture: true
        });
        if (response.result?.exceptionDetails) {
            const details = response.result.exceptionDetails;
            throw new Error(details.exception?.description || details.text);
        }
        return response.result?.result?.value;
    };
    page.measure = () => page.evaluate(`(${measureViewer})()`);
    page.reload = async () => {
        await page.evaluate('window.__beforeReload = true');
        await send('Page.reload');
        await waitFor(() => page.evaluate('!window.__beforeReload && isStreaming'), '重新整理後恢復直播');
    };
    page.close = async () => {
        openPages.delete(page);
        await send('Page.close');
        socket.close();
    };
    await send('Runtime.enable');
    await send('Page.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', {
        source: `(${installFakeMedia})(${Boolean(participant.secondHost)});
            window.__measureAudio = ${measureAudio};
            if (location.protocol.startsWith('http')) {
                localStorage.clear();
                sessionStorage.setItem('currentUser', ${JSON.stringify(JSON.stringify(participant))});
            }
            ${participant.denyCamera ? 'window.__fake.denyCamera = true;' : ''}`
    });
    await send('Page.navigate', { url });
    openPages.add(page);
    return page;
}

const openHost = (id, extra = {}) => openPage(
    { id, displayName: id, role: 'host', ...extra },
    `${BASE_URL}/livestream_platform.html?broadcaster=${id}`
);
const openViewer = (id, hostId) => openPage(
    { id, displayName: id, role: 'viewer' },
    `${BASE_URL}/viewer.html?streamer=${hostId}`
);

// ---------- 斷言 ----------

let failures = 0;
async function expectViewer(viewer, label, expected) {
    let actual;
    // 給畫面切換一點時間；只要在期限內穩定到預期狀態即可
    for (let attempt = 0; attempt < 4; attempt += 1) {
        await sleep(1000);
        actual = await viewer.measure();
        if (Object.keys(expected).every(key => actual[key] === expected[key])) break;
    }
    const ok = Object.keys(expected).every(key => actual[key] === expected[key]);
    if (!ok) failures += 1;
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}`);
    if (!ok) {
        console.log(`        預期 ${JSON.stringify(expected)}`);
        console.log(`        實際 ${JSON.stringify(actual)}`);
    }
}
function check(label, ok, detail = '') {
    if (!ok) failures += 1;
    console.log(`${ok ? '  ok  ' : ' FAIL '} ${label}${ok ? '' : ` ${detail}`}`);
}

async function expectCohostAudio(host, label, expected) {
    let actual;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        await sleep(1000);
        actual = await host.evaluate('window.__measureAudio(document.getElementById("cohostVideo"))');
        if (actual === expected) break;
    }
    check(label, actual === expected, `預期 ${expected}，實際 ${actual}`);
}

const view = (main, pip, audio) => ({ main, pip, audio, muted: false });

// ---------- 情境 ----------

async function startPair(hostId, extra) {
    const host = await openHost(hostId, extra);
    await waitFor(() => host.evaluate('isStreaming'), '主持人開始直播');
    await sleep(1500);
    const viewer = await openViewer(`${hostId}-viewer`, hostId);
    await waitFor(() => viewer.evaluate('peerConnection && peerConnection.connectionState === "connected"'), '觀眾連線');
    return { host, viewer };
}

const actions = {
    camera: host => host.evaluate('toggleVideo()'),
    mic: host => host.evaluate('toggleAudio()'),
    screen: host => host.evaluate('window.__fake.displayMode = "screen"; shareScreen()'),
    tab: host => host.evaluate('window.__fake.displayMode = "tab"; toggleTabAudio()')
};

const scenarios = {
    // 走過所有 16 種開關組合(格雷碼順序，每一步只切換一個來源)，每一步都檢查四個來源
    async matrix() {
        const { host, viewer } = await startPair('matrix');
        const state = { camera: true, mic: false, screen: false, tab: false };
        const expected = () => view(
            state.screen ? 'screen' : state.camera ? 'camera' : 'none',
            state.screen && state.camera ? 'camera' : 'none',
            [state.mic && 'mic', state.screen && 'screen', state.tab && 'tab'].filter(Boolean).join('+') || 'none'
        );
        const describe = () => Object.keys(state).filter(key => state[key]).join('+') || '全部關閉';
        await expectViewer(viewer, `開播預設 → ${describe()}`, expected());
        await viewer.evaluate('window.__firstPeer = peerConnection; true');
        const steps = [
            'mic', 'screen', 'mic', 'tab', 'mic', 'screen', 'mic', 'camera',
            'mic', 'screen', 'mic', 'tab', 'mic', 'screen', 'mic', 'camera'
        ];
        for (const step of steps) {
            await actions[step](host);
            state[step] = !state[step];
            await expectViewer(viewer, `切換 ${step.padEnd(6)} → ${describe()}`, expected());
        }
        check('全程沿用同一條 WebRTC 連線', await viewer.evaluate('window.__firstPeer === peerConnection'));
        return { host, viewer };
    },

    async devices() {
        const { host, viewer } = await startPair('devices');
        await actions.mic(host);
        await actions.screen(host);
        await actions.tab(host);
        await expectViewer(viewer, '四個來源全開', view('screen', 'camera', 'mic+screen+tab'));
        await host.evaluate('document.getElementById("cameraSelect").value = "cam2"; switchVideoDevice()');
        await expectViewer(viewer, '分享螢幕中換鏡頭', view('screen', 'camera2', 'mic+screen+tab'));
        await host.evaluate('document.getElementById("microphoneSelect").value = "mic2"; switchAudioDevice()');
        await expectViewer(viewer, '分享分頁聲音中換麥克風', view('screen', 'camera2', 'mic2+screen+tab'));
        await host.evaluate('document.getElementById("qualitySelect").value = "480"; changeQuality()');
        await expectViewer(viewer, '分享螢幕中換畫質', view('screen', 'camera2', 'mic2+screen+tab'));
        await actions.screen(host);
        await expectViewer(viewer, '停止螢幕後回到新鏡頭', view('camera2', 'none', 'mic2+tab'));
        const late = await openViewer('devices-late', 'devices');
        await expectViewer(late, '中途加入的觀眾看到相同內容', view('camera2', 'none', 'mic2+tab'));
        await late.close();
        return { host, viewer };
    },

    // 切換裝置時的意外狀況：占用、拔除、清單更新、鏡頭關閉中
    async deviceFaults() {
        const { host, viewer } = await startPair('faults');
        const select = (id, value, handler) => host.evaluate(
            `document.getElementById("${id}").value = "${value}"; ${handler}()`);
        const selected = id => host.evaluate(`document.getElementById("${id}").value`);
        const refresh = () => host.evaluate('initializeDeviceSelectors(true)');
        await actions.mic(host);
        await host.evaluate('window.__fake.busy = ["cam2", "mic2"]; true');
        await select('cameraSelect', 'cam2', 'switchVideoDevice');
        await select('microphoneSelect', 'mic2', 'switchAudioDevice');
        await expectViewer(viewer, '選到被占用的裝置時維持原本的裝置', view('camera', 'none', 'mic'));
        check('選單恢復為實際使用中的裝置',
            await selected('cameraSelect') === 'cam1' && await selected('microphoneSelect') === 'mic1');
        await host.evaluate('window.__fake.busy = []; true');
        await actions.camera(host);
        await select('cameraSelect', 'cam2', 'switchVideoDevice');
        await expectViewer(viewer, '鏡頭關閉時更換鏡頭不會自動開啟', view('none', 'none', 'mic'));
        await actions.camera(host);
        await expectViewer(viewer, '重新開啟後使用新選的鏡頭', view('camera2', 'none', 'mic'));
        await host.evaluate('window.__fake.unplugged = ["cam1"]; true');
        await refresh();
        await host.evaluate('window.__fake.unplugged = []; true');
        await refresh();
        check('清單更新後仍顯示使用中的裝置', await selected('cameraSelect') === 'cam2');
        await host.evaluate(`window.__fake.unplugged = ["cam2"];
            currentCameraStream.getTracks().forEach(track => { track.stop(); track.dispatchEvent(new Event('ended')); }); true`);
        await actions.camera(host);
        await expectViewer(viewer, '清單尚未更新就拔除鏡頭，改用其他鏡頭', view('camera', 'none', 'mic'));
        check('選單顯示實際改用的鏡頭', await selected('cameraSelect') === 'cam1');
        await select('audioOutputSelect', 'speaker2', 'switchAudioOutput');
        check('音訊輸出套用到對方主播的聲音',
            await host.evaluate('document.getElementById("cohostVideo").sinkId') === 'speaker2');
        return { host, viewer };
    },

    // 使用者按瀏覽器內建的「停止共用」，或在選擇視窗按取消
    async browserStop() {
        const { host, viewer } = await startPair('stop');
        const endDisplay = () => host.evaluate(`window.__fake.lastDisplay.getTracks().forEach(track => {
            track.stop(); track.dispatchEvent(new Event('ended'));
        })`);
        await actions.mic(host);
        await actions.tab(host);
        await actions.screen(host);
        await expectViewer(viewer, '鏡頭+麥克風+螢幕+分頁聲音', view('screen', 'camera', 'mic+screen+tab'));
        await endDisplay();
        await expectViewer(viewer, '瀏覽器停止螢幕共用', view('camera', 'none', 'mic+tab'));
        await actions.tab(host);
        await expectViewer(viewer, '關閉分頁聲音', view('camera', 'none', 'mic'));
        await actions.tab(host);
        await endDisplay();
        await expectViewer(viewer, '瀏覽器停止分頁共用', view('camera', 'none', 'mic'));
        check('分頁聲音按鈕恢復為關閉', await host.evaluate('document.getElementById("tabAudioBtn").dataset.state') === 'off');
        await host.evaluate('window.__fake.denyDisplay = true; true');
        await actions.screen(host);
        await actions.tab(host);
        await expectViewer(viewer, '取消選擇視窗不影響其他來源', view('camera', 'none', 'mic'));
        check('取消後按鈕維持關閉', await host.evaluate(
            'document.getElementById("screenBtn").dataset.state + document.getElementById("tabAudioBtn").dataset.state') === 'offoff');
        return { host, viewer };
    },

    async rapid() {
        const { host, viewer } = await startPair('rapid');
        await host.evaluate(`window.__fake.displayMode = 'screen';
            toggleVideo(); toggleAudio(); shareScreen(); toggleVideo(); toggleVideo(); toggleVideo(); true`);
        await expectViewer(viewer, '連續快速切換後狀態正確', view('screen', 'camera', 'mic+screen'));
        await host.evaluate('shareScreen(); toggleAudio(); toggleVideo(); toggleVideo(); true');
        await expectViewer(viewer, '再次快速切換', view('camera', 'none', 'none'));
        return { host, viewer };
    },

    async viewerMute() {
        const { host, viewer } = await startPair('mute');
        await actions.mic(host);
        await expectViewer(viewer, '麥克風開啟', view('camera', 'none', 'mic'));
        await viewer.evaluate('toggleRemoteAudio()');
        await actions.screen(host);
        await sleep(1500);
        await expectViewer(viewer, '主持人切換時保留觀眾自己按的靜音', { main: 'screen', muted: true });
        return { host, viewer };
    },

    async noCamera() {
        const { host, viewer } = await startPair('nocam', { denyCamera: true });
        await actions.mic(host);
        await expectViewer(viewer, '沒有鏡頭仍可只用麥克風', view('none', 'none', 'mic'));
        await actions.screen(host);
        await expectViewer(viewer, '沒有鏡頭仍可分享螢幕', view('screen', 'none', 'mic+screen'));
        return { host, viewer };
    },

    async cohost() {
        const { host, viewer } = await startPair('hosta');
        const other = await openHost('hostb', { secondHost: true });
        await waitFor(() => other.evaluate('isStreaming'), '第二位主持人開始直播');
        await sleep(1500);
        const otherViewer = await openViewer('hostb-viewer', 'hostb');
        await waitFor(() => otherViewer.evaluate('peerConnection && peerConnection.connectionState === "connected"'), '第二位觀眾連線');
        await host.evaluate('inviteCohost("hostb")');
        await waitFor(() => other.evaluate('Boolean(pendingCohostInvite)'), '收到連線邀請');
        await other.evaluate('acceptCohostInvite()');
        await waitFor(() => host.evaluate('cohostPeerConnection && cohostPeerConnection.connectionState === "connected"'), '雙主播連線');
        await expectViewer(viewer, '雙主播：兩邊鏡頭', view('camera', 'camera', 'none'));

        await actions.mic(other);
        await expectCohostAudio(host, '主持人 A 聽到 B 的麥克風', 'b-mic');
        await expectViewer(viewer, 'A 的觀眾聽到 B 的麥克風', view('camera', 'camera', 'b-mic'));
        await actions.screen(other);
        await actions.tab(other);
        await expectCohostAudio(host, '主持人 A 聽到 B 的麥克風、螢幕與分頁聲音', 'b-mic+b-screen+b-tab');
        await expectViewer(viewer, 'A 的觀眾聽到 B 的全部聲音', view('screen', 'camera+camera', 'b-mic+b-screen+b-tab'));

        await actions.mic(host);
        await actions.screen(host);
        await actions.tab(host);
        await expectCohostAudio(other, '主持人 B 聽到 A 的全部聲音，且沒有自己的回音', 'mic+screen+tab');
        await expectCohostAudio(host, '主持人 A 沒有自己的回音', 'b-mic+b-screen+b-tab');
        const everything = 'mic+screen+tab+b-mic+b-screen+b-tab';
        await expectViewer(viewer, 'A 的觀眾聽到雙方全部聲音', view('screen', 'camera+camera+screen', everything));
        await expectViewer(otherViewer, 'B 的觀眾聽到雙方全部聲音', view('screen', 'camera+camera+screen', everything));

        await actions.mic(other);
        await expectCohostAudio(host, 'B 關麥克風後，B 的螢幕與分頁聲音仍在', 'b-screen+b-tab');
        await actions.screen(host);
        await actions.screen(other);
        await expectViewer(viewer, '雙方停止螢幕', view('camera', 'camera', 'mic+tab+b-tab'));
        await actions.camera(other);
        await expectViewer(viewer, '對方關閉鏡頭', view('camera', 'none', 'mic+tab+b-tab'));
        await actions.camera(other);
        await expectViewer(viewer, '對方重新開啟鏡頭', view('camera', 'camera', 'mic+tab+b-tab'));
        await host.evaluate('endCohost()');
        await expectViewer(viewer, '結束雙主播後只剩自己的來源', view('camera', 'none', 'mic+tab'));
        await expectViewer(otherViewer, '對方的觀眾也只剩對方的來源', view('camera', 'none', 'b-tab'));
        await other.close();
        return { host, viewer };
    },

    // 邀請、接受後一定要連得上，不受先前連線或其他邀請影響
    async cohostInvite() {
        const hosts = {};
        for (const id of ['inva', 'invb', 'invc']) {
            hosts[id] = await openHost(id);
            await waitFor(() => hosts[id].evaluate('isStreaming'), `${id} 開始直播`);
        }
        const { inva: a, invb: b, invc: c } = hosts;
        const viewer = await openViewer('inva-viewer', 'inva');
        await sleep(2500);
        const linked = async (page, id) => page.evaluate(`Boolean(cohostPeerConnection) &&
            cohostPeerConnection.connectionState === 'connected' && cohostRemoteBroadcasterId === '${id}' &&
            document.getElementById('cohostVideoPanel').style.display === 'block' &&
            document.getElementById('cohostVideo').videoWidth > 0`);
        const idle = page => page.evaluate(`!cohostPeerConnection &&
            document.getElementById('cohostVideoPanel').style.display === 'none'`);
        const expectState = async (label, test) => {
            let ok = false;
            for (let attempt = 0; attempt < 40 && !ok; attempt += 1) {
                await sleep(200);
                ok = await test();
            }
            check(label, ok);
        };
        const expectLinked = label => expectState(label,
            async () => await linked(a, 'invb') && await linked(b, 'inva'));
        const invited = (page, from) => waitFor(() => page.evaluate(
            `pendingCohostInvite && pendingCohostInvite.fromBroadcasterId === '${from}'`), '收到連線邀請');
        const invite = async (from, fromId, to, toId) => {
            await from.evaluate(`inviteCohost('${toId}')`);
            await invited(to, fromId);
        };
        const accept = page => page.evaluate('document.getElementById("cohostAcceptBtn").click()');

        await invite(a, 'inva', b, 'invb');
        await accept(b);
        await expectLinked('第一次邀請');
        await a.reload();
        await expectState('邀請方重新整理後，對方不會留下停住的畫面', () => idle(b));
        await invite(a, 'inva', b, 'invb');
        await accept(b);
        await expectLinked('邀請方重新整理後再邀請');
        await b.reload();
        await invite(a, 'inva', b, 'invb');
        await accept(b);
        await expectLinked('受邀方重新整理後再邀請');
        await invite(b, 'invb', a, 'inva');
        await accept(a);
        await expectLinked('連線中換另一方重新邀請');
        await a.evaluate('cohostPeerSession.close(); true'); // 只有一邊知道連線已經中斷
        await invite(a, 'inva', b, 'invb');
        await accept(b);
        await expectLinked('單方面中斷後再邀請');

        await invite(c, 'invc', a, 'inva');
        await a.evaluate('document.getElementById("cohostRejectBtn").click()');
        await sleep(1000);
        await expectLinked('連線中拒絕第三位主持人的邀請，不影響目前連線');
        await a.evaluate('endCohost()');
        await expectState('結束後雙方都恢復單人直播', async () => await idle(a) && await idle(b));
        await expectViewer(viewer, '觀眾端恢復單一畫面', view('camera', 'none', 'none'));

        await invite(a, 'inva', b, 'invb');
        await invite(b, 'invb', a, 'inva');
        await Promise.all([accept(a), accept(b)]);
        await expectLinked('雙方互相邀請並同時接受');
        await a.evaluate('endCohost()');
        await expectState('再次結束', async () => await idle(a) && await idle(b));
        await invite(a, 'inva', b, 'invb');
        await invite(b, 'invb', a, 'inva');
        await accept(b);
        await expectLinked('雙方互相邀請，其中一方接受');
        check('另一方的邀請視窗自動關閉',
            await a.evaluate('document.getElementById("cohostInviteModal").style.display') === 'none');

        await invite(c, 'invc', a, 'inva');
        await accept(a);
        await expectState('連線中改接受第三位主持人', async () =>
            await linked(a, 'invc') && await linked(c, 'inva') && await idle(b));
        await a.evaluate('endCohost()');
        await expectState('結束與第三位主持人的連線', async () => await idle(a) && await idle(c));

        await invite(a, 'inva', b, 'invb');
        await accept(b);
        await expectLinked('再次與第二位主持人連線');
        await invite(a, 'inva', c, 'invc');
        await accept(c);
        await expectState('連線中邀請第三位主持人並被接受', async () =>
            await linked(a, 'invc') && await linked(c, 'inva') && await idle(b));
        await actions.camera(a);
        await a.evaluate('endCohost()');
        await expectState('鏡頭關閉時結束連線，對方畫面也會收起', async () => await idle(a) && await idle(c));
        await actions.camera(a);

        await invite(a, 'inva', b, 'invb');
        await b.evaluate('streamingSocket.close(); document.getElementById("cohostAcceptBtn").click()');
        check('信令中斷時按接受，邀請不會消失', await b.evaluate(
            'Boolean(pendingCohostInvite) && document.getElementById("cohostInviteModal").style.display === "flex"'));
        await waitFor(() => b.evaluate('streamingSocket && streamingSocket.readyState === 1'), '信令重新連線');
        await sleep(500);
        await accept(b);
        await expectLinked('信令恢復後再按接受');
        return { host: a, viewer };
    }
};

async function main() {
    if (!CHROME) {
        console.log('找不到 Chrome / Edge，請以 CHROME_PATH 指定');
        process.exitCode = 1;
        return;
    }
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'live-e2e-'));
    const server = spawn(process.execPath, ['server.js'], {
        cwd: ROOT,
        env: { ...process.env, NODE_ENV: 'test', HTTP_PORT: String(PORT), HTTPS_PORT: String(PORT) },
        stdio: 'ignore'
    });
    const chrome = spawn(CHROME, [
        '--headless=new',
        `--remote-debugging-port=${CDP_PORT}`,
        `--user-data-dir=${profile}`,
        '--autoplay-policy=no-user-gesture-required',
        '--disable-background-timer-throttling',
        '--disable-backgrounding-occluded-windows',
        '--disable-renderer-backgrounding',
        // 讓同一台電腦上的兩個分頁直接以區域網路位址連線，不依賴 mDNS
        '--disable-features=WebRtcHideLocalIpsWithMdns',
        '--no-first-run',
        '--mute-audio',
        '--window-size=1400,1000',
        'about:blank'
    ], { stdio: 'ignore' });

    try {
        await waitFor(() => getJson(`http://127.0.0.1:${CDP_PORT}/json/version`), 'Chrome 啟動');
        await waitFor(() => new Promise(resolve => {
            http.get(BASE_URL, response => { response.resume(); resolve(true); }).on('error', () => resolve(false));
        }), '伺服器啟動');

        const selected = process.argv.slice(2).filter(arg => !arg.startsWith('--'));
        for (const [name, run] of Object.entries(scenarios)) {
            if (selected.length && !selected.includes(name)) continue;
            console.log(`\n[${name}]`);
            try {
                const pages = await run();
                if (VERBOSE) {
                    console.log('  主持人錯誤:', pages.host.errors);
                    console.log('  觀眾錯誤:', pages.viewer.errors);
                }
            } catch (error) {
                failures += 1;
                console.log(` FAIL  ${name} 中斷：${error.message}`);
            }
            for (const page of [...openPages]) await page.close();
        }
    } finally {
        chrome.kill();
        server.kill();
        await sleep(1000);
        try {
            fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
        } catch { /* Windows 可能仍鎖住暫存檔 */ }
    }
    console.log(failures ? `\n${failures} 項失敗` : '\n全部通過');
    process.exitCode = failures ? 1 : 0;
}

main();
