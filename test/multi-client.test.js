const assert = require('assert');
const { spawn } = require('child_process');
const http = require('http');
const WebSocket = require('ws');

const PORT = 32124;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

function waitForMessage(socket, predicate, timeoutMs = 5000, label = 'WebSocket message') {
    return new Promise((resolve, reject) => {
        const timeout = setTimeout(() => {
            cleanup();
            reject(new Error(`Timed out waiting for ${label}`));
        }, timeoutMs);

        function cleanup() {
            clearTimeout(timeout);
            socket.off('message', onMessage);
        }

        function onMessage(data) {
            const message = JSON.parse(data.toString());
            if (predicate(message)) {
                cleanup();
                resolve(message);
            }
        }

        socket.on('message', onMessage);
    });
}

function waitForType(socket, type, timeoutMs = 5000) {
    return waitForMessage(socket, message => message.type === type, timeoutMs, type);
}

function waitForAck(socket, event, timeoutMs = 5000) {
    return waitForMessage(
        socket,
        message => message.type === 'ack' && message.event === event,
        timeoutMs,
        `${event} ack`
    );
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
            if (data.toString().includes('Live platform 直播平台伺服器已啟動')) {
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

async function joinBroadcaster(socket, broadcasterId, displayName) {
    const joined = waitForType(socket, 'broadcaster_joined');
    send(socket, {
        type: 'broadcaster_join',
        connectionRole: 'stream',
        broadcasterId,
        userInfo: {
            id: Number(broadcasterId),
            displayName,
            isLoggedIn: true
        }
    });
    assert.strictEqual((await joined).broadcasterId, broadcasterId);
}

async function startBroadcaster(socket, broadcasterId) {
    const ack = waitForAck(socket, 'stream_start');
    send(socket, {
        type: 'stream_start',
        broadcasterId,
        title: `${displayNameFor(broadcasterId)} Live`,
        requestViewers: true
    });
    assert.strictEqual((await ack).ok, true);
}

function displayNameFor(broadcasterId) {
    return broadcasterId === '42' ? 'Host One' : 'Host Two';
}

async function joinViewer(socket, viewerId, broadcasterId, broadcaster) {
    const negotiation = broadcaster
        ? waitForMessage(
            broadcaster,
            message => message.type === 'negotiation_required' && message.viewerId === viewerId,
            5000,
            `negotiation_required for ${viewerId}`
        )
        : null;
    const joined = waitForType(socket, 'viewer_joined');
    const streamStart = waitForMessage(
        socket,
        message => message.type === 'stream_start' && message.broadcasterId === broadcasterId,
        5000,
        `stream_start for ${broadcasterId}`
    );
    send(socket, {
        type: 'viewer_join',
        viewerId,
        streamerId: broadcasterId,
        userInfo: {
            displayName: viewerId,
            isLoggedIn: true
        }
    });
    assert.strictEqual((await joined).streamerId, broadcasterId);
    assert.strictEqual((await streamStart).broadcasterId, broadcasterId);
    return negotiation;
}

async function establishViewerMedia(broadcaster, viewer, viewerId, broadcasterId, connectionId, negotiation) {
    const offer = waitForMessage(
        viewer,
        message => message.type === 'offer' && message.connectionId === connectionId,
        5000,
        `offer ${connectionId}`
    );
    const answer = waitForMessage(
        broadcaster,
        message => message.type === 'answer' &&
            message.viewerId === viewerId &&
            message.connectionId === connectionId,
        5000,
        `answer ${connectionId}`
    );
    const broadcasterIce = waitForMessage(
        viewer,
        message => message.type === 'ice_candidate' &&
            message.connectionId === connectionId,
        5000,
        `broadcaster ICE ${connectionId}`
    );
    const viewerIce = waitForMessage(
        broadcaster,
        message => message.type === 'ice_candidate' &&
            message.viewerId === viewerId &&
            message.connectionId === connectionId,
        5000,
        `viewer ICE ${connectionId}`
    );

    assert.strictEqual((await negotiation).viewerId, viewerId);
    send(broadcaster, {
        type: 'offer',
        broadcasterId,
        viewerId,
        connectionId,
        offer: { type: 'offer', sdp: `offer-${viewerId}` }
    });
    assert.strictEqual((await offer).connectionId, connectionId);

    send(viewer, {
        type: 'answer',
        viewerId,
        streamerId: broadcasterId,
        connectionId,
        answer: { type: 'answer', sdp: `answer-${viewerId}` }
    });
    assert.strictEqual((await answer).viewerId, viewerId);

    send(broadcaster, {
        type: 'ice_candidate',
        broadcasterId,
        viewerId,
        connectionId,
        candidate: { candidate: `broadcaster-${viewerId}` }
    });
    await broadcasterIce;

    send(viewer, {
        type: 'ice_candidate',
        viewerId,
        streamerId: broadcasterId,
        connectionId,
        candidate: { candidate: `viewer-${viewerId}` }
    });
    await viewerIce;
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

    const sockets = [];
    try {
        await waitForServer(server);

        const hostOne = await connectSocket();
        const hostTwo = await connectSocket();
        const viewerOne = await connectSocket();
        const viewerTwo = await connectSocket();
        sockets.push(hostOne, hostTwo, viewerOne, viewerTwo);

        await joinBroadcaster(hostOne, '42', 'Host One');
        await joinBroadcaster(hostTwo, '43', 'Host Two');
        const hostTwoStarted = waitForType(hostTwo, 'broadcaster_stream_started');
        const hostOneStarted = waitForType(hostOne, 'broadcaster_stream_started');
        await startBroadcaster(hostOne, '42');
        await startBroadcaster(hostTwo, '43');
        assert.strictEqual((await hostTwoStarted).broadcasterId, '42');
        assert.strictEqual((await hostOneStarted).broadcasterId, '43');
        send(hostOne, {
            type: 'cohost_invite',
            fromBroadcasterId: '42',
            toBroadcasterId: '43',
            fromName: 'Host One'
        });
        assert.strictEqual((await waitForType(hostTwo, 'cohost_invite')).fromBroadcasterId, '42');

        const cohostOffer = waitForMessage(
            hostTwo,
            message => message.type === 'cohost_offer' && message.fromBroadcasterId === '42',
            5000,
            'cohost offer'
        );
        const cohostAccept = waitForMessage(
            hostOne,
            message => message.type === 'cohost_accept' && message.fromBroadcasterId === '43',
            5000,
            'cohost accept'
        );
        send(hostTwo, {
            type: 'cohost_accept',
            fromBroadcasterId: '43',
            toBroadcasterId: '42'
        });
        assert.strictEqual((await cohostAccept).toBroadcasterId, '42');
        send(hostOne, {
            type: 'cohost_offer',
            fromBroadcasterId: '42',
            toBroadcasterId: '43',
            connectionId: 'cohost-connection',
            offer: { type: 'offer', sdp: 'cohost-offer' }
        });
        const offer = await cohostOffer;
        assert.strictEqual(offer.toBroadcasterId, '43');

        const cohostAnswer = waitForMessage(
            hostOne,
            message => message.type === 'cohost_answer' && message.fromBroadcasterId === '43',
            5000,
            'cohost answer'
        );
        send(hostTwo, {
            type: 'cohost_answer',
            fromBroadcasterId: '43',
            toBroadcasterId: '42',
            connectionId: offer.connectionId,
            answer: { type: 'answer', sdp: 'cohost-answer' }
        });
        assert.strictEqual((await cohostAnswer).connectionId, offer.connectionId);

        const hostOneIce = waitForMessage(
            hostTwo,
            message => message.type === 'cohost_ice' && message.fromBroadcasterId === '42',
            5000,
            'host one cohost ICE'
        );
        send(hostOne, {
            type: 'cohost_ice',
            fromBroadcasterId: '42',
            toBroadcasterId: '43',
            connectionId: offer.connectionId,
            candidate: { candidate: 'host-one-cohost' }
        });
        await hostOneIce;

        const hostTwoIce = waitForMessage(
            hostOne,
            message => message.type === 'cohost_ice' && message.fromBroadcasterId === '43',
            5000,
            'host two cohost ICE'
        );
        send(hostTwo, {
            type: 'cohost_ice',
            fromBroadcasterId: '43',
            toBroadcasterId: '42',
            connectionId: offer.connectionId,
            candidate: { candidate: 'host-two-cohost' }
        });
        await hostTwoIce;

        const viewerOneCohostStarted = waitForMessage(
            viewerOne,
            message => message.type === 'cohost_started' && message.cohostBroadcasterId === '43',
            5000,
            'viewer one cohost started'
        );
        const viewerTwoCohostStarted = waitForMessage(
            viewerTwo,
            message => message.type === 'cohost_started' && message.cohostBroadcasterId === '43',
            5000,
            'viewer two cohost started'
        );
        const viewerOneNegotiation = await joinViewer(viewerOne, 'viewer-one', '42', hostOne);
        const viewerTwoNegotiation = await joinViewer(viewerTwo, 'viewer-two', '42', hostOne);
        assert.strictEqual((await viewerOneCohostStarted).cohostBroadcasterId, '43');
        assert.strictEqual((await viewerTwoCohostStarted).cohostBroadcasterId, '43');
        await establishViewerMedia(hostOne, viewerOne, 'viewer-one', '42', 'viewer-one-media', viewerOneNegotiation);
        await establishViewerMedia(hostOne, viewerTwo, 'viewer-two', '42', 'viewer-two-media', viewerTwoNegotiation);

        let streams = await getJson(`${BASE_URL}/api/live-streams`);
        assert.strictEqual(streams.totalBroadcasters, 2);
        assert.strictEqual(streams.totalStreams, 2);
        assert.strictEqual(streams.totalViewers, 2);
        assert.strictEqual(streams.streams.find(stream => stream.broadcasterId === '42').viewerCount, 2);

        const walletViewerId = `wallet-viewer-${Date.now()}`;
        const walletViewer = await connectSocket();
        sockets.push(walletViewer);
        const defaultViewerJoined = waitForType(walletViewer, 'viewer_joined');
        send(walletViewer, {
            type: 'viewer_join',
            viewerId: walletViewerId,
            streamerId: 'default',
            userInfo: {
                displayName: 'Default Viewer',
                isLoggedIn: true
            }
        });
        assert.strictEqual((await defaultViewerJoined).streamerId, '42');

        viewerOne.close();
        await new Promise(resolve => setTimeout(resolve, 100));
        streams = await getJson(`${BASE_URL}/api/live-streams`);
        assert.strictEqual(streams.totalViewers, 2);
        assert.strictEqual(streams.streams.find(stream => stream.broadcasterId === '42').viewerCount, 2);

        const reconnectedViewer = await connectSocket();
        sockets.push(reconnectedViewer);
        const reconnectedNegotiation = await joinViewer(reconnectedViewer, 'viewer-one', '42', hostOne);
        await establishViewerMedia(hostOne, reconnectedViewer, 'viewer-one', '42', 'viewer-one-reconnect', reconnectedNegotiation);

        const walletUpdate = waitForType(walletViewer, 'wallet_update');
        send(walletViewer, {
            type: 'wallet_topup',
            viewerId: walletViewerId,
            amount: 600
        });
        assert.strictEqual((await walletUpdate).balance, 600);

        const rocketGiftAck = waitForMessage(
            walletViewer,
            message => message.type === 'gift_ack' && message.giftType === 'rocket',
            5000,
            'rocket gift acknowledgement'
        );
        send(walletViewer, {
            type: 'gift',
            giftType: 'rocket',
            viewerId: walletViewerId,
            username: 'Default Viewer',
            role: 'viewer',
            broadcasterId: '42'
        });
        assert.strictEqual((await rocketGiftAck).ok, true);

        const carGiftAck = waitForMessage(
            walletViewer,
            message => message.type === 'gift_ack' &&
                message.giftType === 'car' &&
                message.error === 'insufficient_balance',
            5000,
            'car gift acknowledgement'
        );
        send(walletViewer, {
            type: 'gift',
            giftType: 'car',
            viewerId: walletViewerId,
            username: 'Default Viewer',
            role: 'viewer',
            broadcasterId: '42'
        });
        assert.strictEqual((await carGiftAck).ok, false);

        streams = await getJson(`${BASE_URL}/api/live-streams`);
        assert.strictEqual(streams.totalViewers, 3);
        assert.strictEqual(streams.streams.find(stream => stream.broadcasterId === '42').viewerCount, 3);

        console.log('multi-client stability test passed');
    } finally {
        sockets.forEach(socket => {
            if (socket.readyState < WebSocket.CLOSING) {
                socket.close();
            }
        });
        server.kill('SIGTERM');
    }
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
