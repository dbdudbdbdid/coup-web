const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';

const ROLE_NAMES = {
    duke: '公爵',
    assassin: '刺客',
    captain: '队长',
    ambassador: '大使',
    contessa: '女伯爵'
};
const ACTION_META = {
    income: { label: '拿 1 块（收入）' },
    foreign_aid: { label: '拿 2 块（援助）' },
    duke_tax: { label: '拿 3 块（公爵）' },
    assassinate: { label: '刺杀（3 块）', needsTarget: true, minCoins: 3 },
    steal: { label: '偷 2 块（队长）', needsTarget: true },
    exchange: { label: '交换手牌（大使）' },
    coup: { label: '发动政变（7 块）', needsTarget: true, minCoins: 7 }
};
const ROOM_CAPACITY_OPTIONS = [2, 3, 4, 5, 6];
const RECONNECT_TOKEN_STORAGE_KEY = 'coup_reconnect_tokens';

let ws = null;
let myPlayerId = '';
let latestSnapshot = null;
let pendingTargetAction = null;
let selectedExchangeIndices = new Set();
let lastRenderedLogId = 0;
let currentRoomId = getRoomIdFromLocation();
let currentRoomLink = currentRoomId ? buildRoomLink(currentRoomId) : '';
let isIntentionalClose = false;

document.getElementById('create-room-btn').addEventListener('click', createRoomAndEnter);
document.getElementById('join-room-btn').addEventListener('click', joinRoomFromInput);
document.getElementById('copy-room-link').addEventListener('click', copyRoomLink);
document.getElementById('leave-room').addEventListener('click', leaveRoom);
document.getElementById('go-home-btn').addEventListener('click', goHome);
document.getElementById('ready-toggle-btn').addEventListener('click', toggleReadyState);
document.getElementById('host-start-btn').addEventListener('click', sendStartGame);
document.getElementById('room-lock-btn').addEventListener('click', toggleRoomLock);
document.getElementById('room-capacity-select').addEventListener('change', updateRoomCapacity);
window.addEventListener('popstate', handleRouteChange);

bootstrap();

function bootstrap() {
    const savedName = window.localStorage.getItem('coup_player_name') || '';
    document.getElementById('name-input').value = savedName;
    document.getElementById('room-input').value = currentRoomId;
    populateRoomCapacityOptions();
    refreshLobbyContext();
}

function getRoomIdFromLocation() {
    const match = window.location.pathname.match(/^\/room\/([A-Za-z0-9_-]+)/);
    return match ? sanitizeRoomId(match[1]) : '';
}

function sanitizeRoomId(roomId) {
    return String(roomId || '')
        .trim()
        .toUpperCase()
        .replace(/[^A-Z0-9]/g, '')
        .slice(0, 6);
}

function normalizePlayerName(name) {
    return String(name || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 16);
}

function buildRoomLink(roomId) {
    return `${window.location.origin}/room/${roomId}`;
}

function loadReconnectTokens() {
    try {
        const raw = window.localStorage.getItem(RECONNECT_TOKEN_STORAGE_KEY);
        if (!raw) {
            return {};
        }

        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
        return {};
    }
}

function saveReconnectTokens(tokens) {
    window.localStorage.setItem(RECONNECT_TOKEN_STORAGE_KEY, JSON.stringify(tokens));
}

function getStoredReconnectToken(roomId) {
    const normalizedRoomId = sanitizeRoomId(roomId);
    if (!normalizedRoomId) {
        return '';
    }

    return String(loadReconnectTokens()[normalizedRoomId] || '');
}

function setStoredReconnectToken(roomId, reconnectToken) {
    const normalizedRoomId = sanitizeRoomId(roomId);
    if (!normalizedRoomId || !reconnectToken) {
        return;
    }

    const tokens = loadReconnectTokens();
    tokens[normalizedRoomId] = reconnectToken;
    saveReconnectTokens(tokens);
}

function clearStoredReconnectToken(roomId) {
    const normalizedRoomId = sanitizeRoomId(roomId);
    if (!normalizedRoomId) {
        return;
    }

    const tokens = loadReconnectTokens();
    delete tokens[normalizedRoomId];
    saveReconnectTokens(tokens);
}

async function refreshLobbyContext() {
    currentRoomId = getRoomIdFromLocation();
    currentRoomLink = currentRoomId ? buildRoomLink(currentRoomId) : '';
    document.getElementById('room-input').value = currentRoomId;
    updateRoomHeader();

    if (!currentRoomId) {
        setConnectionStatus('你可以先创建一个房间，再把链接发给朋友。');
        document.getElementById('go-home-btn').classList.add('hidden');
        return;
    }

    document.getElementById('go-home-btn').classList.remove('hidden');
    setConnectionStatus(`正在查看房间 ${currentRoomId}...`);

    try {
        const response = await fetch(`/api/rooms/${currentRoomId}`);
        if (!response.ok) {
            clearStoredReconnectToken(currentRoomId);
            setConnectionStatus('这个房间不存在，可能已经过期。你可以返回首页重新创建。', 'error');
            return;
        }

        const roomMeta = await response.json();
        setConnectionStatus(buildRoomMetaStatus(roomMeta), roomMeta.joinable ? 'success' : 'error');
    } catch (error) {
        setConnectionStatus('暂时无法读取房间信息，请稍后再试。', 'error');
    }
}

