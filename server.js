const express = require('express');
const { randomBytes } = require('crypto');
const http = require('http');
const os = require('os');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

app.get('/healthz', (request, response) => {
    response.status(200).json({ ok: true });
});

app.get('/room/:roomId', (request, response) => {
    response.sendFile(path.join(__dirname, 'public', 'index.html'));
});

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const AUTO_RESET_DELAY_MS = 5000;
const MIN_PLAYERS_TO_START = 2;
const MAX_LOG_ENTRIES = 40;
const ROOM_ID_LENGTH = 6;
const EMPTY_ROOM_TTL_MS = 30 * 60 * 1000;
const MAX_NAME_LENGTH = 16;
const DEFAULT_ROOM_CAPACITY = 6;
const MIN_ROOM_CAPACITY = 2;
const RECONNECT_GRACE_MS = 45 * 1000;
const ROOM_CLOSE_CODES = {
    REJECTED: 4001,
    KICKED: 4002,
    REPLACED: 4003
};

const PHASES = {
    WAITING: 'waiting_for_players',
    TURN: 'turn',
    ACTION_CHALLENGE: 'challenge_phase',
    BLOCK: 'block_phase',
    BLOCK_CHALLENGE: 'block_challenge_phase',
    LOSE_INFLUENCE: 'lose_influence',
    EXCHANGE: 'exchange_phase',
    GAME_OVER: 'game_over'
};

const ROLE_NAMES = {
    duke: '公爵',
    assassin: '刺客',
    captain: '队长',
    ambassador: '大使',
    contessa: '女伯爵'
};

const ACTION_RULES = {
    income: {
        label: '拿 1 块（收入）'
    },
    foreign_aid: {
        label: '拿 2 块（援助）',
        block: {
            eligible: 'all_other',
            roles: ['duke']
        }
    },
    duke_tax: {
        label: '拿 3 块（公爵）',
        challengeRole: 'duke'
    },
    assassinate: {
        label: '刺杀（3 块）',
        requiresTarget: true,
        cost: 3,
        challengeRole: 'assassin',
        block: {
            eligible: 'target_only',
            roles: ['contessa']
        }
    },
    steal: {
        label: '偷 2 块（队长）',
        requiresTarget: true,
        challengeRole: 'captain',
        block: {
            eligible: 'target_only',
            roles: ['captain', 'ambassador']
        }
    },
    exchange: {
        label: '交换手牌（大使）',
        challengeRole: 'ambassador'
    },
    coup: {
        label: '发动政变（7 块）',
        requiresTarget: true,
        cost: 7
    }
};
const ALL_ROLES = ['duke', 'assassin', 'captain', 'ambassador', 'contessa'];
const rooms = new Map();

function sanitizeRoomId(roomId) {
    return String(roomId || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, ROOM_ID_LENGTH);
}

function normalizePlayerName(name) {
    const trimmed = String(name || '')
        .replace(/\s+/g, ' ')
        .trim();

    if (!trimmed) {
        return '';
    }

    return trimmed.slice(0, MAX_NAME_LENGTH);
}

function sanitizeReconnectToken(token) {
    return String(token || '')
        .trim()
        .toLowerCase()
        .replace(/[^a-f0-9]/g, '')
        .slice(0, 64);
}

function buildRequestOrigin(request) {
    const forwardedProto = request.headers['x-forwarded-proto'];
    const protocol = forwardedProto ? String(forwardedProto).split(',')[0].trim() : request.protocol;
    return `${protocol}://${request.get('host')}`;
}

function buildRoomUrl(origin, roomId) {
    return `${origin}/room/${roomId}`;
}

function generateRoomId() {
    const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    let roomId = '';

    do {
        roomId = '';
        for (let index = 0; index < ROOM_ID_LENGTH; index += 1) {
            const charIndex = Math.floor(Math.random() * alphabet.length);
            roomId += alphabet[charIndex];
        }
    } while (rooms.has(roomId));

    return roomId;
}

function joinMessage(prefix, nextMessage) {
    return prefix ? `${prefix} ${nextMessage}` : nextMessage;
}

class GameRoom {
    constructor(roomId, disposeCallback) {
        this.roomId = roomId;
        this.disposeCallback = disposeCallback;
        this.clients = new Set();
        this.emptyCleanupTimer = null;
        this.nextGuestNumber = 0;
        this.maxPlayers = DEFAULT_ROOM_CAPACITY;
        this.isLocked = false;
        this.playerTokens = new Map();
        this.reconnectSessions = new Map();
        this.offlinePlayers = new Set();
        this.resetState();
    }

    resetState(message = '等待玩家加入...') {
        this.clearRestartTimer();
        this.clearAllReconnectReservations();
        this.playersList = [];
        this.queuedPlayers = [];
        this.readyPlayers = new Set();
        this.roomOwnerId = null;
        this.roomState = {};
        this.currentTurnIndex = 0;
        this.roomPhase = PHASES.WAITING;
        this.pendingAction = null;
        this.pendingLoss = null;
        this.roomMessage = message;
        this.roomLog = [];
        this.nextLogId = 0;
        this.deck = [];
        this.restartTimer = null;
        this.initDeck();
    }

    clearRestartTimer() {
        if (!this.restartTimer) {
            return;
        }

        clearTimeout(this.restartTimer);
        this.restartTimer = null;
    }

    generateReconnectToken() {
        let token = '';

        do {
            token = randomBytes(24).toString('hex');
        } while (this.reconnectSessions.has(token));

        return token;
    }

    clearReconnectReservation(playerId) {
        const reconnectToken = this.playerTokens.get(playerId);
        if (!reconnectToken) {
            this.offlinePlayers.delete(playerId);
            return;
        }

        const session = this.reconnectSessions.get(reconnectToken);
        if (session && session.timeout) {
            clearTimeout(session.timeout);
            session.timeout = null;
            session.expiresAt = null;
        }

        this.offlinePlayers.delete(playerId);
    }

    clearAllReconnectReservations() {
        for (const session of this.reconnectSessions.values()) {
            if (session.timeout) {
                clearTimeout(session.timeout);
            }
        }

        this.playerTokens = new Map();
        this.reconnectSessions = new Map();
        this.offlinePlayers = new Set();
    }

    getReconnectTokenForPlayer(playerId) {
        const existingToken = this.playerTokens.get(playerId);
        if (existingToken && this.reconnectSessions.has(existingToken)) {
            return existingToken;
        }

        const reconnectToken = this.generateReconnectToken();
        this.playerTokens.set(playerId, reconnectToken);
        this.reconnectSessions.set(reconnectToken, {
            playerId,
            timeout: null,
            expiresAt: null
        });

        return reconnectToken;
    }

    releasePlayerSession(playerId) {
        const reconnectToken = this.playerTokens.get(playerId);
        if (!reconnectToken) {
            this.offlinePlayers.delete(playerId);
            return;
        }

        const session = this.reconnectSessions.get(reconnectToken);
        if (session && session.timeout) {
            clearTimeout(session.timeout);
        }

        this.playerTokens.delete(playerId);
        this.reconnectSessions.delete(reconnectToken);
        this.offlinePlayers.delete(playerId);
    }

    canReconnectPlayer(reconnectToken) {
        if (!reconnectToken) {
            return false;
        }

        const session = this.reconnectSessions.get(reconnectToken);
        if (!session) {
            return false;
        }

        return this.isActivePlayer(session.playerId) || this.isQueuedPlayer(session.playerId);
    }

    getReconnectPlayerId(reconnectToken) {
        if (!this.canReconnectPlayer(reconnectToken)) {
            return null;
        }

        return this.reconnectSessions.get(reconnectToken).playerId;
    }

    markPlayerOnline(playerId) {
        this.clearReconnectReservation(playerId);
    }

    scheduleReconnectGracePeriod(playerId) {
        const reconnectToken = this.playerTokens.get(playerId);
        if (!reconnectToken) {
            return false;
        }

        const session = this.reconnectSessions.get(reconnectToken);
        if (!session) {
            return false;
        }

        this.clearReconnectReservation(playerId);
        this.offlinePlayers.add(playerId);
        session.expiresAt = Date.now() + RECONNECT_GRACE_MS;
        session.timeout = setTimeout(() => {
            const nextSession = this.reconnectSessions.get(reconnectToken);
            if (!nextSession || !this.offlinePlayers.has(playerId)) {
                return;
            }

            this.releasePlayerSession(playerId);
            this.handleDisconnect(playerId);

            if (this.clients.size === 0 && this.totalConnectedPlayers() === 0) {
                this.scheduleEmptyCleanup();
            }
        }, RECONNECT_GRACE_MS);

        return true;
    }

