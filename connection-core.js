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

    // ===== ICE 伺服器 =====
    // 由伺服器提供(含短期有效的 TURN 帳密)；取得失敗時至少保留 STUN
    let iceServers = [{ urls: 'stun:stun.l.google.com:19302' }];
    let refreshTimer = null;

    async function loadIceServers() {
        if (!refreshTimer) {
            // TURN 帳密 24 小時到期，長時間開著的頁面需要定期更新
            refreshTimer = setInterval(loadIceServers, 6 * 60 * 60 * 1000);
        }
        try {
            const response = await fetch('/api/ice-servers', { signal: AbortSignal.timeout(5000) });
            if (!response.ok) {
                throw new Error(`HTTP ${response.status}`);
            }
            iceServers = (await response.json()).iceServers;
        } catch (error) {
            console.warn('無法取得 ICE 伺服器設定，沿用目前的設定:', error);
        }
    }

    // 測試備案用的網址參數：
    //   ?relay=1    強制所有影音走 TURN
    //   ?relay=443  強制所有影音走 443 埠的 TURN (模擬只開放 HTTPS 的防火牆)
    function getRelayMode() {
        return new URLSearchParams(window.location.search).get('relay');
    }

    function selectIceServers(servers, relayMode) {
        if (relayMode !== '443') {
            return servers;
        }
        return servers
            .map(server => ({ ...server, urls: [].concat(server.urls).filter(url => url.startsWith('turns:')) }))
            .filter(server => server.urls.length > 0);
    }

    function getRtcConfiguration() {
        const relayMode = getRelayMode();
        return {
            iceServers: selectIceServers(iceServers, relayMode),
            iceTransportPolicy: relayMode ? 'relay' : 'all',
            bundlePolicy: 'max-bundle',
            rtcpMuxPolicy: 'require'
        };
    }

    return { PeerSession, loadIceServers, selectIceServers, getRtcConfiguration };
});