function buildRoomMetaStatus(roomMeta) {
    if (!roomMeta) {
        return '暂时无法读取房间信息。';
    }

    const hasReconnectSeat = Boolean(getStoredReconnectToken(roomMeta.roomId));

    if (hasReconnectSeat && !roomMeta.joinable) {
        return `房间 ${roomMeta.roomId} 当前不接受新加入，但检测到你的保留座位，可以直接重连。`;
    }

    if (!roomMeta.joinable && roomMeta.joinBlockMessage) {
        return `房间 ${roomMeta.roomId} 暂不可加入：${roomMeta.joinBlockMessage}`;
    }

    const waitingText = roomMeta.phase === 'waiting_for_players'
        ? `，已准备 ${roomMeta.readyCount} 人`
        : '';

    return `房间 ${roomMeta.roomId} 可加入，当前在线 ${roomMeta.onlinePlayerCount}/${roomMeta.connectedPlayerCount} 人，房间上限 ${roomMeta.maxPlayers} 人${waitingText}。`;
}

function populateRoomCapacityOptions() {
    const select = document.getElementById('room-capacity-select');
    if (!select || select.options.length > 0) {
        return;
    }

    ROOM_CAPACITY_OPTIONS.forEach((capacity) => {
        const option = document.createElement('option');
        option.value = String(capacity);
        option.textContent = `${capacity} 人`;
        select.appendChild(option);
    });
}

function updateRoomHeader() {
    const roomChip = document.getElementById('room-chip');
    const roomToolbar = document.getElementById('room-toolbar');
    const roomLink = document.getElementById('room-link');

    if (!currentRoomId) {
        roomChip.classList.add('hidden');
        roomToolbar.classList.add('hidden');
        roomLink.textContent = '--';
        return;
    }

    roomChip.classList.remove('hidden');
    roomChip.textContent = `房间: ${currentRoomId}`;
    roomToolbar.classList.remove('hidden');
    roomLink.textContent = currentRoomLink;
}

function setConnectionStatus(message, tone = '') {
    const status = document.getElementById('connection-status');
    status.textContent = message;
    status.dataset.tone = tone;
}

function readNameInput() {
    const normalizedName = normalizePlayerName(document.getElementById('name-input').value);
    document.getElementById('name-input').value = normalizedName;
    return normalizedName;
}

function persistName(name) {
    window.localStorage.setItem('coup_player_name', name);
}

async function createRoomAndEnter() {
    const playerName = readNameInput();
    if (!playerName) {
        setConnectionStatus('请输入昵称后再创建房间。', 'error');
        return;
    }

    persistName(playerName);
    setConnectionStatus('正在创建房间...');

    try {
        const response = await fetch('/api/rooms', {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json'
            },
            body: JSON.stringify({})
        });

        if (!response.ok) {
            throw new Error('CREATE_ROOM_FAILED');
        }

        const payload = await response.json();
        navigateToRoom(payload.roomId);
        connectToRoom(payload.roomId, playerName);
    } catch (error) {
        setConnectionStatus('创建房间失败，请稍后再试。', 'error');
    }
}
async function joinRoomFromInput() {
    const playerName = readNameInput();
    if (!playerName) {
        setConnectionStatus('请输入昵称后再加入房间。', 'error');
        return;
    }

    const roomId = sanitizeRoomId(document.getElementById('room-input').value || currentRoomId);
    if (!roomId) {
        setConnectionStatus('请输入有效的房间号。', 'error');
        return;
    }

    persistName(playerName);
    setConnectionStatus(`正在检查房间 ${roomId}...`);

    try {
        const response = await fetch(`/api/rooms/${roomId}`);
        if (!response.ok) {
            setConnectionStatus('房间不存在，可能已经过期。', 'error');
            clearStoredReconnectToken(roomId);
            return;
        }

        const roomMeta = await response.json();
        if (!roomMeta.joinable && !getStoredReconnectToken(roomId)) {
            setConnectionStatus(roomMeta.joinBlockMessage || '这个房间暂时不能加入。', 'error');
            return;
        }

        navigateToRoom(roomId);
        connectToRoom(roomId, playerName);
    } catch (error) {
        setConnectionStatus('加入房间失败，请检查网络后重试。', 'error');
    }
}

function connectToRoom(roomId, playerName) {
    const normalizedRoomId = sanitizeRoomId(roomId);
    const normalizedName = normalizePlayerName(playerName);
    const reconnectToken = getStoredReconnectToken(normalizedRoomId);
    const activeSocketRoomId = ws && ws.roomId ? sanitizeRoomId(ws.roomId) : '';

    if (!normalizedRoomId || !normalizedName) {
        return;
    }

    if (ws && ws.readyState === WebSocket.OPEN && activeSocketRoomId === normalizedRoomId) {
        return;
    }

    if (ws) {
        clearStoredReconnectToken(activeSocketRoomId);
        closeSocketAndLeaveRoom();
    }

    currentRoomId = normalizedRoomId;
    currentRoomLink = buildRoomLink(normalizedRoomId);
    updateRoomHeader();
    setConnectionStatus(`正在连接房间 ${normalizedRoomId}...`);

    const wsUrl = new URL(`${protocol}//${window.location.host}/ws`);
    wsUrl.searchParams.set('room', normalizedRoomId);
    wsUrl.searchParams.set('name', normalizedName);
    if (reconnectToken) {
        wsUrl.searchParams.set('reconnectToken', reconnectToken);
    }

    const socket = new WebSocket(wsUrl);
    socket.roomId = normalizedRoomId;

    socket.onopen = () => {
        setConnectionStatus(`已连接到房间 ${normalizedRoomId}，等待服务器同步状态...`, 'success');
    };

    socket.onmessage = (event) => {
        const data = JSON.parse(event.data);

        if (data.type === 'welcome') {
            myPlayerId = data.playerId;
            if (data.reconnectToken) {
                setStoredReconnectToken(normalizedRoomId, data.reconnectToken);
            }
            document.getElementById('my-id').textContent = `你是: ${myPlayerId}`;
            if (data.reconnected) {
                setConnectionStatus(`已重新连接到房间 ${normalizedRoomId}。`, 'success');
            }
            showGameShell();
            return;
        }

        if (data.type === 'notice') {
            setConnectionStatus(data.message || '房间状态已更新。', data.tone || '');
            return;
        }

        if (data.type === 'error') {
            socket.__handledTerminalError = true;
            latestSnapshot = null;
            pendingTargetAction = null;
            selectedExchangeIndices.clear();
            if (data.code === 'PLAYER_KICKED') {
                clearStoredReconnectToken(normalizedRoomId);
            }
            setConnectionStatus(data.message || '连接房间失败。', 'error');
            hideGameShell();
            socket.close();
            return;
        }

        if (data.type === 'sync') {
            latestSnapshot = data;
            syncTransientState(data);
            renderSnapshot(data);
            showGameShell();
        }
    };

    socket.onclose = () => {
        const wasIntentional = isIntentionalClose;
        const hadTerminalError = Boolean(socket.__handledTerminalError);
        isIntentionalClose = false;

        if (ws === socket) {
            ws = null;
        }

        disableActionButtons();
        hideInteractionPanels();

        if (wasIntentional || hadTerminalError) {
            return;
        }

        hideGameShell();
        setConnectionStatus('连接已断开，你可以重新加入这个房间。', 'error');
    };

    ws = socket;
}