    cancelEmptyCleanup() {
        if (!this.emptyCleanupTimer) {
            return;
        }

        clearTimeout(this.emptyCleanupTimer);
        this.emptyCleanupTimer = null;
    }

    scheduleEmptyCleanup() {
        if (this.emptyCleanupTimer || this.clients.size > 0 || this.totalConnectedPlayers() > 0) {
            return;
        }

        this.emptyCleanupTimer = setTimeout(() => {
            this.emptyCleanupTimer = null;

            if (this.clients.size > 0 || this.totalConnectedPlayers() > 0) {
                return;
            }

            this.destroy();
            if (typeof this.disposeCallback === 'function') {
                this.disposeCallback();
            }
        }, EMPTY_ROOM_TTL_MS);
    }

    destroy() {
        this.clearRestartTimer();
        this.cancelEmptyCleanup();
    }

    shuffleDeck() {
        for (let index = this.deck.length - 1; index > 0; index -= 1) {
            const swapIndex = Math.floor(Math.random() * (index + 1));
            [this.deck[index], this.deck[swapIndex]] = [this.deck[swapIndex], this.deck[index]];
        }
    }

    initDeck() {
        this.deck = [];
        for (let count = 0; count < 3; count += 1) {
            this.deck.push(...ALL_ROLES);
        }
        this.shuffleDeck();
    }

    drawCard(fallbackRole) {
        return this.deck.length > 0 ? this.deck.pop() : fallbackRole;
    }

    createPlayerState() {
        return {
            coins: 2,
            cards: [this.drawCard('duke'), this.drawCard('assassin')],
            revealedCards: []
        };
    }

    getRoleLabel(role) {
        return ROLE_NAMES[role] || role;
    }

    getActionRule(actionName) {
        return ACTION_RULES[actionName] || null;
    }

    isPlayerAlive(playerId) {
        return Boolean(this.roomState[playerId]) && this.roomState[playerId].cards.length > 0;
    }

    getAlivePlayers() {
        return this.playersList.filter((playerId) => this.isPlayerAlive(playerId));
    }

    findNextAliveIndex(startIndex) {
        if (this.playersList.length === 0) {
            return -1;
        }

        for (let step = 1; step <= this.playersList.length; step += 1) {
            const nextIndex = (startIndex + step + this.playersList.length) % this.playersList.length;
            if (this.isPlayerAlive(this.playersList[nextIndex])) {
                return nextIndex;
            }
        }

        return -1;
    }

    normalizeCurrentTurn() {
        if (this.playersList.length === 0) {
            this.currentTurnIndex = 0;
            return null;
        }

        const currentPlayer = this.playersList[this.currentTurnIndex];
        if (this.isPlayerAlive(currentPlayer)) {
            return currentPlayer;
        }

        const nextAliveIndex = this.findNextAliveIndex(this.currentTurnIndex);
        if (nextAliveIndex === -1) {
            this.currentTurnIndex = 0;
            return null;
        }

        this.currentTurnIndex = nextAliveIndex;
        return this.playersList[this.currentTurnIndex];
    }

    getCurrentTurnPlayer() {
        return this.normalizeCurrentTurn();
    }

    isQueuedPlayer(playerId) {
        return this.queuedPlayers.includes(playerId);
    }

    isActivePlayer(playerId) {
        return this.playersList.includes(playerId);
    }

    totalConnectedPlayers() {
        return this.playersList.length + this.queuedPlayers.length;
    }

    getOnlinePlayerCount() {
        return Math.max(0, this.totalConnectedPlayers() - this.offlinePlayers.size);
    }

    isRoomOwner(playerId) {
        return this.roomOwnerId === playerId;
    }

    canPlayerManageRoom(playerId) {
        return this.roomPhase === PHASES.WAITING && this.isRoomOwner(playerId);
    }

    getJoinStatus() {
        if (this.isLocked) {
            return {
                joinable: false,
                reason: 'ROOM_LOCKED',
                message: '房间已上锁，暂时不接受新玩家加入。'
            };
        }

        if (this.totalConnectedPlayers() >= this.maxPlayers) {
            return {
                joinable: false,
                reason: 'ROOM_FULL',
                message: `房间已满，当前最多支持 ${this.maxPlayers} 名玩家。`
            };
        }

        return {
            joinable: true,
            reason: null,
            message: ''
        };
    }
    getClientByPlayerId(playerId) {
        for (const client of this.clients) {
            if (client.playerId === playerId) {
                return client;
            }
        }

        return null;
    }

    removeClientReference(ws) {
        this.clients.delete(ws);
        ws.roomRef = null;
    }

    replaceExistingClient(playerId) {
        const existingClient = this.getClientByPlayerId(playerId);
        if (!existingClient) {
            return;
        }

        this.removeClientReference(existingClient);
        existingClient.close(ROOM_CLOSE_CODES.REPLACED);
    }

    bindClient(ws, playerId, reconnectToken) {
        ws.playerId = playerId;
        ws.roomId = this.roomId;
        ws.roomRef = this;
        ws.reconnectToken = reconnectToken;
        this.clients.add(ws);
    }

    sendClientMessage(client, payload) {
        if (!client || client.readyState !== WebSocket.OPEN) {
            return false;
        }

        client.send(JSON.stringify(payload));
        return true;
    }

    sendNoticeToPlayer(playerId, message, tone = 'error') {
        const client = this.getClientByPlayerId(playerId);
        this.sendClientMessage(client, {
            type: 'notice',
            message,
            tone
        });
    }

    isPlayerReady(playerId) {
        return this.readyPlayers.has(playerId);
    }

    getReadyActivePlayers() {
        return this.playersList.filter((playerId) => this.readyPlayers.has(playerId));
    }

    getOwnerCandidate() {
        return this.playersList[0] || this.queuedPlayers[0] || null;
    }

    ensureRoomOwner() {
        if (this.roomOwnerId && (this.isActivePlayer(this.roomOwnerId) || this.isQueuedPlayer(this.roomOwnerId))) {
            return false;
        }

        this.roomOwnerId = this.getOwnerCandidate();
        return true;
    }

    getViewerMode(playerId) {
        if (this.isActivePlayer(playerId)) {
            return 'active';
        }

        if (this.isQueuedPlayer(playerId)) {
            return 'spectator';
        }

        return 'unknown';
    }

    allocatePlayerId(preferredName) {
        const normalizedPreferredName = normalizePlayerName(preferredName);
        let baseName = normalizedPreferredName;

        if (!baseName) {
            this.nextGuestNumber += 1;
            baseName = `玩家${this.nextGuestNumber}`;
        }

        const takenNames = new Set([...this.playersList, ...this.queuedPlayers]);
        if (!takenNames.has(baseName)) {
            return baseName;
        }

        let suffix = 2;
        let candidate = `${baseName}(${suffix})`;
        while (takenNames.has(candidate)) {
            suffix += 1;
            candidate = `${baseName}(${suffix})`;
        }

        return candidate;
    }

    addPlayerToLobby(playerId) {
        if (this.isActivePlayer(playerId)) {
            return;
        }

        this.playersList.push(playerId);
        this.ensureRoomOwner();
    }

    removeQueuedPlayer(playerId) {
        this.queuedPlayers = this.queuedPlayers.filter((queuedPlayerId) => queuedPlayerId !== playerId);
    }

    promoteQueuedPlayers() {
        if (this.queuedPlayers.length === 0) {
            return [];
        }

        const promotedPlayers = [...this.queuedPlayers];
        this.playersList = [...this.playersList, ...promotedPlayers];
        this.queuedPlayers = [];
        return promotedPlayers;
    }

    recoverRoomAfterActivePlayersEmptied(message) {
        this.clearRestartTimer();

        if (this.queuedPlayers.length === 0) {
            this.resetState(joinMessage(message, '房间已清空，等待新的玩家加入。'));
            this.broadcastState();
            this.scheduleEmptyCleanup();
            return true;
        }

        this.returnPlayersToWaitingLobby(joinMessage(message, '当前对局玩家已全部离开，房间回到准备区。'));
        return true;
    }

