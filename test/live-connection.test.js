const assert = require('assert');
const { spawn } = require('child_process');
const http = require('http');
const WebSocket = require('ws');

const PORT = 32123;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

function waitForMessage(socket, type, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(`Timed out waiting for ${type}`));
        }, timeoutMs);

        function cleanup() {
            clearTimeout(timeout);
            socket.off('message', onMessage);
        }

        function onMessage(data) {
            const message = JSON.parse(data.toString());
            if (message.type === type) {
                cleanup();
                resolve(message);
            }
        }

        socket.on('message', onMessage);
    });
}

function waitForAck(socket, event, timeoutMs = 5000) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(`Timed out waiting for ${event} ack`));
        }, timeoutMs);

        function cleanup() {
            clearTimeout(timeout);
            socket.off('message', onMessage);
        }

        function onMessage(data) {
            const message = JSON.parse(data.toString());
            if (message.type === 'ack' && message.event === event) {
                cleanup();
                resolve(message);
            }
        }

        socket.on('message', onMessage);
    });
}

function connectSocket() {
    return new Promise((resolve, reject) => {
        const socket = new WebSocket(WS_URL);
        socket.once('open', () => resolve(socket));
        socket.once('error', reject);
    });
}

function send(socket, message) {
    socket.send(JSON.stringify(message));
}

function getJson(url) {
    return new Promise((resolve, reject) => {
        http.get(url, response => {
            let body = '';
            response.setEncoding('utf8');
            response.on('data', chunk => {
                body += chunk;
            });
            response.on('end', () => {
                try {
                    resolve(JSON.parse(body));
                } catch (error) {
                    reject(error);
                }
            });
        }).on('error', reject);
    });
}

async function waitForServer(server) {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            reject(new Error('Server did not start in time'));
        }, 10000);

        server.stdout.on('data', data => {
            const output = data.toString();
            if (output.includes('Live platform 直播平台伺服器已啟動')) {
                clearTimeout(timeout);
                resolve();
            }
        });
        server.once('exit', code => {
            clearTimeout(timeout);
            reject(new Error(`Server exited before readiness with code ${code}`));
        });
    });
}

async function run() {
    const server = spawn(process.execPath, ['server.js'], {
        cwd: process.cwd(),
        env: {
            ...process.env,
            NODE_ENV: 'test',
            HTTP_PORT: String(PORT),
            HTTPS_PORT: String(PORT)
        },
        stdio: ['ignore', 'pipe', 'pipe']
    });

    let broadcaster;
    let secondBroadcaster;
    let viewer;

    try {
        await waitForServer(server);
        broadcaster = await connectSocket();
        send(broadcaster, {
            type: 'broadcaster_join',
            connectionRole: 'stream',
            broadcasterId: '42',
            userInfo: {
                id: 42,
                displayName: 'Connection Test Host',
                isLoggedIn: true
            }
        });
        assert.strictEqual((await waitForMessage(broadcaster, 'broadcaster_joined')).broadcasterId, '42');

        const secondBroadcasterOnline = waitForMessage(broadcaster, 'broadcaster_online');
        secondBroadcaster = await connectSocket();
        send(secondBroadcaster, {
            type: 'broadcaster_join',
            connectionRole: 'stream',
            broadcasterId: '43',
            userInfo: {
                id: 43,
                displayName: 'Second Connection Test Host',
                isLoggedIn: true
            }
        });
        assert.strictEqual((await waitForMessage(secondBroadcaster, 'broadcaster_joined')).broadcasterId, '43');
        assert.strictEqual((await secondBroadcasterOnline).broadcasterId, '43');

        const secondBroadcasterStreamStarted = waitForMessage(secondBroadcaster, 'broadcaster_stream_started');
        const initialOnlineViewers = waitForMessage(broadcaster, 'online_viewers');
        send(broadcaster, {
            type: 'stream_start',
            broadcasterId: '42',
            title: 'Connection Test Live',
            requestViewers: true
        });
        assert.strictEqual((await waitForAck(broadcaster, 'stream_start')).ok, true);
        assert.deepStrictEqual((await initialOnlineViewers).viewers, []);
        assert.strictEqual((await secondBroadcasterStreamStarted).broadcasterId, '42');

        const inviteReceived = waitForMessage(secondBroadcaster, 'cohost_invite');
        send(broadcaster, {
            type: 'cohost_invite',
            fromBroadcasterId: '42',
            toBroadcasterId: '43',
            fromName: 'Connection Test Host'
        });
        assert.strictEqual((await inviteReceived).fromBroadcasterId, '42');

        viewer = await connectSocket();
        send(viewer, {
            type: 'viewer_join',
            viewerId: 'viewer-test',
            streamerId: '42',
            userInfo: {
                displayName: 'Connection Test Viewer',
                isLoggedIn: true
            }
        });
        assert.strictEqual((await waitForMessage(viewer, 'viewer_joined')).streamerId, '42');
        assert.strictEqual((await waitForMessage(viewer, 'stream_start')).broadcasterId, '42');
        assert.strictEqual((await waitForMessage(broadcaster, 'negotiation_required')).viewerId, 'viewer-test');

        const offerPromise = waitForMessage(viewer, 'offer');
        send(broadcaster, {
            type: 'offer',
            broadcasterId: '42',
            viewerId: 'viewer-test',
            connectionId: 'connection-test',
            offer: { type: 'offer', sdp: 'test-sdp' }
        });
        assert.strictEqual((await offerPromise).connectionId, 'connection-test');

        const answerPromise = waitForMessage(broadcaster, 'answer');
        send(viewer, {
            type: 'answer',
            viewerId: 'viewer-test',
            streamerId: '42',
            connectionId: 'connection-test',
            answer: { type: 'answer', sdp: 'test-answer' }
        });
        assert.strictEqual((await answerPromise).viewerId, 'viewer-test');

        const broadcasterCandidatePromise = waitForMessage(viewer, 'ice_candidate');
        send(broadcaster, {
            type: 'ice_candidate',
            broadcasterId: '42',
            viewerId: 'viewer-test',
            connectionId: 'connection-test',
            candidate: { candidate: 'test-broadcaster-candidate' }
        });
        await broadcasterCandidatePromise;

        const viewerCandidatePromise = waitForMessage(broadcaster, 'ice_candidate');
        send(viewer, {
            type: 'ice_candidate',
            viewerId: 'viewer-test',
            streamerId: '42',
            connectionId: 'connection-test',
            candidate: { candidate: 'test-viewer-candidate' }
        });
        await viewerCandidatePromise;

        const data = await getJson(`${BASE_URL}/api/live-streams`);
        const stream = data.streams.find(item => item.broadcasterId === '42');
        assert.ok(stream, 'Broadcaster should appear in the live stream list');
        assert.strictEqual(stream.isStreaming, true);

        console.log('live connection test passed');
    } finally {
        if (viewer) viewer.close();
        if (secondBroadcaster) secondBroadcaster.close();
        if (broadcaster) broadcaster.close();
        server.kill('SIGTERM');
    }
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