function navigateToRoom(roomId) {
    const normalizedRoomId = sanitizeRoomId(roomId);
    currentRoomId = normalizedRoomId;
    currentRoomLink = buildRoomLink(normalizedRoomId);
    window.history.pushState({}, '', `/room/${normalizedRoomId}`);
    document.getElementById('room-input').value = normalizedRoomId;
    updateRoomHeader();
}

function closeSocketAndLeaveRoom() {
    if (!ws) {
        return;
    }

    isIntentionalClose = true;
    ws.allowReconnect = false;
    if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({ type: 'leave_room' }));
    }
    ws.close();
    ws = null;
}

function handleRouteChange() {
    const nextRoomId = getRoomIdFromLocation();

    closeSocketAndLeaveRoom();

    clearStoredReconnectToken(currentRoomId);
    currentRoomId = nextRoomId;
    currentRoomLink = currentRoomId ? buildRoomLink(currentRoomId) : '';
    latestSnapshot = null;
    myPlayerId = '';
    document.getElementById('my-id').textContent = '你是: 未加入房间';
    hideGameShell();
    refreshLobbyContext();
}

function copyRoomLink() {
    if (!currentRoomLink) {
        return;
    }

    navigator.clipboard.writeText(currentRoomLink)
        .then(() => {
            setConnectionStatus('房间链接已复制，直接发给朋友即可。', 'success');
        })
        .catch(() => {
            setConnectionStatus('复制失败，请手动复制上面的房间链接。', 'error');
        });
}

function leaveRoom() {
    closeSocketAndLeaveRoom();

    clearStoredReconnectToken(currentRoomId);
    latestSnapshot = null;
    myPlayerId = '';
    pendingTargetAction = null;
    selectedExchangeIndices.clear();
    lastRenderedLogId = 0;
    document.getElementById('my-id').textContent = '你是: 未加入房间';
    hideGameShell();
    setConnectionStatus('你已离开房间。', 'success');
}

function goHome() {
    leaveRoom();
    currentRoomId = '';
    currentRoomLink = '';
    window.history.pushState({}, '', '/');
    document.getElementById('room-input').value = '';
    updateRoomHeader();
    refreshLobbyContext();
}

function showGameShell() {
    showElement('game-shell');
    hideElement('lobby-panel');
}

function hideGameShell() {
    showElement('lobby-panel');
    hideElement('game-shell');
    hideInteractionPanels();
}

function hideInteractionPanels() {
    hideElement('target-panel');
    hideElement('challenge-panel');
    hideElement('block-panel');
    hideElement('block-challenge-panel');
    hideElement('penalty-panel');
    hideElement('exchange-panel');
}

function syncTransientState(snapshot) {
    if (!canUseTurnActions(snapshot)) {
        pendingTargetAction = null;
    }

    if (snapshot.phase !== 'exchange_phase' || !snapshot.privateState || !Array.isArray(snapshot.privateState.exchangeOptions)) {
        selectedExchangeIndices.clear();
        return;
    }

    const optionCount = snapshot.privateState.exchangeOptions.length;
    const keepCount = snapshot.pendingAction ? snapshot.pendingAction.exchangeKeepCount : 0;
    const filtered = Array.from(selectedExchangeIndices).filter((index) => index >= 0 && index < optionCount);
    selectedExchangeIndices = new Set(filtered.slice(0, keepCount));
}

function renderSnapshot(snapshot) {
    updateIdentityBanner(snapshot);
    updateRoomHeader();
    updatePhaseMessage(snapshot);
    updateTurnStatus(snapshot);
    updateWaitingPanel(snapshot);
    updateRoomSettingsPanel(snapshot);
    updateActionButtons(snapshot);
    updateTargetPanel(snapshot);
    updateChallengePanel(snapshot);
    updateBlockPanel(snapshot);
    updateBlockChallengePanel(snapshot);
    updatePenaltyPanel(snapshot);
    updateExchangePanel(snapshot);
    updateLogPanel(snapshot);
    updateQueuedPlayers(snapshot);
    updatePlayers(snapshot);
}

function updateIdentityBanner(snapshot) {
    const idLabel = document.getElementById('my-id');

    if (!myPlayerId) {
        idLabel.textContent = '你是: 未加入房间';
        return;
    }

    if (snapshot.viewerMode === 'spectator') {
        idLabel.textContent = `你是: ${myPlayerId}（旁观中，下一局加入）`;
        return;
    }

    idLabel.textContent = `你是: ${myPlayerId}`;
}

function updatePhaseMessage(snapshot) {
    document.getElementById('phase-message').textContent = snapshot.phaseMessage || '等待玩家行动...';
}