    dealRoundForCurrentPlayers(message) {
        if (this.playersList.length < MIN_PLAYERS_TO_START) {
            this.enterWaitingForPlayers(`当前仅有 ${this.playersList.length} 名玩家，至少需要 ${MIN_PLAYERS_TO_START} 名玩家才能开始对局。`);
            return;
        }

        this.roomState = {};
        this.currentTurnIndex = 0;
        this.roomPhase = PHASES.TURN;
        this.pendingAction = null;
        this.pendingLoss = null;
        this.initDeck();

        for (const playerId of this.playersList) {
            this.roomState[playerId] = this.createPlayerState();
        }

        this.normalizeCurrentTurn();
        this.roomLog = [];
        this.setRoomMessage(message || '新的一局开始了。', { logType: 'system' });
        this.broadcastState();
    }

    startRoundForConnectedPlayers(message) {
        this.clearRestartTimer();
        this.promoteQueuedPlayers();
        this.dealRoundForCurrentPlayers(message);
    }

    returnPlayersToWaitingLobby(message) {
        this.clearRestartTimer();
        this.playersList = [...this.playersList, ...this.queuedPlayers];
        this.queuedPlayers = [];
        this.readyPlayers = new Set();
        this.roomState = {};
        this.currentTurnIndex = 0;
        this.pendingAction = null;
        this.pendingLoss = null;
        this.roomPhase = PHASES.WAITING;
        this.ensureRoomOwner();
        this.setRoomMessage(message || `等待至少 ${MIN_PLAYERS_TO_START} 名玩家准备后开始对局。`, { logType: 'system' });
        this.broadcastState();
    }

    canPlayerStartGame(playerId) {
        return this.roomPhase === PHASES.WAITING
            && playerId === this.roomOwnerId
            && this.getReadyActivePlayers().length >= MIN_PLAYERS_TO_START;
    }

    handleLobbyReady(playerId, ready) {
        if (this.roomPhase !== PHASES.WAITING || !this.isActivePlayer(playerId)) {
            return;
        }

        if (ready) {
            this.readyPlayers.add(playerId);
        } else {
            this.readyPlayers.delete(playerId);
        }

        const readyCount = this.getReadyActivePlayers().length;
        const prefix = ready
            ? `${playerId} 已准备。`
            : `${playerId} 取消了准备。`;
        this.setRoomMessage(joinMessage(prefix, `当前已有 ${readyCount} 名玩家准备，至少需要 ${MIN_PLAYERS_TO_START} 名。`), {
            logType: 'system'
        });
        this.broadcastState();
    }

    handleStartGame(playerId) {
        if (!this.canPlayerStartGame(playerId)) {
            return;
        }

        const readyPlayers = this.getReadyActivePlayers();
        const sitOutPlayers = this.playersList.filter((candidateId) => !this.readyPlayers.has(candidateId));

        this.playersList = [...readyPlayers];
        this.queuedPlayers = [...sitOutPlayers, ...this.queuedPlayers];
        this.readyPlayers = new Set();
        this.ensureRoomOwner();

        const sitOutMessage = sitOutPlayers.length > 0
            ? `${sitOutPlayers.join('、')} 本局未准备，将在旁观席等待下一局。`
            : '';

        this.dealRoundForCurrentPlayers(joinMessage(sitOutMessage, `${playerId} 作为房主开始了本局对战。`));
    }
    handleRoomSettingsUpdate(playerId, nextSettings) {
        if (!this.canPlayerManageRoom(playerId) || !nextSettings || typeof nextSettings !== 'object') {
            return;
        }

        let changed = false;

        if (Object.prototype.hasOwnProperty.call(nextSettings, 'isLocked')) {
            const nextLocked = Boolean(nextSettings.isLocked);
            if (nextLocked !== this.isLocked) {
                this.isLocked = nextLocked;
                changed = true;
            }
        }

        if (Object.prototype.hasOwnProperty.call(nextSettings, 'maxPlayers')) {
            const normalizedMaxPlayers = Number(nextSettings.maxPlayers);
            if (!Number.isInteger(normalizedMaxPlayers)
                || normalizedMaxPlayers < MIN_ROOM_CAPACITY
                || normalizedMaxPlayers > DEFAULT_ROOM_CAPACITY) {
                this.sendNoticeToPlayer(playerId, `人数上限必须在 ${MIN_ROOM_CAPACITY} 到 ${DEFAULT_ROOM_CAPACITY} 人之间。`);
                return;
            }

            if (normalizedMaxPlayers < this.totalConnectedPlayers()) {
                this.sendNoticeToPlayer(playerId, `当前房间已有 ${this.totalConnectedPlayers()} 人，不能把上限调到更小。`);
                return;
            }

            if (normalizedMaxPlayers !== this.maxPlayers) {
                this.maxPlayers = normalizedMaxPlayers;
                changed = true;
            }
        }

        if (!changed) {
            return;
        }

        const lockText = this.isLocked ? '已上锁' : '开放加入';
        this.setRoomMessage(`${playerId} 更新了房间设置：${lockText}，人数上限 ${this.maxPlayers} 人。`, {
            logType: 'system'
        });
        this.broadcastState();
    }
    handleKickPlayer(playerId, targetId) {
        if (!this.canPlayerManageRoom(playerId)) {
            return;
        }

        const normalizedTargetId = String(targetId || '').trim();
        if (!normalizedTargetId || normalizedTargetId === playerId || !this.isActivePlayer(normalizedTargetId)) {
            return;
        }

        const targetClient = this.getClientByPlayerId(normalizedTargetId);
        if (!targetClient) {
            this.sendNoticeToPlayer(playerId, `找不到玩家 ${normalizedTargetId} 的连接。`);
            return;
        }

        this.sendClientMessage(targetClient, {
            type: 'error',
            code: 'PLAYER_KICKED',
            message: `你已被房主 ${playerId} 移出房间。`
        });
        targetClient.allowReconnect = false;
        targetClient.close(ROOM_CLOSE_CODES.KICKED);
    }
    advanceTurnFrom(playerId) {
        const startingIndex = this.playersList.indexOf(playerId);
        if (startingIndex === -1) {
            this.normalizeCurrentTurn();
            return;
        }

        const nextAliveIndex = this.findNextAliveIndex(startingIndex);
        if (nextAliveIndex !== -1) {
            this.currentTurnIndex = nextAliveIndex;
        }

        this.normalizeCurrentTurn();
    }

    addLog(message, logType = 'system') {
        if (!message) {
            return;
        }

        const lastEntry = this.roomLog[this.roomLog.length - 1];
        if (lastEntry && lastEntry.text === message && lastEntry.type === logType) {
            return;
        }

        this.roomLog.push({
            id: ++this.nextLogId,
            text: message,
            type: logType
        });

        if (this.roomLog.length > MAX_LOG_ENTRIES) {
            this.roomLog.shift();
        }
    }

    setRoomMessage(message, options = {}) {
        const { log = true, logType = 'system' } = options;
        this.roomMessage = message;

        if (log) {
            this.addLog(message, logType);
        }
    }

    getWinnerId() {
        const alivePlayers = this.getAlivePlayers();
        return alivePlayers.length === 1 ? alivePlayers[0] : null;
    }

    enterWaitingForPlayers(message) {
        this.clearRestartTimer();
        this.pendingAction = null;
        this.pendingLoss = null;
        this.roomPhase = PHASES.WAITING;
        this.currentTurnIndex = 0;
        this.setRoomMessage(message || `等待至少 ${MIN_PLAYERS_TO_START} 名玩家加入...`, { logType: 'system' });
        this.broadcastState();
    }

    enterGameOver(winnerId, prefixMessage) {
        if (!winnerId) {
            return false;
        }

        this.clearRestartTimer();
        this.pendingAction = null;
        this.pendingLoss = null;
        this.roomPhase = PHASES.GAME_OVER;
        this.currentTurnIndex = Math.max(this.playersList.indexOf(winnerId), 0);
        this.setRoomMessage(joinMessage(prefixMessage, `${winnerId} 获胜，${AUTO_RESET_DELAY_MS / 1000} 秒后自动回到准备区。`), {
            logType: 'victory'
        });
        this.broadcastState();

        this.restartTimer = setTimeout(() => {
            this.restartTimer = null;

            if (this.totalConnectedPlayers() === 0) {
                this.resetState();
                this.broadcastState();
                this.scheduleEmptyCleanup();
                return;
            }

            this.returnPlayersToWaitingLobby('上一局结束，已回到准备区。房主可在至少 2 人准备后开始下一局。');
        }, AUTO_RESET_DELAY_MS);

        return true;
    }

