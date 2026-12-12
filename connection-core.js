(function (root, factory) {
    const api = factory();
    if (typeof module === 'object' && module.exports) {
        module.exports = api;
    } else {
        root.LiveConnectionCore = api;
    }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
    function createConnectionId() {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
            return crypto.randomUUID();
        }
        return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    }

    class PeerSession {
        constructor(peerConnection, connectionId) {
            if (!peerConnection) {
                throw new TypeError('A peer connection is required');
            }

            this.peerConnection = peerConnection;
            this.connectionId = connectionId === undefined ? createConnectionId() : connectionId;
            this.hasRemoteDescription = false;
            this.pendingCandidates = [];
            this.operationQueue = Promise.resolve();
            this.closed = false;
        }

        enqueue(operation) {
            const result = this.operationQueue.then(() => {
                if (this.closed) {
                    throw new Error('Peer session is closed');
                }
                return operation();
            });
            this.operationQueue = result.catch(() => {});
            return result;
        }

        matchesConnection(connectionId) {
            return !connectionId || !this.connectionId || this.connectionId === connectionId;
        }

        async setRemoteDescription(description, connectionId) {
            if (connectionId && !this.matchesConnection(connectionId)) {
                return false;
            }
            if (!this.connectionId && connectionId) {
                this.connectionId = connectionId;
            }

            await this.enqueue(async () => {
                await this.peerConnection.setRemoteDescription(description);
                this.hasRemoteDescription = true;
                await this.flushPendingCandidates();
            });
            return true;
        }

        async addRemoteCandidate(candidate, connectionId) {
            if (!candidate || !this.matchesConnection(connectionId)) {
                return false;
            }

            if (!this.hasRemoteDescription) {
                this.pendingCandidates.push({ candidate, connectionId });
                return true;
            }

            await this.enqueue(() => this.peerConnection.addIceCandidate(candidate));
            return true;
        }

        async flushPendingCandidates() {
            const queued = this.pendingCandidates.splice(0);
            for (let index = 0; index < queued.length; index += 1) {
                const item = queued[index];
                if (!this.matchesConnection(item.connectionId)) {
                    continue;
                }

                try {
                    await this.peerConnection.addIceCandidate(item.candidate);
                } catch (error) {
                    this.pendingCandidates.unshift(...queued.slice(index));
                    throw error;
                }
            }
        }

        async createLocalDescription(type, options) {
            if (type !== 'offer' && type !== 'answer') {
                throw new TypeError(`Unsupported session description type: ${type}`);
            }

            if (type === 'offer' && !this.connectionId) {
                this.connectionId = createConnectionId();
            }

            return this.enqueue(async () => {
                if (type === 'offer' && this.peerConnection.signalingState &&
                    this.peerConnection.signalingState !== 'stable') {
                    return null;
                }

                const description = type === 'offer'
                    ? await this.peerConnection.createOffer(options)
                    : await this.peerConnection.createAnswer(options);
                await this.peerConnection.setLocalDescription(description);
                return this.peerConnection.localDescription || description;
            });
        }

        close() {
            if (this.closed) {
                return;
            }
            this.closed = true;
            this.pendingCandidates.length = 0;
            if (this.peerConnection.signalingState !== 'closed') {
                this.peerConnection.close();
            }
        }
    }

    return { PeerSession };
});