function updateTurnStatus(snapshot) {
    const turnDisplay = document.getElementById('turn-display');
    const myState = snapshot.state[myPlayerId];
    const readyPlayers = Array.isArray(snapshot.readyPlayers) ? snapshot.readyPlayers : [];

    if (snapshot.viewerMode === 'spectator') {
        turnDisplay.textContent = snapshot.phase === 'game_over'
            ? '你正在旁观，这一局结算后房间会回到准备区。'
            : '你正在旁观，本局结束后会自动加入下一局。';
        turnDisplay.style.color = '#33506e';
        return;
    }

    if (!myState) {
        turnDisplay.textContent = '正在等待你的身份信息同步...';
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.phase === 'waiting_for_players') {
        const playerCount = Object.keys(snapshot.state).length;
        const readyCount = readyPlayers.length;
        if (snapshot.ownerId === myPlayerId) {
            turnDisplay.textContent = `你是房主。当前 ${playerCount} 人，已有 ${readyCount} 人准备，至少 2 人准备后可开始。`;
        } else {
            turnDisplay.textContent = `当前房主是 ${snapshot.ownerId || '待定'}。当前 ${playerCount} 人，已有 ${readyCount} 人准备。`;
        }
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.phase === 'game_over') {
        if (snapshot.turn === myPlayerId) {
            turnDisplay.textContent = '你赢了！房间会在几秒后回到准备区。';
            turnDisplay.style.color = '#355f3c';
            return;
        }

        if (snapshot.turn) {
            turnDisplay.textContent = `${snapshot.turn} 获胜！房间会在几秒后回到准备区。`;
            turnDisplay.style.color = '#8d5d14';
            return;
        }

        turnDisplay.textContent = '本局已结束，正在返回准备区。';
        turnDisplay.style.color = '#766455';
        return;
    }

    if (!myState.alive) {
        turnDisplay.textContent = '你已出局，等待本局结束。';
        turnDisplay.style.color = '#994336';
        return;
    }

    if (snapshot.phase === 'challenge_phase') {
        if (snapshot.pendingAction && snapshot.pendingAction.actorId === myPlayerId) {
            turnDisplay.textContent = '你已发起行动，等待其他玩家响应...';
            turnDisplay.style.color = '#8d5d14';
            return;
        }

        if (canChallengeAction(snapshot)) {
            turnDisplay.textContent = `${snapshot.pendingAction.actorId} 发起了【${snapshot.pendingAction.label}】，你要质疑吗？`;
            turnDisplay.style.color = '#994336';
            return;
        }

        if (hasPassedActionChallenge(snapshot)) {
            turnDisplay.textContent = '你已选择不质疑，等待其他玩家完成响应...';
            turnDisplay.style.color = '#766455';
            return;
        }

        turnDisplay.textContent = '等待其他玩家对当前行动作出响应...';
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.phase === 'block_phase') {
        if (canBlockAction(snapshot)) {
            turnDisplay.textContent = '你可以选择阻止或放行这次行动。';
            turnDisplay.style.color = '#355f3c';
            return;
        }

        if (hasPassedBlock(snapshot)) {
            turnDisplay.textContent = '你已选择不阻止，等待其他可阻止玩家表态...';
            turnDisplay.style.color = '#766455';
            return;
        }

        turnDisplay.textContent = '等待可阻止玩家决定是否阻止这次行动...';
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.phase === 'block_challenge_phase') {
        if (canChallengeBlock(snapshot)) {
            turnDisplay.textContent = `${snapshot.pendingAction.block.blockerId} 声称要阻止这次行动，你要质疑这次阻止吗？`;
            turnDisplay.style.color = '#994336';
            return;
        }

        if (hasPassedBlockChallenge(snapshot)) {
            turnDisplay.textContent = '你已接受这次阻止，等待其他玩家完成响应...';
            turnDisplay.style.color = '#766455';
            return;
        }

        turnDisplay.textContent = '等待其他玩家决定是否质疑这次阻止...';
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.phase === 'lose_influence') {
        if (snapshot.pendingLoss && snapshot.pendingLoss.playerId === myPlayerId) {
            turnDisplay.textContent = '你需要失去 1 张身份牌，请立即选择。';
            turnDisplay.style.color = '#994336';
            return;
        }

        turnDisplay.textContent = `等待 ${snapshot.pendingLoss.playerId} 选择要失去的身份牌。`;
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.phase === 'exchange_phase') {
        if (snapshot.pendingAction && snapshot.pendingAction.actorId === myPlayerId) {
            turnDisplay.textContent = '请选择你要保留的身份牌。';
            turnDisplay.style.color = '#8d5d14';
            return;
        }

        turnDisplay.textContent = `等待 ${snapshot.pendingAction.actorId} 完成换牌...`;
        turnDisplay.style.color = '#766455';
        return;
    }

    if (snapshot.turn === myPlayerId) {
        if (myState.coins >= 10) {
            turnDisplay.textContent = '你已有 10+ 金币，本回合必须发动政变。';
            turnDisplay.style.color = '#994336';
            return;
        }

        turnDisplay.textContent = '轮到你了，请选择行动。';
        turnDisplay.style.color = '#8d5d14';
        return;
    }

    if (snapshot.turn) {
        turnDisplay.textContent = `等待 ${snapshot.turn} 操作...`;
        turnDisplay.style.color = '#766455';
        return;
    }

    turnDisplay.textContent = '等待玩家加入...';
    turnDisplay.style.color = '#766455';
}