    maybeEndGame(prefixMessage) {
        const winnerId = this.getWinnerId();
        return winnerId ? this.enterGameOver(winnerId, prefixMessage) : false;
    }

    summarizeAction(action) {
        if (!action) {
            return '当前行动';
        }

        return action.targetId
            ? `${action.actorId} 对 ${action.targetId} 发起了【${action.label}】`
            : `${action.actorId} 发起了【${action.label}】`;
    }
    buildSanitizedState(viewerId) {
        const sanitizedState = {};

        for (const playerId of this.playersList) {
            const playerState = this.roomState[playerId];
            if (this.roomPhase === PHASES.WAITING) {
                sanitizedState[playerId] = {
                    coins: 0,
                    cardCount: 2,
                    revealedCards: [],
                    alive: true
                };
                continue;
            }

            if (!playerState) {
                continue;
            }

            const baseState = {
                coins: playerState.coins,
                cardCount: playerState.cards.length,
                revealedCards: [...playerState.revealedCards],
                alive: playerState.cards.length > 0
            };

            sanitizedState[playerId] = playerId === viewerId
                ? { ...baseState, cards: [...playerState.cards] }
                : baseState;
        }

        return sanitizedState;
    }

    buildPrivateState(viewerId) {
        const privateState = {
            exchangeOptions: null
        };

        if (this.roomPhase === PHASES.EXCHANGE && this.pendingAction && this.pendingAction.actorId === viewerId) {
            privateState.exchangeOptions = [...this.pendingAction.exchangeOptions];
        }

        return privateState;
    }

    serializePendingAction() {
        if (!this.pendingAction) {
            return null;
        }

        const serializedAction = {
            actorId: this.pendingAction.actorId,
            actionName: this.pendingAction.actionName,
            label: this.pendingAction.label,
            targetId: this.pendingAction.targetId,
            claimedRole: this.pendingAction.claimedRole,
            claimedRoleName: this.pendingAction.claimedRoleName,
            exchangeKeepCount: this.pendingAction.exchangeKeepCount,
            challenge: null,
            block: null
        };

        if (this.pendingAction.challenge) {
            serializedAction.challenge = {
                source: this.pendingAction.challenge.source,
                eligiblePlayers: Array.from(this.pendingAction.challenge.eligiblePlayers),
                passedPlayers: Array.from(this.pendingAction.challenge.passedPlayers)
            };
        }

        if (this.pendingAction.block) {
            serializedAction.block = {
                eligibleBlockers: Array.from(this.pendingAction.block.eligibleBlockers),
                passedPlayers: Array.from(this.pendingAction.block.passedPlayers),
                blockerId: this.pendingAction.block.blockerId,
                claimedRole: this.pendingAction.block.claimedRole,
                claimedRoleName: this.pendingAction.block.claimedRoleName,
                roleOptions: [...this.pendingAction.block.roleOptions],
                eligibleChallengers: Array.from(this.pendingAction.block.eligibleChallengers),
                passedChallengers: Array.from(this.pendingAction.block.passedChallengers)
            };
        }

        return serializedAction;
    }

    serializePendingLoss() {
        if (!this.pendingLoss) {
            return null;
        }

        return {
            playerId: this.pendingLoss.playerId,
            reason: this.pendingLoss.reason,
            actorId: this.pendingLoss.actorId,
            actionLabel: this.pendingLoss.actionLabel
        };
    }

    broadcastState() {
        const currentPlayer = this.roomPhase === PHASES.WAITING ? null : this.getCurrentTurnPlayer();
        const serializedAction = this.serializePendingAction();
        const serializedLoss = this.serializePendingLoss();

        for (const client of this.clients) {
            if (client.readyState !== WebSocket.OPEN) {
                continue;
            }

            client.send(JSON.stringify({
                type: 'sync',
                roomId: this.roomId,
                state: this.buildSanitizedState(client.playerId),
                privateState: this.buildPrivateState(client.playerId),
                viewerMode: this.getViewerMode(client.playerId),
                ownerId: this.roomOwnerId,
                readyPlayers: Array.from(this.readyPlayers),
                queuedPlayers: [...this.queuedPlayers],
                connectedPlayerCount: this.totalConnectedPlayers(),
                onlinePlayerCount: this.getOnlinePlayerCount(),
                offlinePlayers: Array.from(this.offlinePlayers),
                isLocked: this.isLocked,
                maxPlayers: this.maxPlayers,
                turn: currentPlayer,
                phase: this.roomPhase,
                phaseMessage: this.roomMessage,
                logs: this.roomLog,
                pendingAction: serializedAction,
                pendingLoss: serializedLoss
            }));
        }
    }

    createPendingAction(actorId, actionName, targetId) {
        const actionRule = this.getActionRule(actionName);

        return {
            actorId,
            actionName,
            label: actionRule.label,
            targetId: targetId || null,
            claimedRole: actionRule.challengeRole || null,
            claimedRoleName: actionRule.challengeRole ? this.getRoleLabel(actionRule.challengeRole) : null,
            challenge: null,
            block: null,
            exchangeOptions: null,
            exchangeKeepCount: null
        };
    }

    finalizeAction(message, turnAnchorId, logType = 'action') {
        const anchorId = turnAnchorId || (this.pendingAction ? this.pendingAction.actorId : null);

        this.clearRestartTimer();
        this.pendingAction = null;
        this.pendingLoss = null;
        this.roomPhase = PHASES.TURN;
        this.setRoomMessage(message, { logType });

        if (anchorId) {
            this.advanceTurnFrom(anchorId);
        } else {
            this.normalizeCurrentTurn();
        }

        this.broadcastState();
    }

    beginLoseInfluence(playerId, reason, resolutionType, logType = 'loss') {
        this.pendingLoss = {
            playerId,
            reason,
            actorId: this.pendingAction ? this.pendingAction.actorId : null,
            actionLabel: this.pendingAction ? this.pendingAction.label : null,
            resolutionType
        };

        this.roomPhase = PHASES.LOSE_INFLUENCE;
        this.setRoomMessage(reason, { logType });
        this.broadcastState();
    }

    recycleClaimedRole(playerId, claimedRole) {
        const playerState = this.roomState[playerId];
        if (!playerState) {
            return false;
        }

        const cardIndex = playerState.cards.indexOf(claimedRole);
        if (cardIndex === -1) {
            return false;
        }

        playerState.cards.splice(cardIndex, 1);
        this.deck.push(claimedRole);
        this.shuffleDeck();
        playerState.cards.push(this.drawCard(claimedRole));
        return true;
    }

    getEligibleActionChallengers(actorId) {
        return this.getAlivePlayers().filter((playerId) => playerId !== actorId);
    }

    getEligibleBlockers(action) {
        const actionRule = this.getActionRule(action.actionName);
        if (!actionRule || !actionRule.block) {
            return [];
        }

        if (actionRule.block.eligible === 'target_only') {
            return action.targetId && this.isPlayerAlive(action.targetId) ? [action.targetId] : [];
        }

        return this.getAlivePlayers().filter((playerId) => playerId !== action.actorId);
    }

    getEligibleBlockChallengers(blockerId) {
        return this.getAlivePlayers().filter((playerId) => playerId !== blockerId);
    }

    everyoneHandled(eligiblePlayers, passedPlayers) {
        return Array.from(eligiblePlayers).every((playerId) => {
            return !this.roomState[playerId] || !this.isPlayerAlive(playerId) || passedPlayers.has(playerId);
        });
    }

