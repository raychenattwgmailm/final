(function () {
    const STORAGE_KEY = 'currentUser';

    function createId() {
        if (window.crypto && typeof window.crypto.randomUUID === 'function') {
            return window.crypto.randomUUID();
        }
        return `participant_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
    }

    function getParticipant() {
        try {
            const participant = JSON.parse(sessionStorage.getItem(STORAGE_KEY));
            if (!participant || typeof participant.displayName !== 'string') {
                return null;
            }

            const displayName = participant.displayName.trim();
            if (!displayName || !['host', 'viewer'].includes(participant.role)) {
                return null;
            }

            return {
                id: String(participant.id || createId()),
                displayName,
                username: displayName,
                role: participant.role,
                isGuest: false
            };
        } catch {
            return null;
        }
    }

    function saveParticipant(displayName, role) {
        const normalizedName = String(displayName || '').trim();
        if (!normalizedName || !['host', 'viewer'].includes(role)) {
            throw new Error('請輸入名稱並選擇身份');
        }

        const existing = getParticipant();
        const participant = {
            id: existing && existing.role === role ? existing.id : createId(),
            displayName: normalizedName,
            username: normalizedName,
            role,
            isGuest: false
        };
        sessionStorage.setItem(STORAGE_KEY, JSON.stringify(participant));
        window.currentUser = participant;
        return participant;
    }

    function requireParticipant(role) {
        const participant = getParticipant();
        if (!participant || (role && participant.role !== role)) {
            window.location.replace('preview.html');
            return null;
        }
        window.currentUser = participant;
        return participant;
    }

    function clearParticipant() {
        sessionStorage.removeItem(STORAGE_KEY);
        window.currentUser = null;
        window.location.replace('preview.html');
    }

    window.participantStore = {
        get: getParticipant,
        save: saveParticipant,
        require: requireParticipant,
        clear: clearParticipant
    };
})();