function updateWaitingPanel(snapshot) {
    const panel = document.getElementById('waiting-panel');
    const summary = document.getElementById('waiting-summary');
    const readyButton = document.getElementById('ready-toggle-btn');
    const startButton = document.getElementById('host-start-btn');
    const readyPlayers = Array.isArray(snapshot.readyPlayers) ? snapshot.readyPlayers : [];
    const readyCount = readyPlayers.length;
    const isOwner = snapshot.ownerId === myPlayerId;
    const iAmReady = readyPlayers.includes(myPlayerId);
    const activeCount = Object.keys(snapshot.state).length;
    const requiredReadyCount = Math.min(2, Math.max(activeCount, 2));
    const joinStatus = snapshot.isLocked ? '已锁定' : '开放加入';
    const onlineCount = Number(snapshot.onlinePlayerCount) || activeCount;

    if (snapshot.phase !== 'waiting_for_players') {
        hideElement(panel);
        return;
    }

    summary.textContent = `房主：${snapshot.ownerId || '待定'} · 已准备 ${readyCount}/${activeCount} 人 · 在线 ${onlineCount}/${snapshot.connectedPlayerCount} 人 · 房间上限 ${snapshot.maxPlayers} 人 · ${joinStatus} · 至少 ${requiredReadyCount} 人准备后可开始。`;

    readyButton.disabled = snapshot.viewerMode !== 'active';
    readyButton.textContent = iAmReady ? '取消准备' : '我已准备';
    startButton.disabled = !canHostStart(snapshot);
    startButton.textContent = isOwner ? '房主开始游戏' : '等待房主开始';

    showElement(panel);
}

function updateRoomSettingsPanel(snapshot) {
    const panel = document.getElementById('host-controls');
    const summary = document.getElementById('room-settings-summary');
    const capacitySelect = document.getElementById('room-capacity-select');
    const lockButton = document.getElementById('room-lock-btn');

    if (snapshot.phase !== 'waiting_for_players') {
        hideElement(panel);
        return;
    }

    populateRoomCapacityOptions();

    const isOwner = canManageRoom(snapshot);
    const maxPlayers = Number(snapshot.maxPlayers) || ROOM_CAPACITY_OPTIONS[ROOM_CAPACITY_OPTIONS.length - 1];
    const onlineCount = Number(snapshot.onlinePlayerCount) || 0;
    const roomStateText = snapshot.isLocked
        ? '已锁定，只有房内玩家可以继续准备。'
        : '开放加入中，朋友可以继续通过链接进入。';

    summary.textContent = `状态：${roomStateText} 当前在线 ${onlineCount}/${snapshot.connectedPlayerCount} 人，房间上限 ${maxPlayers} 人。`;
    capacitySelect.value = String(maxPlayers);
    capacitySelect.disabled = !isOwner;
    lockButton.disabled = !isOwner;
    lockButton.textContent = snapshot.isLocked ? '解锁房间' : '锁定房间';

    showElement(panel);
}

function updateActionButtons(snapshot) {
    const myState = snapshot.state[myPlayerId];
    const canAct = canUseTurnActions(snapshot);
    const actionButtons = document.querySelectorAll('.action-grid .action-btn');
    const aliveOpponents = getAliveOpponents(snapshot);

    actionButtons.forEach((button) => {
        button.disabled = !canAct;
    });

    if (!canAct || !myState) {
        return;
    }

    if (myState.coins < 3) {
        document.getElementById('btn-assassinate').disabled = true;
    }

    if (myState.coins < 7) {
        document.getElementById('btn-coup').disabled = true;
    }

    if (aliveOpponents.length === 0) {
        document.getElementById('btn-assassinate').disabled = true;
        document.getElementById('btn-steal').disabled = true;
        document.getElementById('btn-coup').disabled = true;
    }

    if (myState.coins >= 10) {
        actionButtons.forEach((button) => {
            button.disabled = true;
        });

        if (aliveOpponents.length > 0) {
            document.getElementById('btn-coup').disabled = false;
        }
    }
}

function updateTargetPanel(snapshot) {
    const panel = document.getElementById('target-panel');
    const text = document.getElementById('target-text');
    const options = document.getElementById('target-options');

    options.innerHTML = '';

    if (!pendingTargetAction || !canUseTurnActions(snapshot)) {
        hideElement(panel);
        return;
    }

    const targets = getAliveOpponents(snapshot);
    if (targets.length === 0) {
        pendingTargetAction = null;
        hideElement(panel);
        return;
    }

    const actionMeta = ACTION_META[pendingTargetAction];
    text.textContent = `为【${actionMeta.label}】选择目标：`;

    targets.forEach((targetId) => {
        const button = document.createElement('button');
        button.className = 'action-btn';
        button.textContent = targetId;
        button.onclick = () => confirmTargetSelection(targetId);
        options.appendChild(button);
    });

    showElement(panel);
}

function updateChallengePanel(snapshot) {
    const panel = document.getElementById('challenge-panel');
    const text = document.getElementById('challenge-text');

    if (!canChallengeAction(snapshot)) {
        hideElement(panel);
        return;
    }

    const targetText = snapshot.pendingAction.targetId ? ` 对 ${snapshot.pendingAction.targetId}` : '';
    text.textContent = `${snapshot.pendingAction.actorId}${targetText} 正在尝试【${snapshot.pendingAction.label}】。如果你怀疑他没有对应身份，现在可以发起质疑。`;
    showElement(panel);
}

function updateBlockPanel(snapshot) {
    const panel = document.getElementById('block-panel');
    const text = document.getElementById('block-text');
    const options = document.getElementById('block-options');

    options.innerHTML = '';

    if (!canBlockAction(snapshot)) {
        hideElement(panel);
        return;
    }

    const action = snapshot.pendingAction;
    const targetText = action.targetId ? ` 对你使用【${action.label}】` : ` 发起了【${action.label}】`;
    text.textContent = `${action.actorId}${targetText}。如果你要阻止，请选择声明的身份牌。`;

    action.block.roleOptions.forEach((role) => {
        const button = document.createElement('button');
        button.className = 'action-btn role-action';
        button.textContent = `阻止（${ROLE_NAMES[role] || role}）`;
        button.onclick = () => sendBlockResponse('block', role);
        options.appendChild(button);
    });

    const passButton = document.createElement('button');
    passButton.className = 'action-btn pass-btn';
    passButton.textContent = '不阻止';
    passButton.onclick = () => sendBlockResponse('pass');
    options.appendChild(passButton);

    showElement(panel);
}