    resolvePendingActionEffect(prefixMessage) {
        if (!this.pendingAction) {
            return;
        }

        const actorId = this.pendingAction.actorId;
        const actorState = this.roomState[actorId];
        const targetId = this.pendingAction.targetId;
        const targetState = targetId ? this.roomState[targetId] : null;
        const label = this.pendingAction.label;

        this.pendingAction.challenge = null;
        this.pendingAction.block = null;

        if (!actorState || !this.isPlayerAlive(actorId)) {
            this.finalizeAction(joinMessage(prefixMessage, `${actorId} 已无法完成【${label}】。`), actorId);
            return;
        }

        if ((this.pendingAction.actionName === 'assassinate' || this.pendingAction.actionName === 'steal' || this.pendingAction.actionName === 'coup')
            && (!targetState || !this.isPlayerAlive(targetId))) {
            this.finalizeAction(joinMessage(prefixMessage, `${targetId} 已不在场上，本次【${label}】取消。`), actorId);
            return;
        }

        if (this.pendingAction.actionName === 'income') {
            actorState.coins += 1;
            this.finalizeAction(joinMessage(prefixMessage, `${actorId} 成功执行了【${label}】，获得 1 块。`), actorId);
            return;
        }

        if (this.pendingAction.actionName === 'foreign_aid') {
            actorState.coins += 2;
            this.finalizeAction(joinMessage(prefixMessage, `${actorId} 成功执行了【${label}】，获得 2 块。`), actorId);
            return;
        }

        if (this.pendingAction.actionName === 'duke_tax') {
            actorState.coins += 3;
            this.finalizeAction(joinMessage(prefixMessage, `${actorId} 成功执行了【${label}】，获得 3 块。`), actorId);
            return;
        }

        if (this.pendingAction.actionName === 'steal') {
            const stolenCoins = Math.min(2, targetState.coins);
            targetState.coins -= stolenCoins;
            actorState.coins += stolenCoins;
            this.finalizeAction(
                joinMessage(prefixMessage, `${actorId} 对 ${targetId} 的【${label}】生效，成功拿走 ${stolenCoins} 块。`),
                actorId
            );
            return;
        }

        if (this.pendingAction.actionName === 'exchange') {
            const keepCount = actorState.cards.length;
            const extraCards = [this.drawCard('duke'), this.drawCard('assassin')];

            this.pendingAction.exchangeOptions = [...actorState.cards, ...extraCards];
            this.pendingAction.exchangeKeepCount = keepCount;
            this.roomPhase = PHASES.EXCHANGE;
            this.setRoomMessage(
                joinMessage(prefixMessage, `${actorId} 正在执行【${label}】，请从 ${this.pendingAction.exchangeOptions.length} 张牌中保留 ${keepCount} 张。`),
                { logType: 'action' }
            );
            this.broadcastState();
            return;
        }

        if (this.pendingAction.actionName === 'assassinate') {
            this.beginLoseInfluence(
                targetId,
                joinMessage(prefixMessage, `${actorId} 的【${label}】命中了 ${targetId}，${targetId} 需要失去 1 张身份牌。`),
                'end_turn'
            );
            return;
        }

        if (this.pendingAction.actionName === 'coup') {
            this.beginLoseInfluence(
                targetId,
                joinMessage(prefixMessage, `${actorId} 的【${label}】命中了 ${targetId}，${targetId} 需要失去 1 张身份牌。`),
                'end_turn'
            );
        }
    }

    beginBlockPhase(prefixMessage) {
        if (!this.pendingAction) {
            return;
        }

        const actionRule = this.getActionRule(this.pendingAction.actionName);
        if (!actionRule || !actionRule.block) {
            this.resolvePendingActionEffect(prefixMessage);
            return;
        }

        const eligibleBlockers = this.getEligibleBlockers(this.pendingAction);
        if (eligibleBlockers.length === 0) {
            this.resolvePendingActionEffect(joinMessage(prefixMessage, '当前没有玩家可以阻止这次行动。'));
            return;
        }

        this.pendingAction.challenge = null;
        this.pendingAction.block = {
            eligibleBlockers: new Set(eligibleBlockers),
            passedPlayers: new Set(),
            blockerId: null,
            claimedRole: null,
            claimedRoleName: null,
            roleOptions: [...actionRule.block.roles],
            eligibleChallengers: new Set(),
            passedChallengers: new Set()
        };

        this.roomPhase = PHASES.BLOCK;
        this.setRoomMessage(joinMessage(prefixMessage, `${this.summarizeAction(this.pendingAction)}，现在进入阻止阶段。`), {
            logType: 'block'
        });
        this.broadcastState();
    }

    finishBlockedAction(prefixMessage, logType = 'block') {
        if (!this.pendingAction) {
            return;
        }

        const blockerId = this.pendingAction.block && this.pendingAction.block.blockerId ? this.pendingAction.block.blockerId : '阻止方';
        this.finalizeAction(
            joinMessage(prefixMessage, `${blockerId} 的阻止成立，本次【${this.pendingAction.label}】被取消。`),
            this.pendingAction.actorId,
            logType
        );
    }

    continueActionAfterSuccessfulClaim(prefixMessage) {
        if (!this.pendingAction) {
            return;
        }

        const actionRule = this.getActionRule(this.pendingAction.actionName);
        if (actionRule && actionRule.block) {
            this.beginBlockPhase(prefixMessage);
            return;
        }

        this.resolvePendingActionEffect(prefixMessage);
    }

    cancelActionAfterFailedClaim(prefixMessage, logType = 'challenge') {
        if (!this.pendingAction) {
            return;
        }

        this.finalizeAction(joinMessage(prefixMessage, `本次【${this.pendingAction.label}】被取消。`), this.pendingAction.actorId, logType);
    }

    beginActionChallengePhase() {
        if (!this.pendingAction) {
            return;
        }

        const eligiblePlayers = this.getEligibleActionChallengers(this.pendingAction.actorId);
        this.pendingAction.challenge = {
            source: 'action',
            eligiblePlayers: new Set(eligiblePlayers),
            passedPlayers: new Set()
        };

        this.roomPhase = PHASES.ACTION_CHALLENGE;

        if (eligiblePlayers.length === 0) {
            this.continueActionAfterSuccessfulClaim('没有其他存活玩家可以质疑这次行动。');
            return;
        }

        this.setRoomMessage(`${this.summarizeAction(this.pendingAction)}，等待其他玩家决定是否质疑。`, {
            logType: 'action'
        });
        this.broadcastState();
    }

    resolveActionChallenge(challengerId) {
        if (!this.pendingAction || !this.pendingAction.claimedRole) {
            return;
        }

        const actorId = this.pendingAction.actorId;
        const actorState = this.roomState[actorId];
        const actorHasClaim = Boolean(actorState) && actorState.cards.includes(this.pendingAction.claimedRole);

        if (actorHasClaim) {
            this.recycleClaimedRole(actorId, this.pendingAction.claimedRole);
            this.beginLoseInfluence(
                challengerId,
                `${challengerId} 质疑失败，${actorId} 证明了自己持有【${this.pendingAction.claimedRoleName}】，${challengerId} 需要失去 1 张身份牌。`,
                'continue_after_action_challenge',
                'challenge'
            );
            return;
        }

        this.beginLoseInfluence(
            actorId,
            `${challengerId} 质疑成功，${actorId} 没有【${this.pendingAction.claimedRoleName}】，本次【${this.pendingAction.label}】取消，${actorId} 需要失去 1 张身份牌。`,
            'cancel_action',
            'challenge'
        );
    }

    resolveBlockChallenge(challengerId) {
        if (!this.pendingAction || !this.pendingAction.block || !this.pendingAction.block.blockerId || !this.pendingAction.block.claimedRole) {
            return;
        }

        const blockerId = this.pendingAction.block.blockerId;
        const blockerState = this.roomState[blockerId];
        const blockerHasClaim = Boolean(blockerState) && blockerState.cards.includes(this.pendingAction.block.claimedRole);

        if (blockerHasClaim) {
            this.recycleClaimedRole(blockerId, this.pendingAction.block.claimedRole);
            this.beginLoseInfluence(
                challengerId,
                `${challengerId} 质疑阻止失败，${blockerId} 证明了自己持有【${this.pendingAction.block.claimedRoleName}】，${challengerId} 需要失去 1 张身份牌。`,
                'block_succeeds',
                'challenge'
            );
            return;
        }

        this.beginLoseInfluence(
            blockerId,
            `${challengerId} 质疑阻止成功，${blockerId} 没有【${this.pendingAction.block.claimedRoleName}】，阻止失效，${blockerId} 需要失去 1 张身份牌。`,
            'resolve_action_after_failed_block',
            'challenge'
        );
    }
    isEligibleActionChallenger(playerId) {
        return this.roomPhase === PHASES.ACTION_CHALLENGE
            && Boolean(this.pendingAction)
            && Boolean(this.pendingAction.challenge)
            && this.pendingAction.actorId !== playerId
            && this.pendingAction.challenge.eligiblePlayers.has(playerId)
            && !this.pendingAction.challenge.passedPlayers.has(playerId)
            && this.isPlayerAlive(playerId);
    }

