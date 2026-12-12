const assert = require('assert');
const { PeerSession } = require('../connection-core');

class FakePeerConnection {
    constructor() {
        this.signalingState = 'stable';
        this.remoteDescription = null;
        this.localDescription = null;
        this.candidates = [];
        this.offerOptions = null;
    }

    async setRemoteDescription(description) {
        this.remoteDescription = description;
        this.signalingState = description.type === 'offer' ? 'have-remote-offer' : 'stable';
    }

    async addIceCandidate(candidate) {
        assert.ok(this.remoteDescription, 'ICE candidates require a remote description');
        this.candidates.push(candidate);
    }

    async createOffer(options) {
        this.offerOptions = options;
        return { type: 'offer', sdp: 'local-offer' };
    }

    async createAnswer() {
        return { type: 'answer', sdp: 'local-answer' };
    }

    async setLocalDescription(description) {
        this.localDescription = description;
        this.signalingState = description.type === 'offer' ? 'have-local-offer' : 'stable';
    }

    close() {
        this.signalingState = 'closed';
    }
}

async function run() {
    const peerConnection = new FakePeerConnection();
    const session = new PeerSession(peerConnection, 'session-a');

    assert.strictEqual(await session.addRemoteCandidate({ candidate: 'early-1' }, 'session-a'), true);
    assert.strictEqual(await session.addRemoteCandidate({ candidate: 'stale' }, 'session-old'), false);
    assert.strictEqual(peerConnection.candidates.length, 0);

    assert.strictEqual(
        await session.setRemoteDescription({ type: 'offer', sdp: 'remote-offer' }, 'session-a'),
        true
    );
    assert.deepStrictEqual(peerConnection.candidates, [{ candidate: 'early-1' }]);

    assert.strictEqual(await session.addRemoteCandidate({ candidate: 'late' }, 'session-a'), true);
    assert.deepStrictEqual(peerConnection.candidates, [
        { candidate: 'early-1' },
        { candidate: 'late' }
    ]);

    const answer = await session.createLocalDescription('answer');
    assert.strictEqual(answer.type, 'answer');

    const restartOffer = await session.createLocalDescription('offer', { iceRestart: true });
    assert.strictEqual(restartOffer.type, 'offer');
    assert.deepStrictEqual(peerConnection.offerOptions, { iceRestart: true });

    session.close();
    assert.strictEqual(peerConnection.signalingState, 'closed');
    console.log('connection-core tests passed');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