function updateBlockChallengePanel(snapshot) {
    const panel = document.getElementById('block-challenge-panel');
    const text = document.getElementById('block-challenge-text');

    if (!canChallengeBlock(snapshot)) {
        hideElement(panel);
        return;
    }

    const block = snapshot.pendingAction.block;
    text.textContent = `${block.blockerId} 声称自己有【${block.claimedRoleName}】，要阻止这次【${snapshot.pendingAction.label}】。你要质疑这次阻止吗？`;
    showElement(panel);
}

function updatePenaltyPanel(snapshot) {
    const panel = document.getElementById('penalty-panel');
    const options = document.getElementById('penalty-options');
    const text = document.getElementById('penalty-text');
    const myState = snapshot.state[myPlayerId];

    options.innerHTML = '';

    if (
        snapshot.phase !== 'lose_influence'
        || !snapshot.pendingLoss
        || snapshot.pendingLoss.playerId !== myPlayerId
        || !myState
        || !Array.isArray(myState.cards)
    ) {
        hideElement(panel);
        return;
    }

    text.textContent = '请选择你要失去的身份牌：';

    myState.cards.forEach((role, index) => {
        const button = document.createElement('button');
        button.className = 'action-btn danger-action';
        button.textContent = `失去 ${ROLE_NAMES[role] || role}`;
        button.onclick = () => loseCard(index);
        options.appendChild(button);
    });

    showElement(panel);
}

function updateExchangePanel(snapshot) {
    const panel = document.getElementById('exchange-panel');
    const text = document.getElementById('exchange-text');
    const options = document.getElementById('exchange-options');
    const confirmButton = document.getElementById('exchange-confirm');
    const exchangeOptions = snapshot.privateState ? snapshot.privateState.exchangeOptions : null;

    options.innerHTML = '';

    if (
        snapshot.phase !== 'exchange_phase'
        || !snapshot.pendingAction
        || snapshot.pendingAction.actorId !== myPlayerId
        || !Array.isArray(exchangeOptions)
    ) {
        hideElement(panel);
        return;
    }

    const keepCount = snapshot.pendingAction.exchangeKeepCount;
    text.textContent = `请选择你要保留的 ${keepCount} 张身份牌：`;

    exchangeOptions.forEach((role, index) => {
        const button = document.createElement('button');
        button.className = 'exchange-card';
        button.textContent = ROLE_NAMES[role] || role;
        if (selectedExchangeIndices.has(index)) {
            button.classList.add('selected');
        }
        button.onclick = () => toggleExchangeCard(index);
        options.appendChild(button);
    });

    confirmButton.disabled = selectedExchangeIndices.size !== keepCount;
    showElement(panel);
}

function updateLogPanel(snapshot) {
    const logList = document.getElementById('game-log');
    const logs = Array.isArray(snapshot.logs) ? snapshot.logs : [];
    const latestLogId = logs.length > 0 ? logs[logs.length - 1].id : 0;
    const shouldScroll = latestLogId !== lastRenderedLogId;

    logList.innerHTML = '';

    if (logs.length === 0) {
        const entry = document.createElement('div');
        entry.className = 'log-entry system';
        entry.textContent = '日志会在玩家加入和行动结算后显示在这里。';
        logList.appendChild(entry);
        lastRenderedLogId = 0;
        return;
    }

    logs.forEach((item) => {
        const entry = document.createElement('div');
        entry.className = `log-entry ${normalizeLogType(item.type)}`;
        entry.textContent = item.text;
        logList.appendChild(entry);
    });

    if (shouldScroll) {
        logList.scrollTop = logList.scrollHeight;
    }

    lastRenderedLogId = latestLogId;
}

function updateQueuedPlayers(snapshot) {
    const queuedBox = document.getElementById('queued-players');
    const queuedPlayers = Array.isArray(snapshot.queuedPlayers) ? snapshot.queuedPlayers : [];

    if (queuedPlayers.length === 0) {
        hideElement(queuedBox);
        return;
    }

    const prefix = snapshot.viewerMode === 'spectator'
        ? '你正在旁观，下一局候场名单：'
        : '旁观席 / 下一局加入：';

    queuedBox.textContent = `${prefix}${queuedPlayers.join('、')}`;
    showElement(queuedBox);
}