    isEligibleBlocker(playerId) {
        return this.roomPhase === PHASES.BLOCK
            && Boolean(this.pendingAction)
            && Boolean(this.pendingAction.block)
            && !this.pendingAction.block.blockerId
            && this.pendingAction.block.eligibleBlockers.has(playerId)
            && !this.pendingAction.block.passedPlayers.has(playerId)
            && this.isPlayerAlive(playerId);
    }

    isEligibleBlockChallenger(playerId) {
        return this.roomPhase === PHASES.BLOCK_CHALLENGE
            && Boolean(this.pendingAction)
            && Boolean(this.pendingAction.block)
            && Boolean(this.pendingAction.block.blockerId)
            && this.pendingAction.block.blockerId !== playerId
            && this.pendingAction.block.eligibleChallengers.has(playerId)
            && !this.pendingAction.block.passedChallengers.has(playerId)
            && this.isPlayerAlive(playerId);
    }

    removePlayer(playerId) {
        const playerIndex = this.playersList.indexOf(playerId);
        if (playerIndex !== -1) {
            this.playersList.splice(playerIndex, 1);

            if (playerIndex < this.currentTurnIndex) {
                this.currentTurnIndex -= 1;
            }

            if (this.currentTurnIndex >= this.playersList.length) {
                this.currentTurnIndex = 0;
            }
        }

        delete this.roomState[playerId];
    }

    handlePlayerAction(playerId, actionName, targetId) {
        const actionRule = this.getActionRule(actionName);
        const currentPlayer = this.getCurrentTurnPlayer();

        if (!actionRule || this.roomPhase !== PHASES.TURN || playerId !== currentPlayer || !this.isPlayerAlive(playerId)) {
            return;
        }

        const playerState = this.roomState[playerId];
        if (!playerState) {
            return;
        }

        if (playerState.coins >= 10 && actionName !== 'coup') {
            this.setRoomMessage(`${playerId} 已有 10+ 金币，必须发动【政变】。`, { logType: 'action' });
            this.broadcastState();
            return;
        }

        if (actionRule.cost && playerState.coins < actionRule.cost) {
            this.setRoomMessage(`${playerId} 当前无法支付【${actionRule.label}】所需的 ${actionRule.cost} 块。`, {
                logType: 'action'
            });
            this.broadcastState();
            return;
        }

        if (actionRule.requiresTarget) {
            if (!targetId || targetId === playerId || !this.roomState[targetId] || !this.isPlayerAlive(targetId)) {
                this.setRoomMessage(`${playerId} 发起【${actionRule.label}】时没有选择有效目标。`, {
                    logType: 'action'
                });
                this.broadcastState();
                return;
            }
        }

        if (actionRule.cost) {
            playerState.coins -= actionRule.cost;
        }

        this.pendingAction = this.createPendingAction(playerId, actionName, targetId);

        if (actionRule.challengeRole) {
            this.beginActionChallengePhase();
            return;
        }

        if (actionRule.block) {
            this.beginBlockPhase();
            return;
        }

        this.resolvePendingActionEffect();
    }

    handleChallengeResponse(playerId, response) {
        if (!this.isEligibleActionChallenger(playerId)) {
            return;
        }

        if (response === 'challenge') {
            this.resolveActionChallenge(playerId);
            return;
        }

        if (response !== 'pass') {
            return;
        }

        this.pendingAction.challenge.passedPlayers.add(playerId);

        if (this.everyoneHandled(this.pendingAction.challenge.eligiblePlayers, this.pendingAction.challenge.passedPlayers)) {
            this.continueActionAfterSuccessfulClaim('所有其他玩家都选择了【不质疑】。');
            return;
        }

        this.setRoomMessage(`${playerId} 选择了【不质疑】，等待其他玩家继续响应。`, { logType: 'challenge' });
        this.broadcastState();
    }

    handleBlockResponse(playerId, response, role) {
        if (!this.isEligibleBlocker(playerId)) {
            return;
        }

        if (response === 'pass') {
            this.pendingAction.block.passedPlayers.add(playerId);

            if (this.everyoneHandled(this.pendingAction.block.eligibleBlockers, this.pendingAction.block.passedPlayers)) {
                this.pendingAction.block = null;
                this.resolvePendingActionEffect('所有可阻止玩家都选择了【不阻止】。');
                return;
            }

            this.setRoomMessage(`${playerId} 选择了【不阻止】，等待其他可阻止玩家继续表态。`, {
                logType: 'block'
            });
            this.broadcastState();
            return;
        }

        if (response !== 'block' || !this.pendingAction.block.roleOptions.includes(role)) {
            return;
        }

        this.pendingAction.block.blockerId = playerId;
        this.pendingAction.block.claimedRole = role;
        this.pendingAction.block.claimedRoleName = this.getRoleLabel(role);
        this.pendingAction.block.eligibleChallengers = new Set(this.getEligibleBlockChallengers(playerId));
        this.pendingAction.block.passedChallengers = new Set();
        this.roomPhase = PHASES.BLOCK_CHALLENGE;

        if (this.pendingAction.block.eligibleChallengers.size === 0) {
            this.finishBlockedAction(`${playerId} 声称用【${this.pendingAction.block.claimedRoleName}】阻止了这次行动，且无人可以质疑。`);
            return;
        }

        this.setRoomMessage(`${playerId} 声称自己持有【${this.pendingAction.block.claimedRoleName}】，要阻止这次【${this.pendingAction.label}】。`, {
            logType: 'block'
        });
        this.broadcastState();
    }

    handleBlockChallengeResponse(playerId, response) {
        if (!this.isEligibleBlockChallenger(playerId)) {
            return;
        }

        if (response === 'challenge') {
            this.resolveBlockChallenge(playerId);
            return;
        }

        if (response !== 'pass') {
            return;
        }

        this.pendingAction.block.passedChallengers.add(playerId);

        if (this.everyoneHandled(this.pendingAction.block.eligibleChallengers, this.pendingAction.block.passedChallengers)) {
            this.finishBlockedAction('所有其他玩家都选择了【不质疑这次阻止】。');
            return;
        }

        this.setRoomMessage(`${playerId} 接受了这次阻止，等待其他玩家继续响应。`, {
            logType: 'challenge'
        });
        this.broadcastState();
    }

    handleExchangeChoice(playerId, selectedIndices) {
        if (this.roomPhase !== PHASES.EXCHANGE || !this.pendingAction || this.pendingAction.actorId !== playerId || !Array.isArray(selectedIndices)) {
            return;
        }

        const actorState = this.roomState[playerId];
        if (!actorState || !Array.isArray(this.pendingAction.exchangeOptions)) {
            return;
        }

        const uniqueIndices = Array.from(new Set(selectedIndices.map((value) => Number(value))));
        if (uniqueIndices.length !== this.pendingAction.exchangeKeepCount) {
            return;
        }

        const indexIsValid = uniqueIndices.every((index) => Number.isInteger(index) && index >= 0 && index < this.pendingAction.exchangeOptions.length);
        if (!indexIsValid) {
            return;
        }

        const selectedIndexSet = new Set(uniqueIndices);
        const keptCards = this.pendingAction.exchangeOptions.filter((card, index) => selectedIndexSet.has(index));
        const returnedCards = this.pendingAction.exchangeOptions.filter((card, index) => !selectedIndexSet.has(index));

        actorState.cards = keptCards;
        this.deck.push(...returnedCards);
        this.shuffleDeck();

        this.pendingAction.exchangeOptions = null;
        this.pendingAction.exchangeKeepCount = null;

        this.finalizeAction(`${playerId} 完成了【${this.pendingAction.label}】。`, playerId, 'action');
    }
    handleLoseCard(playerId, cardIndex) {
        if (this.roomPhase !== PHASES.LOSE_INFLUENCE || !this.pendingLoss || this.pendingLoss.playerId !== playerId) {
            return;
        }

        const playerState = this.roomState[playerId];
        const normalizedIndex = Number(cardIndex);
        if (!playerState || !Number.isInteger(normalizedIndex) || normalizedIndex < 0 || normalizedIndex >= playerState.cards.length) {
            return;
        }

        const [lostCard] = playerState.cards.splice(normalizedIndex, 1);
        playerState.revealedCards.push(lostCard);

        const resolutionType = this.pendingLoss.resolutionType;
        const prefixMessage = `${playerId} 失去了【${this.getRoleLabel(lostCard)}】${playerState.cards.length === 0 ? '，已出局' : ''}。`;

        this.pendingLoss = null;
        this.setRoomMessage(prefixMessage, { logType: 'loss' });

        if (this.maybeEndGame(prefixMessage)) {
            return;
        }

        if (resolutionType === 'continue_after_action_challenge') {
            this.continueActionAfterSuccessfulClaim(prefixMessage);
            return;
        }

        if (resolutionType === 'cancel_action') {
            this.cancelActionAfterFailedClaim(prefixMessage, 'challenge');
            return;
        }

        if (resolutionType === 'block_succeeds') {
            this.finishBlockedAction(prefixMessage, 'block');
            return;
        }

        if (resolutionType === 'resolve_action_after_failed_block') {
            if (this.pendingAction) {
                this.pendingAction.block = null;
            }
            this.resolvePendingActionEffect(prefixMessage);
            return;
        }

        if (resolutionType === 'end_turn') {
            this.finalizeAction(
                joinMessage(prefixMessage, `${this.pendingAction.actorId} 的【${this.pendingAction.label}】结算完成。`),
                this.pendingAction.actorId,
                'action'
            );
        }
    }

    handleDisconnect(playerId) {
        if (this.isQueuedPlayer(playerId)) {
            this.removeQueuedPlayer(playerId);
            const ownerChanged = this.roomOwnerId === playerId && this.ensureRoomOwner();

            if (this.totalConnectedPlayers() === 0) {
                this.resetState();
                this.scheduleEmptyCleanup();
                return;
            }

            const ownerMessage = ownerChanged && this.roomOwnerId
                ? `新的房主是 ${this.roomOwnerId}。`
                : '';
            this.setRoomMessage(joinMessage(`${playerId} 已离开旁观席。`, ownerMessage), { logType: 'system' });
            this.broadcastState();
            return;
        }

        const wasActor = this.pendingAction && this.pendingAction.actorId === playerId;
        const wasTarget = this.pendingAction && this.pendingAction.targetId === playerId;
        const wasPendingLossPlayer = this.pendingLoss && this.pendingLoss.playerId === playerId;
        const wasBlocker = this.pendingAction && this.pendingAction.block && this.pendingAction.block.blockerId === playerId;

        this.removePlayer(playerId);
        this.readyPlayers.delete(playerId);
        const ownerChanged = this.roomOwnerId === playerId && this.ensureRoomOwner();

        if (this.playersList.length === 0) {
            this.recoverRoomAfterActivePlayersEmptied(`${playerId} 已离开房间。`);
            return;
        }

        if (this.roomPhase === PHASES.WAITING) {
            const ownerMessage = ownerChanged && this.roomOwnerId
                ? `新的房主是 ${this.roomOwnerId}。`
                : '';
            this.enterWaitingForPlayers(joinMessage(`${playerId} 已离开房间，等待更多玩家加入。`, ownerMessage));
            return;
        }

        if (this.roomPhase === PHASES.GAME_OVER) {
            this.normalizeCurrentTurn();
            const ownerMessage = ownerChanged && this.roomOwnerId
                ? `新的房主是 ${this.roomOwnerId}。`
                : '';
            this.setRoomMessage(joinMessage(`${playerId} 已离开房间。系统稍后会回到准备区。`, ownerMessage), { logType: 'system' });
            this.broadcastState();
            return;
        }

        if (this.maybeEndGame(`${playerId} 已离开房间。`)) {
            return;
        }

        if (wasPendingLossPlayer) {
            const resolutionType = this.pendingLoss.resolutionType;
            this.pendingLoss = null;

            if (resolutionType === 'continue_after_action_challenge') {
                this.continueActionAfterSuccessfulClaim(`${playerId} 已离开房间。`);
                return;
            }

            if (resolutionType === 'cancel_action') {
                this.cancelActionAfterFailedClaim(`${playerId} 已离开房间。`, 'system');
                return;
            }

            if (resolutionType === 'block_succeeds') {
                this.finishBlockedAction(`${playerId} 已离开房间。`, 'system');
                return;
            }

            if (resolutionType === 'resolve_action_after_failed_block') {
                if (this.pendingAction) {
                    this.pendingAction.block = null;
                }
                this.resolvePendingActionEffect(`${playerId} 已离开房间。`);
                return;
            }

            if (resolutionType === 'end_turn') {
                this.finalizeAction(`${playerId} 已离开房间，当前行动流程结束。`, this.pendingAction ? this.pendingAction.actorId : null, 'system');
                return;
            }
        }

        if (this.pendingAction) {
            if (wasActor) {
                this.finalizeAction(`${playerId} 已离开房间，当前待结算行动已取消。`, playerId, 'system');
                return;
            }

            if (wasTarget) {
                this.finalizeAction(
                    `${playerId} 已离开房间，当前【${this.pendingAction.label}】失去目标并被取消。`,
                    this.pendingAction.actorId,
                    'system'
                );
                return;
            }

            if (this.roomPhase === PHASES.EXCHANGE && this.pendingAction.actorId === playerId) {
                this.finalizeAction(`${playerId} 已离开房间，当前【${this.pendingAction.label}】已取消。`, playerId, 'system');
                return;
            }

            if (this.roomPhase === PHASES.ACTION_CHALLENGE && this.pendingAction.challenge) {
                this.pendingAction.challenge.eligiblePlayers.delete(playerId);
                this.pendingAction.challenge.passedPlayers.delete(playerId);

                if (this.pendingAction.challenge.eligiblePlayers.size === 0 || this.everyoneHandled(this.pendingAction.challenge.eligiblePlayers, this.pendingAction.challenge.passedPlayers)) {
                    this.continueActionAfterSuccessfulClaim(`${playerId} 离开后无人再提出质疑。`);
                    return;
                }
            }

            if (this.roomPhase === PHASES.BLOCK && this.pendingAction.block) {
                this.pendingAction.block.eligibleBlockers.delete(playerId);
                this.pendingAction.block.passedPlayers.delete(playerId);

                if (this.pendingAction.block.eligibleBlockers.size === 0 || this.everyoneHandled(this.pendingAction.block.eligibleBlockers, this.pendingAction.block.passedPlayers)) {
                    this.pendingAction.block = null;
                    this.resolvePendingActionEffect(`${playerId} 离开后无人再阻止这次行动。`);
                    return;
                }
            }

            if (this.roomPhase === PHASES.BLOCK_CHALLENGE && this.pendingAction.block) {
                if (wasBlocker) {
                    this.pendingAction.block = null;
                    this.resolvePendingActionEffect(`${playerId} 已离开房间，这次阻止失效。`);
                    return;
                }

                this.pendingAction.block.eligibleChallengers.delete(playerId);
                this.pendingAction.block.passedChallengers.delete(playerId);

                if (this.pendingAction.block.eligibleChallengers.size === 0 || this.everyoneHandled(this.pendingAction.block.eligibleChallengers, this.pendingAction.block.passedChallengers)) {
                    this.finishBlockedAction(`${playerId} 离开后无人再质疑这次阻止。`);
                    return;
                }
            }
        }

        this.normalizeCurrentTurn();
        const ownerMessage = ownerChanged && this.roomOwnerId
            ? `新的房主是 ${this.roomOwnerId}。`
            : '';
        this.setRoomMessage(joinMessage(`${playerId} 已离开房间。`, ownerMessage), { logType: 'system' });
        this.broadcastState();
    }
    attachClient(ws, preferredName, reconnectToken) {
        this.cancelEmptyCleanup();

        const reconnectPlayerId = this.getReconnectPlayerId(reconnectToken);
        if (reconnectPlayerId) {
            const resolvedReconnectToken = this.getReconnectTokenForPlayer(reconnectPlayerId);
            this.replaceExistingClient(reconnectPlayerId);
            this.bindClient(ws, reconnectPlayerId, resolvedReconnectToken);
            this.markPlayerOnline(reconnectPlayerId);

            ws.send(JSON.stringify({
                type: 'welcome',
                playerId: reconnectPlayerId,
                roomId: this.roomId,
                reconnectToken: resolvedReconnectToken,
                reconnected: true
            }));

            this.setRoomMessage(`${reconnectPlayerId} 已重新连接，继续当前房间。`, { logType: 'system' });
            this.broadcastState();
            return reconnectPlayerId;
        }

        const playerId = this.allocatePlayerId(preferredName);
        const assignedReconnectToken = this.getReconnectTokenForPlayer(playerId);
        this.bindClient(ws, playerId, assignedReconnectToken);

        ws.send(JSON.stringify({
            type: 'welcome',
            playerId,
            roomId: this.roomId,
            reconnectToken: assignedReconnectToken,
            reconnected: false
        }));

        if (this.roomPhase === PHASES.WAITING) {
            this.addPlayerToLobby(playerId);
            const becameOwner = this.roomOwnerId === playerId;

            const ownerMessage = becameOwner
                ? `${playerId} 成为了房主。`
                : `当前房主是 ${this.roomOwnerId}。`;
            this.enterWaitingForPlayers(joinMessage(`${playerId} 已加入房间。`, ownerMessage));

            return playerId;
        }

        this.queuedPlayers.push(playerId);
        this.setRoomMessage(`${playerId} 已加入房间，当前对局进行中，将在下一局自动加入。`, { logType: 'system' });
        this.broadcastState();
        return playerId;
    }