function updatePlayers(snapshot) {
    const stateDiv = document.getElementById('game-state');
    const orderedPlayers = Object.keys(snapshot.state);
    const offlinePlayers = Array.isArray(snapshot.offlinePlayers) ? snapshot.offlinePlayers : [];
    const readyPlayers = Array.isArray(snapshot.readyPlayers) ? snapshot.readyPlayers : [];
    const isWaitingRoom = snapshot.phase === 'waiting_for_players';
    const canKickPlayers = canManageRoom(snapshot);

    stateDiv.innerHTML = '';

    if (orderedPlayers.length === 0) {
        const emptyBox = document.createElement('div');
        emptyBox.className = 'player-box';
        emptyBox.textContent = '当前没有活跃玩家，等待下一局开始。';
        stateDiv.appendChild(emptyBox);
        return;
    }

    orderedPlayers.forEach((playerId) => {
        const info = snapshot.state[playerId];
        const box = document.createElement('div');
        const tags = [];
        const canKickThisPlayer = isWaitingRoom && canKickPlayers && playerId !== myPlayerId;
        const isOffline = offlinePlayers.includes(playerId);

        box.className = 'player-box';

        if (playerId === myPlayerId) {
            box.classList.add('is-me');
            tags.push('<span class="tag me">你</span>');
        }

        if (snapshot.ownerId === playerId) {
            box.classList.add('is-host');
            tags.push('<span class="tag host">房主</span>');
        }

        if (isOffline) {
            tags.push('<span class="tag offline">掉线重连中</span>');
        }

        if (isWaitingRoom && readyPlayers.includes(playerId)) {
            tags.push('<span class="tag ready">已准备</span>');
        }

        if (snapshot.turn === playerId && snapshot.phase === 'turn') {
            box.classList.add('is-current');
            tags.push('<span class="tag current">当前回合</span>');
        }

        if (snapshot.phase === 'game_over' && snapshot.turn === playerId) {
            box.classList.add('is-winner');
            tags.push('<span class="tag winner">胜利者</span>');
        }

        if (snapshot.pendingAction && snapshot.pendingAction.actorId === playerId) {
            box.classList.add('is-actor');
            tags.push('<span class="tag actor">行动者</span>');
        }

        if (snapshot.pendingAction && snapshot.pendingAction.targetId === playerId) {
            box.classList.add('is-target');
            tags.push('<span class="tag target">目标</span>');
        }

        if (snapshot.pendingAction && snapshot.pendingAction.block && snapshot.pendingAction.block.blockerId === playerId) {
            box.classList.add('is-blocker');
            tags.push('<span class="tag blocker">阻止者</span>');
        }

        if (snapshot.pendingLoss && snapshot.pendingLoss.playerId === playerId) {
            box.classList.add('needs-loss');
            tags.push('<span class="tag loss">待掉牌</span>');
        }

        if (!info.alive) {
            box.classList.add('is-eliminated');
            tags.push('<span class="tag dead">已出局</span>');
        }

        const myCardsMarkup = Array.isArray(info.cards)
            ? info.cards.map((role) => `<span class="card-chip">${escapeHtml(ROLE_NAMES[role] || role)}</span>`).join('')
            : '';

        const revealedCardsText = info.revealedCards.length > 0
            ? info.revealedCards.map((role) => ROLE_NAMES[role] || role).join('、')
            : '无';

        const statusMarkup = isWaitingRoom
            ? `<div class="player-stat">状态: <strong>${isOffline ? '掉线中' : (readyPlayers.includes(playerId) ? '已准备' : '等待准备')}</strong></div>`
            : `<div class="player-stat">金币: <strong>${info.coins}</strong></div>
            ${playerId === myPlayerId
                ? `<div class="player-stat">你的手牌:</div><div class="card-row">${myCardsMarkup || '<span class="card-chip">无</span>'}</div>`
                : `<div class="player-stat">暗牌数量: <strong>${info.cardCount}</strong></div>`}
            <div class="player-stat">连接: <strong>${isOffline ? '掉线重连中' : '在线'}</strong></div>
            <div class="player-stat revealed-row">已翻开身份牌: ${escapeHtml(revealedCardsText)}</div>`;

        const kickMarkup = canKickThisPlayer
            ? `<div class="player-box-actions"><button class="action-btn subtle-action player-kick-btn" type="button">移出房间</button></div>`
            : '';

        box.innerHTML = `
            <div class="player-title">
                <span>${escapeHtml(playerId)}</span>
                <span class="player-tags">${tags.join(' ')}</span>
            </div>
            ${statusMarkup}
            ${kickMarkup}
        `;

        if (canKickThisPlayer) {
            const kickButton = box.querySelector('.player-kick-btn');
            if (kickButton) {
                kickButton.addEventListener('click', () => kickPlayer(playerId));
            }
        }

        stateDiv.appendChild(box);
    });
}

function canUseTurnActions(snapshot) {
    const myState = snapshot.state[myPlayerId];
    return snapshot.viewerMode === 'active'
        && Boolean(myState)
        && myState.alive
        && snapshot.phase === 'turn'
        && snapshot.turn === myPlayerId;
}

function canManageRoom(snapshot) {
    return snapshot.phase === 'waiting_for_players'
        && snapshot.viewerMode === 'active'
        && snapshot.ownerId === myPlayerId;
}

function canHostStart(snapshot) {
    const readyPlayers = Array.isArray(snapshot.readyPlayers) ? snapshot.readyPlayers : [];
    return canManageRoom(snapshot)
        && readyPlayers.length >= 2;
}

function canChallengeAction(snapshot) {
    const myState = snapshot.state[myPlayerId];
    return Boolean(myState)
        && myState.alive
        && snapshot.phase === 'challenge_phase'
        && snapshot.pendingAction
        && snapshot.pendingAction.challenge
        && snapshot.pendingAction.challenge.eligiblePlayers.includes(myPlayerId)
        && !snapshot.pendingAction.challenge.passedPlayers.includes(myPlayerId);
}

function hasPassedActionChallenge(snapshot) {
    return Boolean(snapshot.pendingAction)
        && Boolean(snapshot.pendingAction.challenge)
        && snapshot.pendingAction.challenge.passedPlayers.includes(myPlayerId);
}

function canBlockAction(snapshot) {
    const myState = snapshot.state[myPlayerId];
    return Boolean(myState)
        && myState.alive
        && snapshot.phase === 'block_phase'
        && snapshot.pendingAction
        && snapshot.pendingAction.block
        && snapshot.pendingAction.block.eligibleBlockers.includes(myPlayerId)
        && !snapshot.pendingAction.block.passedPlayers.includes(myPlayerId)
        && !snapshot.pendingAction.block.blockerId;
}

function hasPassedBlock(snapshot) {
    return Boolean(snapshot.pendingAction)
        && Boolean(snapshot.pendingAction.block)
        && snapshot.pendingAction.block.passedPlayers.includes(myPlayerId);
}

function canChallengeBlock(snapshot) {
    const myState = snapshot.state[myPlayerId];
    return Boolean(myState)
        && myState.alive
        && snapshot.phase === 'block_challenge_phase'
        && snapshot.pendingAction
        && snapshot.pendingAction.block
        && snapshot.pendingAction.block.eligibleChallengers.includes(myPlayerId)
        && !snapshot.pendingAction.block.passedChallengers.includes(myPlayerId);
}

function hasPassedBlockChallenge(snapshot) {
    return Boolean(snapshot.pendingAction)
        && Boolean(snapshot.pendingAction.block)
        && snapshot.pendingAction.block.passedChallengers.includes(myPlayerId);
}

function getAliveOpponents(snapshot) {
    return Object.entries(snapshot.state)
        .filter(([playerId, info]) => playerId !== myPlayerId && info.alive)
        .map(([playerId]) => playerId);
}

function disableActionButtons() {
    document.querySelectorAll('.action-btn, .exchange-card').forEach((button) => {
        button.disabled = true;
    });
}

function showElement(elementOrId) {
    const element = typeof elementOrId === 'string' ? document.getElementById(elementOrId) : elementOrId;
    element.classList.remove('hidden');
}

function hideElement(elementOrId) {
    const element = typeof elementOrId === 'string' ? document.getElementById(elementOrId) : elementOrId;
    element.classList.add('hidden');
}

function escapeHtml(text) {
    return String(text)
        .replaceAll('&', '&amp;')
        .replaceAll('<', '&lt;')
        .replaceAll('>', '&gt;')
        .replaceAll('"', '&quot;')
        .replaceAll("'", '&#39;');
}

function normalizeLogType(logType) {
    const allowedTypes = new Set(['system', 'action', 'challenge', 'block', 'loss', 'victory']);
    return allowedTypes.has(logType) ? logType : 'system';
}

function toggleReadyState() {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN || latestSnapshot.phase !== 'waiting_for_players') {
        return;
    }

    const readyPlayers = Array.isArray(latestSnapshot.readyPlayers) ? latestSnapshot.readyPlayers : [];
    ws.send(JSON.stringify({
        type: 'lobby_ready',
        ready: !readyPlayers.includes(myPlayerId)
    }));
}

function sendStartGame() {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN || !canHostStart(latestSnapshot)) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'start_game'
    }));
}

function toggleRoomLock() {
    if (!latestSnapshot) {
        return;
    }

    sendRoomSettingsUpdate({
        isLocked: !Boolean(latestSnapshot.isLocked)
    });
}

function updateRoomCapacity() {
    if (!latestSnapshot) {
        return;
    }

    const capacitySelect = document.getElementById('room-capacity-select');
    const nextCapacity = Number(capacitySelect.value);
    if (!Number.isInteger(nextCapacity) || nextCapacity === Number(latestSnapshot.maxPlayers)) {
        return;
    }

    sendRoomSettingsUpdate({
        maxPlayers: nextCapacity
    });
}

function sendRoomSettingsUpdate(payload) {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN || !canManageRoom(latestSnapshot)) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'room_settings',
        ...payload
    }));
}

function kickPlayer(targetId) {
    if (!targetId || targetId === myPlayerId) {
        return;
    }

    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN || !canManageRoom(latestSnapshot)) {
        return;
    }

    if (!window.confirm(`确定要将 ${targetId} 移出房间吗？`)) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'kick_player',
        targetId
    }));
}

function requestAction(actionName) {
    if (!latestSnapshot || !canUseTurnActions(latestSnapshot) || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
    }

    const actionMeta = ACTION_META[actionName];
    if (!actionMeta) {
        return;
    }

    const myState = latestSnapshot.state[myPlayerId];
    if (myState && myState.coins >= 10 && actionName !== 'coup') {
        return;
    }

    if (actionMeta.needsTarget) {
        const targets = getAliveOpponents(latestSnapshot);
        if (targets.length === 0) {
            return;
        }

        if (actionMeta.minCoins) {
            if (!myState || myState.coins < actionMeta.minCoins) {
                return;
            }
        }

        pendingTargetAction = actionName;

        if (targets.length === 1) {
            confirmTargetSelection(targets[0]);
            return;
        }

        renderSnapshot(latestSnapshot);
        return;
    }

    pendingTargetAction = null;
    sendAction(actionName);
}

function confirmTargetSelection(targetId) {
    if (!pendingTargetAction) {
        return;
    }

    const actionName = pendingTargetAction;
    pendingTargetAction = null;
    sendAction(actionName, targetId);
}

function cancelTargetSelection() {
    pendingTargetAction = null;
    if (latestSnapshot) {
        renderSnapshot(latestSnapshot);
    }
}

function toggleExchangeCard(index) {
    if (!latestSnapshot || latestSnapshot.phase !== 'exchange_phase') {
        return;
    }

    const keepCount = latestSnapshot.pendingAction.exchangeKeepCount;
    if (selectedExchangeIndices.has(index)) {
        selectedExchangeIndices.delete(index);
    } else if (selectedExchangeIndices.size < keepCount) {
        selectedExchangeIndices.add(index);
    }

    renderSnapshot(latestSnapshot);
}

function confirmExchangeChoice() {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN || latestSnapshot.phase !== 'exchange_phase') {
        return;
    }

    const keepCount = latestSnapshot.pendingAction.exchangeKeepCount;
    if (selectedExchangeIndices.size !== keepCount) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'exchange_choice',
        selectedIndices: Array.from(selectedExchangeIndices).sort((left, right) => left - right)
    }));
}

function sendAction(actionType, targetId) {
    if (!myPlayerId || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'action',
        action: actionType,
        target: targetId || null
    }));
}

function sendChallengeResponse(response) {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'challenge_response',
        response
    }));
}

function sendBlockResponse(response, role) {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'block_response',
        response,
        role: role || null
    }));
}

function sendBlockChallengeResponse(response) {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'block_challenge_response',
        response
    }));
}

function loseCard(cardIndex) {
    if (!latestSnapshot || !ws || ws.readyState !== WebSocket.OPEN) {
        return;
    }

    ws.send(JSON.stringify({
        type: 'lose_card',
        cardIndex
    }));
}