    detachClient(ws) {
        this.removeClientReference(ws);

        if (!ws.playerId) {
            if (this.clients.size === 0 && this.totalConnectedPlayers() === 0) {
                this.scheduleEmptyCleanup();
            }
            return;
        }

        if (ws.allowReconnect === false) {
            this.releasePlayerSession(ws.playerId);
            this.handleDisconnect(ws.playerId);
        } else if (this.scheduleReconnectGracePeriod(ws.playerId)) {
            this.setRoomMessage(`${ws.playerId} 已断线，系统会保留座位 ${Math.floor(RECONNECT_GRACE_MS / 1000)} 秒等待重连。`, {
                logType: 'system'
            });
            this.broadcastState();
        } else {
            this.handleDisconnect(ws.playerId);
        }

        if (this.clients.size === 0 && this.totalConnectedPlayers() === 0) {
            this.scheduleEmptyCleanup();
        }
    }
}

function getRoom(roomId) {
    return rooms.get(sanitizeRoomId(roomId)) || null;
}

function createRoom(roomId) {
    const normalizedRoomId = sanitizeRoomId(roomId) || generateRoomId();

    if (rooms.has(normalizedRoomId)) {
        return rooms.get(normalizedRoomId);
    }

    const room = new GameRoom(normalizedRoomId, () => {
        rooms.delete(normalizedRoomId);
    });

    room.scheduleEmptyCleanup();
    rooms.set(normalizedRoomId, room);
    return room;
}

function getLanUrls(port) {
    const interfaces = os.networkInterfaces();
    const urls = [];

    for (const interfaceInfo of Object.values(interfaces)) {
        if (!Array.isArray(interfaceInfo)) {
            continue;
        }

        for (const addressInfo of interfaceInfo) {
            if (addressInfo.family !== 'IPv4' || addressInfo.internal) {
                continue;
            }

            urls.push(`http://${addressInfo.address}:${port}`);
        }
    }

    return urls;
}

app.post('/api/rooms', (request, response) => {
    const room = createRoom();
    const origin = buildRequestOrigin(request);
    const joinStatus = room.getJoinStatus();

    response.status(201).json({
        roomId: room.roomId,
        roomUrl: buildRoomUrl(origin, room.roomId),
        isLocked: room.isLocked,
        maxPlayers: room.maxPlayers,
        connectedPlayerCount: room.totalConnectedPlayers(),
        onlinePlayerCount: room.getOnlinePlayerCount(),
        joinable: joinStatus.joinable
    });
});

app.get('/api/rooms/:roomId', (request, response) => {
    const room = getRoom(request.params.roomId);
    if (!room) {
        response.status(404).json({
            error: 'ROOM_NOT_FOUND',
            message: '房间不存在，可能已经过期。'
        });
        return;
    }

    const origin = buildRequestOrigin(request);
    const joinStatus = room.getJoinStatus();
    response.status(200).json({
        roomId: room.roomId,
        roomUrl: buildRoomUrl(origin, room.roomId),
        ownerId: room.roomOwnerId,
        playerCount: room.playersList.length,
        spectatorCount: room.queuedPlayers.length,
        readyCount: room.getReadyActivePlayers().length,
        connectedPlayerCount: room.totalConnectedPlayers(),
        onlinePlayerCount: room.getOnlinePlayerCount(),
        phase: room.roomPhase,
        isLocked: room.isLocked,
        maxPlayers: room.maxPlayers,
        joinable: joinStatus.joinable,
        joinBlockReason: joinStatus.reason,
        joinBlockMessage: joinStatus.message
    });
});

wss.on('connection', (ws, request) => {
    const requestUrl = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    const roomId = sanitizeRoomId(requestUrl.searchParams.get('room'));
    const preferredName = normalizePlayerName(requestUrl.searchParams.get('name'));
    const reconnectToken = sanitizeReconnectToken(requestUrl.searchParams.get('reconnectToken'));

    if (requestUrl.pathname !== '/ws') {
        ws.send(JSON.stringify({
            type: 'error',
            message: 'WebSocket 路径无效。'
        }));
        ws.close();
        return;
    }

    if (!roomId) {
        ws.send(JSON.stringify({
            type: 'error',
            message: '缺少有效的房间号。'
        }));
        ws.close();
        return;
    }

    const room = getRoom(roomId);
    if (!room) {
        ws.send(JSON.stringify({
            type: 'error',
            message: '房间不存在，可能已经过期。'
        }));
        ws.close();
        return;
    }

    const isReconnectAttempt = room.canReconnectPlayer(reconnectToken);
    const joinStatus = room.getJoinStatus();
    if (!isReconnectAttempt && !joinStatus.joinable) {
        ws.send(JSON.stringify({
            type: 'error',
            code: joinStatus.reason,
            message: joinStatus.message
        }));
        ws.close(ROOM_CLOSE_CODES.REJECTED);
        return;
    }

    room.attachClient(ws, preferredName, reconnectToken);

    ws.on('message', (rawMessage) => {
        let data;

        try {
            data = JSON.parse(rawMessage.toString());
        } catch (error) {
            return;
        }

        if (!ws.roomRef) {
            return;
        }

        if (data.type === 'action') {
            ws.roomRef.handlePlayerAction(ws.playerId, data.action, data.target);
            return;
        }

        if (data.type === 'lobby_ready') {
            ws.roomRef.handleLobbyReady(ws.playerId, Boolean(data.ready));
            return;
        }

        if (data.type === 'start_game') {
            ws.roomRef.handleStartGame(ws.playerId);
            return;
        }

        if (data.type === 'leave_room') {
            ws.allowReconnect = false;
            ws.close();
            return;
        }

        if (data.type === 'room_settings') {
            ws.roomRef.handleRoomSettingsUpdate(ws.playerId, data);
            return;
        }

        if (data.type === 'kick_player') {
            ws.roomRef.handleKickPlayer(ws.playerId, data.targetId);
            return;
        }

        if (data.type === 'challenge_response') {
            ws.roomRef.handleChallengeResponse(ws.playerId, data.response);
            return;
        }

        if (data.type === 'block_response') {
            ws.roomRef.handleBlockResponse(ws.playerId, data.response, data.role);
            return;
        }

        if (data.type === 'block_challenge_response') {
            ws.roomRef.handleBlockChallengeResponse(ws.playerId, data.response);
            return;
        }

        if (data.type === 'lose_card') {
            ws.roomRef.handleLoseCard(ws.playerId, data.cardIndex);
            return;
        }

        if (data.type === 'exchange_choice') {
            ws.roomRef.handleExchangeChoice(ws.playerId, data.selectedIndices);
        }
    });

    ws.on('close', () => {
        if (ws.roomRef) {
            ws.roomRef.detachClient(ws);
            ws.roomRef = null;
        }
    });
});
console.log('================================');
console.log('Coup Web server is starting...');
console.log('================================');

server.listen(PORT, HOST, () => {
    console.log(`Server is listening on http://localhost:${PORT}`);

    const lanUrls = getLanUrls(PORT);
    if (lanUrls.length > 0) {
        console.log(`LAN access: ${lanUrls.join(' , ')}`);
    }
});









