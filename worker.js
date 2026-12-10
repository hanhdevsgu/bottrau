const mineflayer = require('mineflayer');
const Vec3 = require('vec3').Vec3;
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');

const EMERGENCY_STOP_EXIT_CODE = 42;

// Danh sách thịt hợp lệ trong Minecraft 1.12.2 (ưu tiên thịt chín trước, thịt sống sau; loại trừ pufferfish)
const MEAT_ITEM_PRIORITY = Object.freeze({
    cooked_beef: 100,
    cooked_porkchop: 99,
    cooked_mutton: 95,
    cooked_chicken: 90,
    cooked_fish: 88,
    cooked_rabbit: 85,
    rabbit_stew: 80,
    beef: 50,
    porkchop: 49,
    mutton: 45,
    rabbit: 44,
    fish: 40,
    chicken: 30,
});

function getMeatPriority(item) {
    if (!item || typeof item !== 'object') return 0;
    const name = String(item.name || '').toLowerCase().replace(/^minecraft:/, '');
    const prio = MEAT_ITEM_PRIORITY[name] || 0;
    if (!prio) return 0;
    // Minecraft 1.12.2: item "fish" metadata 3 là Pufferfish (gây độc/đói) -> tuyệt đối không ăn
    if (name === 'fish' && Number(item.metadata) === 3) return 0;
    return prio;
}

function isMeatItem(item) {
    return getMeatPriority(item) > 0;
}

// Quét đủ 36 ô inventory người chơi: Hotbar (36..44) + Balo (9..35)
function scanInventoryForMeat(slots) {
    const result = {
        hotbarSlot: -1,
        hotbarItem: null,
        backpackSlot: -1,
        backpackItem: null,
        totalMeatCount: 0,
        totalMeatSlots: 0,
    };
    if (!Array.isArray(slots)) return result;

    let bestHotbarPrio = 0;
    let bestHotbarCount = -1;
    for (let i = 36; i <= 44; i++) {
        const it = slots[i];
        const prio = getMeatPriority(it);
        if (prio <= 0) continue;
        const cnt = Number(it.count) || 1;
        result.totalMeatCount += cnt;
        result.totalMeatSlots++;
        if (prio > bestHotbarPrio || (prio === bestHotbarPrio && cnt > bestHotbarCount)) {
            bestHotbarPrio = prio;
            bestHotbarCount = cnt;
            result.hotbarSlot = i;
            result.hotbarItem = it;
        }
    }

    let bestBagPrio = 0;
    let bestBagCount = -1;
    for (let i = 9; i <= 35; i++) {
        const it = slots[i];
        const prio = getMeatPriority(it);
        if (prio <= 0) continue;
        const cnt = Number(it.count) || 1;
        result.totalMeatCount += cnt;
        result.totalMeatSlots++;
        if (prio > bestBagPrio || (prio === bestBagPrio && cnt > bestBagCount)) {
            bestBagPrio = prio;
            bestBagCount = cnt;
            result.backpackSlot = i;
            result.backpackItem = it;
        }
    }

    return result;
}

function isProtectedHotbarItem(item) {
    if (!item) return false;
    const nm = String(item.name || '').toLowerCase();
    const disp = String(item.displayName || '').toLowerCase();
    return /(?:compass|sword|axe|pickaxe|shovel|spade|hoe|bow|fishing_rod|shield|totem)/.test(nm)
        || disp.includes('compass')
        || disp.includes('la bàn');
}

function pickHotbarDestSlotForMeat(slots, currentQuickBarSlot = 0) {
    if (Array.isArray(slots)) {
        for (let i = 36; i <= 44; i++) {
            if (!slots[i]) return i;
        }
        for (let i = 44; i >= 36; i--) {
            if (!isProtectedHotbarItem(slots[i])) return i;
        }
    }
    if (typeof currentQuickBarSlot === 'number' && currentQuickBarSlot >= 0 && currentQuickBarSlot <= 8) {
        const curSlot = 36 + currentQuickBarSlot;
        if (!Array.isArray(slots) || !isProtectedHotbarItem(slots[curSlot])) return curSlot;
    }
    return 44;
}

// Parse cú pháp lệnh Auto Command:
// "/home 10" -> đợi 10s rồi gửi "/home"
// "/home 1 10" -> đợi 10s rồi gửi "/home 1"
// "/home 10s" | "/home 5000ms" | "/home delay 8000" | "/home"
function parseAutoCommands(rawText) {
    const raw = String(rawText || '').trim();
    if (!raw) return [];

    const chunks = raw
        .split(/[\r\n,]+/)
        .map((s) => s.trim())
        .filter(Boolean);

    const steps = [];
    for (const chunk of chunks) {
        let cmd = chunk;
        let delayMs = 0;

        // 1) Dạng "<cmd> delay <num>[ms|s]"
        const delayMatch = chunk.match(/^(.+?)\s+delay\s+(\d+(?:\.\d+)?)\s*(ms|s)?$/i);
        if (delayMatch) {
            cmd = delayMatch[1].trim();
            const val = parseFloat(delayMatch[2]);
            const unit = (delayMatch[3] || '').toLowerCase();
            if (Number.isFinite(val) && val >= 0) {
                if (unit === 'ms') delayMs = val;
                else if (unit === 's') delayMs = val * 1000;
                else delayMs = val >= 100 ? val : val * 1000;
            }
        } else {
            // 2) Dạng "<cmd> <num>ms" hoặc "<cmd> <num>s" hoặc "<cmd> <num>" (mặc định giây)
            const tailMatch = chunk.match(/^(.+?)\s+(\d+(?:\.\d+)?)\s*(ms|s)?$/i);
            if (tailMatch && tailMatch[1].trim().length > 0) {
                cmd = tailMatch[1].trim();
                const val = parseFloat(tailMatch[2]);
                const unit = (tailMatch[3] || 's').toLowerCase();
                if (Number.isFinite(val) && val >= 0) {
                    delayMs = unit === 'ms' ? val : val * 1000;
                }
            }
        }

        if (!cmd) continue;
        delayMs = Math.max(0, Math.min(3600000, Math.round(delayMs)));
        steps.push({ cmd, delayMs });
    }
    return steps;
}

function shouldTriggerLowHpEmergency({
    running,
    emergencyStopping,
    joinedServer,
    lowHpStopEnabled,
    lowHpThreshold,
    inLobby,
    health,
    hadPositiveHealthInServer,
}) {
    if (!running || emergencyStopping || !joinedServer || !lowHpStopEnabled || inLobby) return false;
    if (typeof health !== 'number' || !Number.isFinite(health)) return false;
    if (typeof lowHpThreshold !== 'number' || !Number.isFinite(lowHpThreshold) || lowHpThreshold <= 0) return false;

    if (health > 0 && health <= lowHpThreshold) return true;
    if (health <= 0 && hadPositiveHealthInServer) return true;
    return false;
}

// Hệ toạ độ góc nhìn Mineflayer 1.12.2: Y-up, yaw & pitch tính bằng radian, pitch trong [-PI/2, PI/2]
function normalizeAngleRad(angle) {
    if (!Number.isFinite(angle)) return 0;
    let a = angle;
    while (a <= -Math.PI) a += 2 * Math.PI;
    while (a > Math.PI) a -= 2 * Math.PI;
    return a;
}

function shortestAngleDeltaRad(fromRad, toRad) {
    return normalizeAngleRad(toRad - fromRad);
}

function clampPitchRad(pitchRad) {
    if (!Number.isFinite(pitchRad)) return 0;
    const lim = Math.PI / 2 - 0.001;
    return Math.max(-lim, Math.min(lim, pitchRad));
}

function computeSmoothLookSteps(fromYaw, fromPitch, toYaw, toPitch, maxStepRad = 0.16) {
    const startYaw = Number.isFinite(fromYaw) ? fromYaw : 0;
    const startPitch = clampPitchRad(fromPitch);
    const targetPitch = clampPitchRad(toPitch);
    const dyaw = shortestAngleDeltaRad(startYaw, Number.isFinite(toYaw) ? toYaw : 0);
    const dpitch = targetPitch - startPitch;
    const totalAngle = Math.hypot(dyaw, dpitch);

    if (totalAngle < 0.015) return [];

    const stepLimit = (Number.isFinite(maxStepRad) && maxStepRad > 0.01) ? maxStepRad : 0.16;
    const numSteps = Math.max(2, Math.min(14, Math.ceil(totalAngle / stepLimit)));
    const out = [];
    for (let i = 1; i <= numSteps; i++) {
        const t = i / numSteps;
        // Smoothstep ease-in-out giúp chuyển động xoay chuột mượt tự nhiên như người chơi
        const ease = t * t * (3 - 2 * t);
        out.push({
            yaw: normalizeAngleRad(startYaw + dyaw * ease),
            pitch: clampPitchRad(startPitch + dpitch * ease),
        });
    }
    return out;
}

function faceVectorToDirection(v) {
    if (!v) return 1;
    if (v.y < 0) return 0;
    if (v.y > 0) return 1;
    if (v.z < 0) return 2;
    if (v.z > 0) return 3;
    if (v.x < 0) return 4;
    if (v.x > 0) return 5;
    return 1;
}

const CARDINAL_DIRS = Object.freeze([
    { name: 'North(-Z)', dx: 0, dz: -1, yawRad: 0 },
    { name: 'South(+Z)', dx: 0, dz: 1, yawRad: Math.PI },
    { name: 'West(-X)', dx: -1, dz: 0, yawRad: Math.PI / 2 },
    { name: 'East(+X)', dx: 1, dz: 0, yawRad: -Math.PI / 2 },
]);

const HAZARD_BLOCK_NAMES = new Set([
    'lava', 'flowing_lava', 'fire', 'cactus', 'magma', 'water', 'flowing_water', 'web'
]);

function isSafePassableBlock(block) {
    if (!block) return false;
    const nm = String(block.name || '').toLowerCase();
    if (HAZARD_BLOCK_NAMES.has(nm)) return false;
    return block.boundingBox === 'empty';
}

function isSafeFloorBlock(block) {
    if (!block) return false;
    const nm = String(block.name || '').toLowerCase();
    if (HAZARD_BLOCK_NAMES.has(nm)) return false;
    return block.boundingBox === 'block';
}

// Quét 4 hướng chính từ vị trí hiện tại để tìm hành lang trống thoáng dài nhất (vd: hành lang rương)
function findBestOpenCorridorDirection(blockAtFn, baseX, baseY, baseZ, currentYawRad = 0, preferredDir = null, maxScanDist = 24) {
    if (typeof blockAtFn !== 'function') return null;

    const measureDir = (dir) => {
        let open = 0;
        for (let d = 1; d <= maxScanDist; d++) {
            const x = baseX + dir.dx * d;
            const z = baseZ + dir.dz * d;
            const floor = blockAtFn(x, baseY - 1, z);
            const feet = blockAtFn(x, baseY, z);
            const head = blockAtFn(x, baseY + 1, z);
            if (!isSafeFloorBlock(floor) || !isSafePassableBlock(feet) || !isSafePassableBlock(head)) {
                break;
            }
            open = d;
        }
        return open;
    };

    // Nếu đang đi sẵn theo 1 hướng mà phía trước vẫn còn thoáng (>= 2 ô) -> giữ nguyên hướng đó, không lắc đầu đổi hướng
    if (preferredDir) {
        const prefOpen = measureDir(preferredDir);
        if (prefOpen >= 2) {
            return { ...preferredDir, openDist: prefOpen };
        }
    }

    let best = null;
    let bestOpen = 0;
    let bestAngleDiff = Infinity;

    for (const dir of CARDINAL_DIRS) {
        const open = measureDir(dir);
        if (open <= 0) continue;
        const angleDiff = Math.abs(shortestAngleDeltaRad(currentYawRad, dir.yawRad));
        if (open > bestOpen || (open === bestOpen && angleDiff < bestAngleDiff)) {
            best = dir;
            bestOpen = open;
            bestAngleDiff = angleDiff;
        }
    }

    if (!best) return null;
    return { ...best, openDist: bestOpen };
}

let botInstance = null;

process.on('unhandledRejection', (reason) => {
    process.stdout.write(JSON.stringify({ type: 'log', msg: `⚠️ Lỗi: ${reason}`, color: '#ff4d6d' }) + '\n');

    try {
        if (botInstance && botInstance.running) {
            botInstance.reconnect();
        }
    } catch (e) {}
});

process.on('uncaughtException', (error) => {
    process.stdout.write(JSON.stringify({ type: 'log', msg: `⚠️ Lỗi: ${error.message}`, color: '#ff4d6d' }) + '\n');

    try {
        if (botInstance && botInstance.running) {
            botInstance.reconnect();
        }
    } catch (e) {}
});

class BotInstance {
    constructor(username, password, session, host, port, settings = {}) {
        this.username = username;
        this.password = password;
        this.host = host;
        this.port = port;
        this.bot = null;
        this.running = false;
        this.gui_opened = false;
        this.clicked_axe = false;
        this._inventory_listener_attached = false;
        this.joined_server = false;
        this._spawn_logged = false;
        this._verify_join_running = false;
        this._dn_sent = false;

        this._compass_opened = false;
        this.reconnect_count = 0;
        this.is_connecting = false;
        this.current_ip = "Chưa kết nối";

        this.proxy = settings.proxy || null;

        this.only_pickup_target = settings.only_pickup_target !== undefined ? settings.only_pickup_target : false;
        this.target_item_id = settings.target_item_id !== undefined ? settings.target_item_id : '';

        this.lock_pitch_yaw = settings.lock_pitch_yaw !== undefined ? settings.lock_pitch_yaw : false;
        this.lock_pitch = settings.lock_pitch !== undefined ? settings.lock_pitch : -10;
        this.lock_yaw = settings.lock_yaw !== undefined ? settings.lock_yaw : 0;

        this._pitch_yaw_lock_timer = null;
        this._smooth_looking = false;
        this._look_token = 0;

        this._goto_in_progress = false;
        this._goto_ideal_pos = null;

        this.move_delta_x = settings.move_delta_x !== undefined ? settings.move_delta_x : 0;
        this.move_delta_y = settings.move_delta_y !== undefined ? settings.move_delta_y : 0;
        this.move_delta_z = settings.move_delta_z !== undefined ? settings.move_delta_z : -1;

        this.auto_cmd_enabled = Boolean(settings.auto_cmd_enabled);
        this.auto_cmd_text = settings.auto_cmd_text !== undefined ? String(settings.auto_cmd_text) : '';
        this._auto_cmd_token = 0;
        this._auto_cmd_timer = null;
        this._auto_cmd_cancel_resolve = null;

        this.low_hp_stop_enabled = Boolean(settings.low_hp_stop_enabled);
        const initThr = Number(settings.low_hp_threshold);
        this.low_hp_threshold = (Number.isFinite(initThr) && initThr > 0) ? initThr : 6;
        this._emergency_stopping = false;
        this._had_positive_health_in_server = false;

        this.auto_eat_meat = settings.auto_eat_meat !== undefined ? Boolean(settings.auto_eat_meat) : true;
        this._auto_eat_timer = null;
        this._eating_in_progress = false;
        this._eat_retry_after = 0;
        this._no_meat_logged_at = 0;

        this.auto_walk_enabled = Boolean(settings.auto_walk_enabled);
        this._auto_walk_active = false;
        this._auto_walk_token = 0;
        this._auto_walk_dir = null;
        this._auto_walk_corridor_anchor = null;
        this._auto_walk_reorient_after = 0;
        this._auto_walk_timer = null;

        this.is_dead = false;
        this._allow_manual_respawn = false;
        this._last_vitals_key = '';

        this._pickup_filter_timer = null;
        this._toss_non_target_in_progress = false;
        this._toss_non_target_rerun = false;
        this._toss_defer_retry_timer = null;
        this._toss_watchdog_last = 0;

        this.session = session;
        this.connect_started_at = null;
        this.login_reached = false;

        this.alreadyPlayingKickCount = 0;

        this.lastActivityAt = Date.now();
        this.watchdogTimer = null;

        this._conn_epoch = 0;

        // Reconnect ngay khi mất kết nối (không đợi 120s)
        this._reconnectBaseDelay = settings.reconnect_base_delay !== undefined ? settings.reconnect_base_delay : 1000;
        this._reconnectMaxDelay = settings.reconnect_max_delay !== undefined ? settings.reconnect_max_delay : 10000;
        this._reconnectBackoffFactor = settings.reconnect_backoff_factor !== undefined ? settings.reconnect_backoff_factor : 1.5;
        this._hardResetAfterAttempts = settings.hard_reset_after_attempts !== undefined ? settings.hard_reset_after_attempts : 6;
        this._hardResetCooldownMs = settings.hard_reset_cooldown_ms !== undefined ? settings.hard_reset_cooldown_ms : 3000;

        this.RECONNECT_DELAY_MS = settings.reconnect_delay_ms !== undefined ? settings.reconnect_delay_ms : 0;

        // Giám sát hotbar liên tục: thấy compass => gửi /dn + mở GUI + click axe tới khi vào được server
        this.hotbarTimer = null;
        this.HOTBAR_CHECK_MS = 1000;
        // Các ô hotbar (36-44). Nếu server có compass hợp lệ ở ô khác khi đang chơi, thu hẹp lại (vd [40])
        this.COMPASS_SLOTS = [36, 37, 38, 39, 40, 41, 42, 43, 44];
        this._last_dn_at = 0;
        this._spawn_at = 0;

        this.COMPASS_OPEN_DELAY_MS = settings.compass_open_delay_ms !== undefined ? settings.compass_open_delay_ms : 1000;
        this.AXE_RETRY_MS = settings.axe_retry_ms !== undefined ? settings.axe_retry_ms : 5000;
        this.SERVER_FULL_RETRY_MS = settings.server_full_retry_ms !== undefined ? settings.server_full_retry_ms : 1000;
        this._verify_token = 0;
        // Lần bấm Start đầu tiên: vào liền (không đợi COMPASS_OPEN_DELAY_MS). Các lần sau
        // (reconnect, bị đưa về lobby...) mới đợi (đã giảm còn 1 phút, xem COMPASS_OPEN_DELAY_MS).
        this._initial_join_pending = false;

        // ⭐ KILL-NẾU-KẸT: nếu session mất kết nối HOẶC quá 1 phút vẫn chưa vào được
        // server (kể cả lúc mới Start, lúc đang reconnect, hay lúc bị đưa về lobby cần
        // đăng nhập lại) thì tự kill hẳn tiến trình node.exe của session này (thay vì
        // ngồi chờ backoff dài rồi tự login lại) để bên ngoài (server.js) khởi động lại
        // 1 session hoàn toàn mới, sạch sẽ. _joinDeadlineStartedAt = mốc thời gian bắt
        // đầu tính "phải vào được server trong X ms nữa", null = không tính (đã vào rồi).
        this._joinDeadlineStartedAt = null;
        this.KILL_IF_NOT_JOINED_MS = settings.kill_if_not_joined_ms !== undefined
            ? settings.kill_if_not_joined_ms : 60 * 1000;
        this._killWatchdogTimer = null;

        this._server_full_waiting = false;
        this._server_full_mode = false;
        this._compass_attempted = false;
        this._compass_attempted_at = 0;
        this._no_compass_ticks = 0;
        this._verify_loop_timer = null;
        this._verify_click_timer = null;
        this._server_full_close_timer = null;
    }

    _clearJoinRetryTimers() {
        if (this._verify_loop_timer) {
            clearTimeout(this._verify_loop_timer);
            this._verify_loop_timer = null;
        }
        if (this._verify_click_timer) {
            clearTimeout(this._verify_click_timer);
            this._verify_click_timer = null;
        }
        if (this._server_full_close_timer) {
            clearTimeout(this._server_full_close_timer);
            this._server_full_close_timer = null;
        }
        this.clearGuiOpenTimeout();
    }

    _isHealthyLobbyRetryState() {
        if (!this.bot || this.is_connecting || !this.login_reached || !this._spawn_logged) return false;
        if (this._server_full_waiting || this._server_full_mode) return true;
        if (this.gui_opened) return true;
        if (this._verify_join_running && !this._compass_attempted) return true;
        return false;
    }

    // ===== Kill watchdog: mất kết nối / kẹt trước khi mở được GUI =====
    startKillWatchdog() {
        if (this._killWatchdogTimer) return;
        this._killWatchdogTimer = setInterval(() => {
            if (!this.running || this._emergency_stopping || this.is_dead) return;
            if (this.joined_server) return;
            if (this._isHealthyLobbyRetryState()) {
                this._joinDeadlineStartedAt = null;
                return;
            }
            if (!this._joinDeadlineStartedAt) return;

            const elapsed = Date.now() - this._joinDeadlineStartedAt;
            if (elapsed > this.KILL_IF_NOT_JOINED_MS) {
                this.log(`💀 Quá ${Math.round(this.KILL_IF_NOT_JOINED_MS / 1000)}s mất kết nối / chưa vào được server - tự kill node.exe của session này để khởi động lại phiên mới...`, '#ff4d6d');
                this.stopKillWatchdog();
                try {
                    if (this.bot) {
                        try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
                        try { this.bot.quit(); } catch (e) {}
                    }
                } catch (e) {}
                this.running = false;
                setTimeout(() => process.exit(1), 150);
            }
        }, 3000);
    }

    stopKillWatchdog() {
        if (this._killWatchdogTimer) {
            clearInterval(this._killWatchdogTimer);
            this._killWatchdogTimer = null;
        }
    }

    showManualRestartHint(reason) {
        if (!this.running || this.joined_server) return;
        this.log(`⚠️ ${reason} Kẹt tiến trình/compass → Kill node.exe để khởi động lại sạch sẽ...`, "#ff4d6d");
        this.stopKillWatchdog();
        try {
            if (this.bot) {
                try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
                try { this.bot.quit(); } catch (e) {}
            }
        } catch (e) {}
        this.running = false;
        setTimeout(() => process.exit(1), 150);
    }

    armGuiOpenTimeout(ms = 8000) {
        this.clearGuiOpenTimeout();
        this._gui_open_timer = setTimeout(() => {
            this._gui_open_timer = null;
            if (!this.running || this.joined_server) return;
            if ((this._compass_open_attempts || 0) < 2) {
                this.log(`⚠️ Bấm compass nhưng ${Math.round(ms / 1000)}s chưa thấy GUI, thử bấm lại (lần ${(this._compass_open_attempts || 0) + 1}/2)...`, "#f5c842");
                this._compass_opened = false;
                this.waitForCompassAndOpen();
                return;
            }
            this.showManualRestartHint("Đã bấm compass 2 lần nhưng GUI không mở.");
        }, ms);
    }

    clearGuiOpenTimeout() {
        if (this._gui_open_timer) {
            clearTimeout(this._gui_open_timer);
            this._gui_open_timer = null;
        }
    }

    log(msg, color = '#8b949e') {
        process.stdout.write(JSON.stringify({ type: 'log', msg, color }) + '\n');
    }

    _getLatencySec() {
        try {
            const ping = this.bot && this.bot.player && typeof this.bot.player.ping === 'number'
                ? this.bot.player.ping
                : 0;
            return Math.min(Math.max(ping, 0), 1000) / 1000;
        } catch (e) {
            return 0;
        }
    }

    static chatJsonToPlainText(json) {
        const colorMap = {
            'black': '§0', 'dark_blue': '§1', 'dark_green': '§2',
            'dark_aqua': '§3', 'dark_red': '§4', 'dark_purple': '§5',
            'gold': '§6', 'gray': '§7', 'dark_gray': '§8',
            'blue': '§9', 'green': '§a', 'aqua': '§b',
            'red': '§c', 'light_purple': '§d', 'yellow': '§e',
            'white': '§f'
        };
        const getColor = (colorName) => colorMap[colorName] || '';

        const walk = (node) => {
            if (!node || typeof node !== 'object') return '';
            let out = '';
            if (typeof node.text === 'string') {
                out += getColor(node.color) + node.text;
            }
            if (Array.isArray(node.extra)) {
                for (const part of node.extra) {
                    out += walk(part);
                }
            }
            if (Array.isArray(node)) {
                for (const part of node) {
                    out += walk(part);
                }
            }
            return out;
        };

        try {
            if (Array.isArray(json)) {
                return json.map(walk).join('');
            }
            return walk(json);
        } catch (e) {
            return '';
        }
    }

    touchActivity() {
        this.lastActivityAt = Date.now();
    }

    startWatchdog() {
        if (this.watchdogTimer) return;
        this.touchActivity();
        this.watchdogTimer = setInterval(() => {
            if (!this.running || !this.bot || this._emergency_stopping) return;
            if (this.is_dead) {
                // Đang chờ người dùng bấm Respawn bằng tay -> không tự ép reconnect
                this.touchActivity();
                return;
            }
            const idleMs = Date.now() - this.lastActivityAt;

            if (idleMs > 90000) {
                this.log(`⚠️ Không phát hiện hoạt động trong ${Math.round(idleMs / 1000)}s, ép reconnect...`, '#f5c842');
                this.reconnect();
            }
        }, 10000);
    }

    stopWatchdog() {
        if (this.watchdogTimer) {
            clearInterval(this.watchdogTimer);
            this.watchdogTimer = null;
        }
    }

    stopPitchYawLockLoop() {
        this._look_token++;
        this._smooth_looking = false;
        if (this._pitch_yaw_lock_timer) {
            clearInterval(this._pitch_yaw_lock_timer);
            this._pitch_yaw_lock_timer = null;
        }
    }

    // ===== Hotbar monitor / auto vào server =====
    findCompassSlot() {
        try {
            if (!this.bot || !this.bot.inventory) return -1;
            for (const idx of this.COMPASS_SLOTS) {
                const it = this.bot.inventory.slots[idx];
                if (!it) continue;
                const name = (it.name || '').toLowerCase();
                const display = (it.displayName || '').toLowerCase();
                if (name.includes('compass') || display.includes('compass') || display.includes('la bàn')) {
                    return idx;
                }
            }
        } catch (e) {}
        return -1;
    }

    sendDn(reason = '', minGapMs = 5000) {
        if (!this.bot || !this.running) return false;
        const now = Date.now();
        if (now - this._last_dn_at < minGapMs) return false;
        this._last_dn_at = now;
        try {
            this.bot.chat(`/dn ${this.password}`);
            this._dn_sent = true;
            this.log(`🔑 Đã gửi /dn${reason ? ' (' + reason + ')' : ''}`, '#f5c842');
            return true;
        } catch (e) {
            this.log(`❌ Lỗi gửi /dn: ${e}`, '#ff4d6d');
            return false;
        }
    }

    openCompass() {
        if (!this.bot || !this.running) return false;
        const slot = this.findCompassSlot();
        if (slot === -1) return false;
        const myEpoch = this._conn_epoch;
        try {
            this._compass_opened = true;
            this.bot.setQuickBarSlot(slot - 36);
            setTimeout(() => {
                try {
                    if (this._conn_epoch !== myEpoch) return;
                    if (this.bot && this.running && !this.bot.currentWindow) {
                        this.bot.activateItem();
                    }
                } catch (e) {
                    this.log(`❌ Lỗi mở compass: ${e}`, '#ff4d6d');
                }
            }, 300);
            return true;
        } catch (e) {
            this.log(`❌ Lỗi mở compass: ${e}`, '#ff4d6d');
            return false;
        }
    }

    startHotbarMonitor() {
        this.stopHotbarMonitor();
        const myEpoch = this._conn_epoch;
        this.hotbarTimer = setInterval(() => {
            if (this._conn_epoch !== myEpoch) {
                this.stopHotbarMonitor();
                return;
            }
            this.hotbarTick('định kỳ');
        }, this.HOTBAR_CHECK_MS);
    }

    stopHotbarMonitor() {
        if (this.hotbarTimer) {
            clearInterval(this.hotbarTimer);
            this.hotbarTimer = null;
        }
    }

    hotbarTick(reason = 'hotbar') {
        if (!this.running || !this.bot || !this.bot.inventory || !this._spawn_logged || this.is_dead || this._emergency_stopping) return;
        if (this.findCompassSlot() === -1) {
            if (!this.joined_server && this.clicked_axe && !this._server_full_waiting) {
                this._no_compass_ticks = (this._no_compass_ticks || 0) + 1;
                if (this._no_compass_ticks >= 2 && this.isJoinedServer()) {
                    this.log("🎉 THÀNH CÔNG! Đã vào server! (phát hiện qua hotbar)", '#2ecc71');
                    this.sendJoined();
                    this.markJoinedServer();
                }
            } else {
                this._no_compass_ticks = 0;
            }
            return;
        }
        this._no_compass_ticks = 0;

        if (this.joined_server) {
            // Đang ở trong server mà hotbar lại có compass => bị đưa về lobby / chưa đăng nhập
            this.log(`⚠️ Hotbar có compass (${reason}) - có vẻ đã về lobby, chạy lại quy trình vào server...`, '#f5c842');
            this._clearJoinRetryTimers();
            this._cancelAutoCommand();
            this._stopAutoEatLoop();
            this.stopAutoWalkLoop();
            this._had_positive_health_in_server = false;
            this._joinDeadlineStartedAt = null;
            this.joined_server = false;
            this.gui_opened = false;
            this.clicked_axe = false;
            this._compass_opened = false;
            this._verify_join_running = false;
            this._server_full_waiting = false;
            this._server_full_mode = false;
            this._compass_attempted = false;
            this._compass_attempted_at = 0;
            this._no_compass_ticks = 0;
            this.stopPitchYawLockLoop();
            this.recoverJoin(reason);
            return;
        }

        if (this._verify_join_running) return;

        // Luồng login lần đầu đang tự chạy (waitForCompassAndOpen) -> chờ, tránh chạy chồng
        if (!this._compass_opened && Date.now() - this._spawn_at < 20000) return;

        this.recoverJoin(reason);
    }

    recoverJoin(reason = '') {
        if (!this.bot || !this.running || this._verify_join_running) return;
        // ⭐ /dn vẫn gửi NGAY khi phát hiện cần đăng nhập lại (login event, tin nhắn nhắc
        // /dn, hoặc về lobby...) - sendDn() tự có minGap chống spam nên gọi thoải mái,
        // không cần né bằng cách trì hoãn. Chỉ riêng việc MỞ GUI compass / click axe mới
        // đợi 60s (COMPASS_OPEN_DELAY_MS, xem verifyJoinViaAxe) để tránh mở/click lặp lại
        // liên tục khi chưa chắc đã đăng nhập xong.
        this.sendDn(reason);
        this.verifyJoinViaAxe();
    }

    _onDisconnectedCleanup() {
        this.stopHotbarMonitor();
        this.stopPitchYawLockLoop();
        this._clearJoinRetryTimers();
        this._cancelAutoCommand();
        this._stopAutoEatLoop();
        this.stopAutoWalkLoop();
        this._server_full_waiting = false;
        this._server_full_mode = false;
        this._compass_attempted = false;
        this._compass_attempted_at = 0;
        this._no_compass_ticks = 0;
        this._verify_join_running = false;
        this.gui_opened = false;
        this.clicked_axe = false;
        this._compass_opened = false;
        this.is_dead = false;
        this._had_positive_health_in_server = false;
        this._eating_in_progress = false;
        this._last_vitals_key = '';
        // ⭐ Tính mốc mất kết nối để kill watchdog đếm 1 phút từ ĐÂY, không đợi hết
        // backoff dài rồi mới bắt đầu tính.
        this._joinDeadlineStartedAt = Date.now();
        this._conn_epoch++;

        this._goto_in_progress = false;
        this._toss_non_target_in_progress = false;
        this._toss_non_target_rerun = false;
        { clearTimeout(this._toss_defer_retry_timer); this._toss_defer_retry_timer = null; }
        if (this._pickup_filter_timer) { clearTimeout(this._pickup_filter_timer); this._pickup_filter_timer = null; }

        this.bot = null;
    }

    sendIP(ip) {
        process.stdout.write(JSON.stringify({ type: 'ip', ip }) + '\n');
    }

    fetchPublicIp() {
        return new Promise((resolve) => {
            if (this.proxy && this.proxy.enabled !== false && this.proxy.host && this.proxy.port) {
                let settled = false;
                const finish = (val) => {
                    if (settled) return;
                    settled = true;
                    resolve(val);
                };

                try {
                    const { SocksClient } = require('socks');
                    const tls = require('tls');
                    const proxy = this.proxy;

                    SocksClient.createConnection({
                        proxy: {
                            host: proxy.host,
                            port: parseInt(proxy.port, 10),
                            type: proxy.type || 5,
                            userId: proxy.user || undefined,
                            password: proxy.pass || undefined,
                        },
                        command: 'connect',
                        destination: { host: 'api.ipify.org', port: 443 },
                    }, (err, info) => {
                        if (err || !info || !info.socket) { finish(null); return; }

                        let socket;
                        try {
                            socket = tls.connect({
                                socket: info.socket,
                                servername: 'api.ipify.org',
                            }, () => {
                                socket.write('GET / HTTP/1.1\r\nHost: api.ipify.org\r\nConnection: close\r\n\r\n');
                            });
                        } catch (e) {
                            finish(null);
                            return;
                        }

                        let raw = '';
                        socket.setTimeout(10000, () => { socket.destroy(); finish(null); });
                        socket.on('data', (chunk) => { raw += chunk.toString(); });
                        socket.on('error', () => finish(null));
                        socket.on('close', () => {
                            const body = raw.split('\r\n\r\n').slice(1).join('\r\n\r\n').trim();
                            finish(body || null);
                        });
                    });
                } catch (e) {
                    finish(null);
                }
            } else {
                const https = require('https');
                https.get('https://api.ipify.org', (res) => {
                    let data = '';
                    res.on('data', (chunk) => { data += chunk; });
                    res.on('end', () => resolve(data.trim() || null));
                }).on('error', () => resolve(null));
            }
        });
    }

    sendItem(item) {
        process.stdout.write(JSON.stringify({ type: 'item', item }) + '\n');
    }

    sendSettingsAck() {
        process.stdout.write(JSON.stringify({
            type: 'settings_ack',
            settings: {
                proxy: this.proxy,
                only_pickup_target: this.only_pickup_target,
                target_item_id: this.target_item_id,
                lock_pitch_yaw: this.lock_pitch_yaw,
                lock_pitch: this.lock_pitch,
                lock_yaw: this.lock_yaw,
                move_delta_x: this.move_delta_x,
                move_delta_y: this.move_delta_y,
                move_delta_z: this.move_delta_z,
                auto_cmd_enabled: this.auto_cmd_enabled,
                auto_cmd_text: this.auto_cmd_text,
                low_hp_stop_enabled: this.low_hp_stop_enabled,
                low_hp_threshold: this.low_hp_threshold,
                auto_eat_meat: this.auto_eat_meat,
                auto_walk_enabled: this.auto_walk_enabled,
                reconnect_base_delay: this._reconnectBaseDelay,
                reconnect_max_delay: this._reconnectMaxDelay,
                reconnect_backoff_factor: this._reconnectBackoffFactor,
                hard_reset_after_attempts: this._hardResetAfterAttempts,
                hard_reset_cooldown_ms: this._hardResetCooldownMs
            }
        }) + '\n');
    }

    sendVitals(force = false) {
        if (!this.bot) return;
        const hp = typeof this.bot.health === 'number' && Number.isFinite(this.bot.health) ? this.bot.health : null;
        const food = typeof this.bot.food === 'number' && Number.isFinite(this.bot.food) ? this.bot.food : null;
        const dead = Boolean(this.is_dead || this.bot.isAlive === false || (hp !== null && hp <= 0));
        const key = `${hp !== null ? hp.toFixed(1) : 'n'}|${food !== null ? food : 'n'}|${dead ? 1 : 0}`;
        if (!force && key === this._last_vitals_key) return;
        this._last_vitals_key = key;
        process.stdout.write(JSON.stringify({
            type: 'vitals',
            health: hp,
            food: food,
            is_dead: dead
        }) + '\n');
    }

    sendStatus() {
        process.stdout.write(JSON.stringify({
            type: 'status',
            running: this.running
        }) + '\n');
    }

    sendJoined() {
        process.stdout.write(JSON.stringify({ type: 'joined' }) + '\n');
    }

    start() {
        if (this.running) return;
        this.running = true;
        this.gui_opened = false;
        this.clicked_axe = false;
        this._inventory_listener_attached = false;
        this.reconnect_count = 0;
        this.is_connecting = false;
        this._spawn_logged = false;
        this._verify_join_running = false;
        this._dn_sent = false;
        this._compass_opened = false;
        this._server_full_waiting = false;
        this._server_full_mode = false;
        this._compass_attempted = false;
        this._compass_attempted_at = 0;
        this._no_compass_ticks = 0;
        this._clearJoinRetryTimers();
        this.joined_server = false;
        this.alreadyPlayingKickCount = 0;
        this.is_dead = false;
        this._emergency_stopping = false;
        this._had_positive_health_in_server = false;
        this._eating_in_progress = false;
        this._no_meat_logged_at = 0;
        this._eat_retry_after = 0;

        this._initial_join_pending = true;
        this._joinDeadlineStartedAt = Date.now();
        this.log(`🚀 Bắt đầu ${this.username}`, '#2ecc71');
        this.startWatchdog();
        this.startKillWatchdog();
        this.runBot();
    }

    stop() {
        this.running = false;
        this.is_connecting = false;
        this.stopWatchdog();
        this.stopKillWatchdog();

        if (this.bot) {
            try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
            try { this.bot.quit(); } catch (e) {}
        }
        this._onDisconnectedCleanup();

        this.log(`⏸ Dừng ${this.username}`, '#ff4d6d');
        this.sendStatus();
    }

    // ⭐ FIX RECONNECT-LOOP-VÔ-HẠN: backoff tăng dần theo cấp số nhân (thay vì delay cố
    // định) + nếu thất bại quá nhiều lần liên tiếp thì tự động hardReset() (mô phỏng
    // đúng thao tác Dừng rồi Chạy lại thủ công) thay vì cứ thử lại vô hạn với cùng 1 kiểu.
    //
    // ⭐ FIX KẸT-SESSION ("Tài khoản đang chơi trong server rồi"): TRƯỚC ĐÂY, dù luồng
    // "already playing" đã tự tính 1 backoff RIÊNG (tăng dần tới trần 5 phút) và truyền
    // vào qua tham số `delay`, hàm reconnect() vẫn LUÔN cộng dồn `reconnect_count` DÙNG
    // CHUNG cho mọi nguyên nhân mất kết nối. Hậu quả: cứ sau đúng _hardResetAfterAttempts
    // (mặc định 6) lần gọi reconnect() - bất kể là do "already playing" hay do end/error -
    // điều kiện hardReset() bị kích hoạt, CẮT NGANG delay dài đã tính cho "already playing"
    // và chỉ đợi _hardResetCooldownMs (mặc định 45s). hardReset() xong lại reset luôn
    // alreadyPlayingKickCount về 0 -> bot cứ đá vào lại đúng lúc server CHƯA kịp nhả
    // session cũ (thường cần lâu hơn 45s) -> bị kick "already playing" lại -> lặp vô hạn,
    // y hệt hiện tượng "kẹt session" người dùng gặp phải. Sửa: tách hẳn nhánh "already
    // playing" ra khỏi reconnect_count/hardReset bằng tham số `isAlreadyPlayingRetry`,
    // để backoff riêng của nó (tới 5 phút) được tôn trọng trọn vẹn, không bị can thiệp.
    reconnect(delay, isAlreadyPlayingRetry = false) {
        if (!this.running || this.is_connecting || this._emergency_stopping) return;

        if (this.bot) {
            try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
            try { this.bot.quit(); } catch (e) {}
        }
        this._onDisconnectedCleanup();

        this.is_connecting = true;
        this.touchActivity();

        if (!isAlreadyPlayingRetry) {
            this.reconnect_count++;

            // ⭐ Reconnect liên tục thất bại quá nhiều lần -> tự làm y hệt "Dừng rồi Chạy
            // lại" thủ công: đóng hẳn, nghỉ dài hơn nhiều, rồi khởi động lại sạch từ đầu.
            // KHÔNG áp dụng cho nhánh "already playing" vì nó đã có backoff/trần riêng.
            if (this.reconnect_count >= this._hardResetAfterAttempts) {
                this.is_connecting = false;
                this.hardReset(this._hardResetCooldownMs);
                return;
            }
        }

        const backoffDelay = delay !== undefined
            ? delay
            : Math.min(
                this._reconnectMaxDelay,
                this._reconnectBaseDelay * Math.pow(this._reconnectBackoffFactor, this.reconnect_count - 1)
              );
        // Luôn chờ tối thiểu RECONNECT_DELAY_MS (2 phút) rồi mới login lại
        const computedDelay = Math.max(this.RECONNECT_DELAY_MS, backoffDelay);

        const displayCount = isAlreadyPlayingRetry ? this.alreadyPlayingKickCount : this.reconnect_count;
        this._initial_join_pending = false;
        this.log(`🔄 Kết nối lại... (${displayCount}) - chờ ${(computedDelay / 1000).toFixed(1)}s`, '#f5c842');
        this.gui_opened = false;
        this.clicked_axe = false;
        this._inventory_listener_attached = false;
        this._spawn_logged = false;
        this._verify_join_running = false;
        this._dn_sent = false;
        this._compass_opened = false;
        this._server_full_waiting = false;
        this._server_full_mode = false;
        this._compass_attempted = false;
        this._compass_attempted_at = 0;
        this._no_compass_ticks = 0;
        this.joined_server = false;

        setTimeout(() => {
            if (this.running) {
                this.is_connecting = false;
                this.runBot();
            }
        }, computedDelay);
    }

    // ⭐ FIX AUTO-RECOVERY-KHI-KẸT: mô phỏng đúng thao tác Dừng -> đợi -> Chạy lại thủ
    // công mà trước đây người dùng phải tự làm khi bot kẹt reconnect-loop vô hạn.
    // Reset sạch mọi cờ trạng thái + reconnect_count về 0 sau khi nghỉ đủ lâu.
    hardReset(cooldownMs) {
        cooldownMs = Math.max(this.RECONNECT_DELAY_MS, cooldownMs);
        this.log(`🛠️ Reconnect thất bại liên tục (${this.reconnect_count} lần) - tự làm mới hoàn toàn (giống Dừng rồi Chạy lại), nghỉ ${(cooldownMs / 1000).toFixed(0)}s...`, '#f5c842');

        if (this.bot) {
            try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
            try { this.bot.quit(); } catch (e) {}
        }
        this._onDisconnectedCleanup();
        this.is_connecting = false;

        setTimeout(() => {
            if (!this.running) return;

            this.reconnect_count = 0;
            this.alreadyPlayingKickCount = 0;
            this.gui_opened = false;
            this.clicked_axe = false;
            this._inventory_listener_attached = false;
            this._spawn_logged = false;
            this._verify_join_running = false;
            this._dn_sent = false;
            this._compass_opened = false;
            this._server_full_waiting = false;
            this._server_full_mode = false;
            this._compass_attempted = false;
            this._compass_attempted_at = 0;
            this._no_compass_ticks = 0;
            this.joined_server = false;
            this.is_connecting = false;
            this.touchActivity();

            this._initial_join_pending = false;
            this.log(`🔄 Bắt đầu lại từ đầu sau khi nghỉ...`, '#2ecc71');
            this.runBot();
        }, cooldownMs);
    }

    respawn() {
        if (!this.bot || !this.running) {
            this.log('⚠️ Bot chưa chạy hoặc chưa kết nối, không thể respawn!', '#f5c842');
            return false;
        }
        const hp = typeof this.bot.health === 'number' && Number.isFinite(this.bot.health) ? this.bot.health : null;
        const actuallyDead = this.is_dead || this.bot.isAlive === false || (hp !== null && hp <= 0);
        if (!actuallyDead) {
            this.log('ℹ️ Bot vẫn đang sống, không cần respawn.', '#4a9eff');
            return false;
        }
        this._allow_manual_respawn = true;
        try {
            if (this.bot.isAlive === false && typeof this.bot.respawn === 'function') {
                this.bot.respawn();
            } else if (this.bot._client) {
                this.bot._client.write('client_command', { actionId: 0 });
            }
            this.log('🔄 Đã gửi lệnh Respawn thủ công!', '#2ecc71');
            return true;
        } catch (e) {
            this.log(`❌ Lỗi respawn: ${e && e.message ? e.message : e}`, '#ff4d6d');
            return false;
        } finally {
            this._allow_manual_respawn = false;
        }
    }

    // ===== Auto Command (delay sau khi vào server / reconnect & bật từ UI) =====
    _cancelAutoCommand() {
        this._auto_cmd_token++;
        if (this._auto_cmd_timer) {
            clearTimeout(this._auto_cmd_timer);
            this._auto_cmd_timer = null;
        }
        if (this._auto_cmd_cancel_resolve) {
            const fn = this._auto_cmd_cancel_resolve;
            this._auto_cmd_cancel_resolve = null;
            try { fn(); } catch (e) {}
        }
    }

    _sleepAutoCommand(ms, myToken, myEpoch) {
        if (ms <= 0) return Promise.resolve();
        return new Promise((resolve) => {
            if (this._auto_cmd_token !== myToken || this._conn_epoch !== myEpoch) {
                resolve();
                return;
            }
            this._auto_cmd_cancel_resolve = resolve;
            this._auto_cmd_timer = setTimeout(() => {
                this._auto_cmd_timer = null;
                this._auto_cmd_cancel_resolve = null;
                resolve();
            }, ms);
        });
    }

    async startAutoCommandSequence(triggerReason = '') {
        if (!this.auto_cmd_enabled || !this.running || !this.bot || !this.joined_server || this.is_dead || this._emergency_stopping) {
            return;
        }
        const steps = parseAutoCommands(this.auto_cmd_text);
        if (steps.length === 0) return;

        this._cancelAutoCommand();
        const myToken = ++this._auto_cmd_token;
        const myEpoch = this._conn_epoch;

        const totalCycleDelayMs = steps.reduce((sum, s) => sum + (s.delayMs || 0), 0);
        const minLoopGuardMs = totalCycleDelayMs > 0 ? 0 : 1000;

        this.log(
            `⚡ [Command]${triggerReason ? ` (${triggerReason})` : ''} Bắt đầu lặp vô hạn (${steps.length} lệnh${minLoopGuardMs > 0 ? ', không ghi delay → mặc định 1s/vòng' : ''})`,
            '#4a9eff'
        );

        let cycle = 0;
        while (this._auto_cmd_token === myToken && this._conn_epoch === myEpoch) {
            if (!this.auto_cmd_enabled || !this.running || !this.bot || !this.joined_server || this.is_dead || this._emergency_stopping) return;
            cycle++;

            for (const step of steps) {
                if (this._auto_cmd_token !== myToken || this._conn_epoch !== myEpoch) return;
                if (!this.auto_cmd_enabled || !this.running || !this.bot || !this.joined_server || this.is_dead || this._emergency_stopping) return;

                const waitMs = step.delayMs > 0 ? step.delayMs : minLoopGuardMs;
                if (waitMs > 0) {
                    if (cycle === 1) {
                        const secTxt = waitMs % 1000 === 0
                            ? `${waitMs / 1000}s`
                            : `${(waitMs / 1000).toFixed(1)}s`;
                        this.log(`⚡ [Command] Đợi ${secTxt} rồi gửi: "${step.cmd}" (lặp vô hạn)`, '#4a9eff');
                    }
                    await this._sleepAutoCommand(waitMs, myToken, myEpoch);
                }

                if (this._auto_cmd_token !== myToken || this._conn_epoch !== myEpoch) return;
                if (!this.auto_cmd_enabled || !this.running || !this.bot || !this.joined_server || this.is_dead || this.bot.isAlive === false || this._emergency_stopping) return;
                if (this.findCompassSlot() !== -1) {
                    this.log('⚠️ [Command] Phát hiện compass (đã về lobby) - tạm dừng vòng lặp lệnh.', '#f5c842');
                    return;
                }

                try {
                    this.chat(step.cmd);
                    this.log(`⚡ [Command] Đã gửi (#${cycle}): "${step.cmd}"`, '#2ecc71');
                } catch (e) {
                    this.log(`❌ [Command] Lỗi gửi "${step.cmd}": ${e && e.message ? e.message : e}`, '#ff4d6d');
                }
            }
        }
    }

    // ===== Ngưỡng chết: Máu tụt <= ngưỡng -> Disconnect + Dừng bot + Kill node.exe (KHÔNG reconnect) =====
    checkLowHpEmergency() {
        if (!this.bot) return false;
        const hp = typeof this.bot.health === 'number' ? this.bot.health : NaN;
        const triggered = shouldTriggerLowHpEmergency({
            running: this.running,
            emergencyStopping: this._emergency_stopping,
            joinedServer: this.joined_server,
            lowHpStopEnabled: this.low_hp_stop_enabled,
            lowHpThreshold: this.low_hp_threshold,
            inLobby: this.findCompassSlot() !== -1,
            health: hp,
            hadPositiveHealthInServer: this._had_positive_health_in_server,
        });
        if (triggered) {
            this.triggerEmergencyLowHpStop(hp);
            return true;
        }
        return false;
    }

    triggerEmergencyLowHpStop(currentHp) {
        if (this._emergency_stopping) return;
        this._emergency_stopping = true;
        this.running = false;
        this.is_connecting = false;

        this.stopWatchdog();
        this.stopKillWatchdog();
        this.stopHotbarMonitor();
        this.stopPitchYawLockLoop();
        this._clearJoinRetryTimers();
        this._cancelAutoCommand();
        this._stopAutoEatLoop();
        this.stopAutoWalkLoop();

        const botRef = this.bot;
        this.bot = null;
        if (botRef) {
            try { if (botRef.pathfinder) botRef.pathfinder.setGoal(null); } catch (e) {}
            try { if (botRef._client && botRef._client.socket) botRef._client.socket.destroy(); } catch (e) {}
            try { botRef.end('emergency_low_hp'); } catch (e) {}
            try { botRef.quit(); } catch (e) {}
        }

        const hpVal = Number.isFinite(currentHp) ? currentHp : 0;
        this.log(
            `🚨 [NGƯỠNG CHẾT] Máu tụt xuống ${hpVal.toFixed(1)}/20 (≤ ${this.low_hp_threshold}) → Ngắt kết nối ngay lập tức, dừng bot & kill node.exe (KHÔNG tự vào lại server)!`,
            '#ff4d6d'
        );

        const payload = {
            type: 'emergency_stop',
            reason: 'low_hp',
            health: hpVal,
            threshold: this.low_hp_threshold,
        };
        try {
            if (typeof process.send === 'function') {
                process.send(payload);
            }
        } catch (e) {}
        try {
            process.stdout.write(JSON.stringify(payload) + '\n');
        } catch (e) {}

        setTimeout(() => {
            process.exit(EMERGENCY_STOP_EXIT_CODE);
        }, 120);
    }

    // ===== Xử lý Death (100% không tự hồi sinh - phải bấm nút Respawn bằng tay) =====
    _onBotDeath() {
        if (this.is_dead) return;
        this.is_dead = true;
        this._cancelAutoCommand();
        this._stopAutoEatLoop();
        this.stopAutoWalkLoop();
        this.stopPitchYawLockLoop();
        try {
            if (this.bot) {
                if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null);
                if (typeof this.bot.clearControlStates === 'function') this.bot.clearControlStates();
            }
        } catch (e) {}
        this.log('💀 Bot đã chết! (100% KHÔNG tự hồi sinh - bấm nút RESPAWN trên UI để hồi sinh bằng tay)', '#ff4d6d');
        this.sendVitals(true);
    }

    onHealthUpdated() {
        if (!this.bot || !this.running || this._emergency_stopping) return;
        const hp = typeof this.bot.health === 'number' && Number.isFinite(this.bot.health) ? this.bot.health : null;
        const food = typeof this.bot.food === 'number' && Number.isFinite(this.bot.food) ? this.bot.food : null;

        if (this.joined_server && hp !== null && hp > 0) {
            this._had_positive_health_in_server = true;
        }

        // Ưu tiên cao nhất: kiểm tra Ngưỡng chết TRƯỚC khi làm bất cứ việc gì khác
        if (this.checkLowHpEmergency()) return;

        if (hp !== null && hp <= 0) {
            this._onBotDeath();
            return;
        }

        if (this.is_dead && hp !== null && hp > 0 && this.bot.isAlive !== false) {
            this.is_dead = false;
            this.log('💚 Bot đã hồi sinh thành công!', '#2ecc71');
            if (this.joined_server && this.lock_pitch_yaw) {
                this.startPitchYawLockLoop();
            }
            if (this.joined_server && this.auto_eat_meat) {
                this.startAutoEatLoop();
            }
            if (this.joined_server && this.auto_cmd_enabled) {
                this.startAutoCommandSequence('sau khi hồi sinh').catch(() => {});
            }
            if (this.joined_server && this.auto_walk_enabled) {
                this.startAutoWalkLoop('sau khi hồi sinh');
            }
        }

        this.sendVitals();

        if (this.auto_eat_meat && this.joined_server && !this.is_dead && food !== null && this._needsToEat()) {
            this.runAutoEatCycle().catch(() => {});
        }
    }

    // ===== Quét 36 ô inventory ăn thịt (Hotbar 36..44 + Balo 9..35) =====
    _needsToEat() {
        if (!this.bot || !this.running || !this.joined_server || this.is_dead || this._emergency_stopping) return false;
        const food = typeof this.bot.food === 'number' && Number.isFinite(this.bot.food) ? this.bot.food : 20;
        // Ăn ngay lập tức ngay khi thanh thịt tụt xuống dưới 20 (kể cả mới tụt 0.5 đùi) để luôn giữ đầy 20/20
        return food < 20;
    }

    startAutoEatLoop() {
        this._stopAutoEatLoop();
        if (!this.auto_eat_meat) return;
        const myEpoch = this._conn_epoch;
        this._auto_eat_timer = setInterval(() => {
            if (this._conn_epoch !== myEpoch) {
                this._stopAutoEatLoop();
                return;
            }
            if (!this.running || !this.joined_server || !this.auto_eat_meat || this.is_dead || this._emergency_stopping) {
                return;
            }
            if (this._needsToEat()) {
                this.runAutoEatCycle().catch(() => {});
            }
        }, 400);

        if (this._needsToEat()) {
            this.runAutoEatCycle().catch(() => {});
        }
    }

    _stopAutoEatLoop() {
        if (this._auto_eat_timer) {
            clearInterval(this._auto_eat_timer);
            this._auto_eat_timer = null;
        }
    }

    async runAutoEatCycle() {
        if (this._eating_in_progress) return;
        if (!this.auto_eat_meat || !this.running || !this.joined_server || this.is_dead || this._emergency_stopping) return;
        if (!this.bot || !this.bot.inventory || this.bot.isAlive === false) return;
        if (this.bot.currentWindow || this._chest_busy) return;
        if (this.findCompassSlot() !== -1) return;
        if (Date.now() < this._eat_retry_after) return;
        if (!this._needsToEat()) return;

        this._eating_in_progress = true;
        const myEpoch = this._conn_epoch;
        const MAX_EAT_PER_CYCLE = 8;

        try {
            for (let step = 0; step < MAX_EAT_PER_CYCLE; step++) {
                if (this._conn_epoch !== myEpoch) break;
                if (!this.auto_eat_meat || !this.running || !this.joined_server || this.is_dead || this._emergency_stopping) break;
                if (!this.bot || !this.bot.inventory || this.bot.isAlive === false) break;
                if (this.bot.currentWindow || this._chest_busy) break;
                if (this.findCompassSlot() !== -1) break;
                if (!this._needsToEat()) break;

                // Quét đủ 36 ô inventory (Hotbar 36..44 + Balo 9..35)
                const scan = scanInventoryForMeat(this.bot.inventory.slots);
                if (scan.hotbarSlot === -1 && scan.backpackSlot === -1) {
                    const now = Date.now();
                    if (!this._no_meat_logged_at || now - this._no_meat_logged_at > 30000) {
                        this._no_meat_logged_at = now;
                        this.log('⚠️ [Auto Ăn] Không tìm thấy thịt trong cả 36 ô inventory!', '#f5c842');
                    }
                    break;
                }
                this._no_meat_logged_at = 0;

                let targetHotbarSlot = scan.hotbarSlot;

                // Nếu hotbar hết thịt -> kéo thịt từ balo (ô 9..35) xuống hotbar (ô 36..44)
                if (targetHotbarSlot === -1 && scan.backpackSlot !== -1) {
                    const destSlot = pickHotbarDestSlotForMeat(this.bot.inventory.slots, this.bot.quickBarSlot);
                    const bagItem = scan.backpackItem;
                    const bagLabel = bagItem ? `${bagItem.displayName || bagItem.name} x${bagItem.count}` : 'thịt';
                    this.log(
                        `🎒 [Auto Ăn] Hết thịt trên hotbar → kéo ${bagLabel} từ balo (ô ${scan.backpackSlot}) xuống hotbar ${destSlot - 36 + 1} (ô ${destSlot})`,
                        '#4a9eff'
                    );

                    await this.bot.moveSlotItem(scan.backpackSlot, destSlot);
                    await this.sleep(100);

                    if (this._conn_epoch !== myEpoch || !this.bot || !this.bot.inventory || this.is_dead || this._emergency_stopping) break;
                    const movedItem = this.bot.inventory.slots[destSlot];
                    if (!isMeatItem(movedItem)) {
                        this.log('⚠️ [Auto Ăn] Kéo thịt từ balo xuống hotbar chưa thành công, sẽ thử lại sau.', '#f5c842');
                        this._eat_retry_after = Date.now() + 1200;
                        break;
                    }
                    targetHotbarSlot = destSlot;
                }

                if (targetHotbarSlot < 36 || targetHotbarSlot > 44) break;
                const qbIndex = targetHotbarSlot - 36;

                if (this.bot.quickBarSlot !== qbIndex) {
                    this.bot.setQuickBarSlot(qbIndex);
                    await this.sleep(80);
                }

                if (this._conn_epoch !== myEpoch || !this.bot || !this.running || this.is_dead || this._emergency_stopping) break;
                if (this.bot.currentWindow || this._chest_busy) break;
                if (typeof this.bot.food === 'number' && this.bot.food >= 20) break;

                const held = this.bot.heldItem;
                if (!isMeatItem(held)) {
                    this._eat_retry_after = Date.now() + 500;
                    break;
                }

                const hpNow = typeof this.bot.health === 'number' ? this.bot.health.toFixed(1) : '?';
                const foodNow = typeof this.bot.food === 'number' ? this.bot.food : '?';
                this.log(
                    `🥩 [Auto Ăn] Ăn ${held.displayName || held.name} (x${held.count}) [Hotbar ${qbIndex + 1} | HP=${hpNow}/20 | Food=${foodNow}/20 | Tổng 36 ô: ${scan.totalMeatCount}]`,
                    '#2ecc71'
                );

                await this.bot.consume();
                await this.sleep(150);
            }
        } catch (err) {
            const msg = err && err.message ? err.message : String(err);
            try {
                if (this.bot && this.bot.usingHeldItem) {
                    this.bot.deactivateItem();
                }
            } catch (e) {}
            // Nếu cursor còn kẹt item do moveSlotItem lỗi giữa chừng -> đặt lại vào ô trống
            try {
                if (this.bot && this.bot.inventory && this.bot.inventory.selectedItem && !this.bot.currentWindow) {
                    const emptySlot = this.bot.inventory.firstEmptySlotRange(9, 45);
                    if (emptySlot !== null) {
                        await this.bot.clickWindow(emptySlot, 0, 0);
                    }
                }
            } catch (e) {}
            if (!/food is full/i.test(msg)) {
                this.log(`⚠️ [Auto Ăn] Không ăn được: ${msg}`, '#f5c842');
                this._eat_retry_after = Date.now() + 600;
            }
        } finally {
            this._eating_in_progress = false;
        }
    }

    move(direction) {
        if (!this.bot || !this.running) return;
        const state = { 'forward': 'forward', 'back': 'back', 'left': 'left', 'right': 'right', 'jump': 'jump' }[direction];
        if (state) {
            this.bot.setControlState(state, true);
            setTimeout(() => { if (this.bot) this.bot.setControlState(state, false); }, 500);
        }
        if (direction === 'jump') {
            setTimeout(() => { if (this.bot) this.bot.setControlState('jump', false); }, 300);
        }
    }

    chat(msg) {
        if (this.bot && this.running) {
            this.bot.chat(msg);
        }
    }

    resolveTargetItemDebugName() {
        const raw = String(this.target_item_id || '').trim();
        if (!raw) return null;
        try {
            const parsed = this.parseTargetItemId(raw);
            if (parsed) {
                const id = parsed.id;
                const reg = this.bot && this.bot.registry;
                const def = reg && reg.items ? reg.items[id] : null;
                const metaSuffix = parsed.metadata !== null ? ` (metadata=${parsed.metadata})` : ' (KHÔNG lọc metadata)';
                if (def) return `minecraft:${def.name}${def.displayName ? ` ("${def.displayName}")` : ''}${metaSuffix}`;
                return `(chưa tra được tên cho ID ${id})${metaSuffix}`;
            }
            return `minecraft:${this.normalizeItemId(raw)}`;
        } catch (e) {
            return null;
        }
    }

    logTargetItemDebugName() {
        const debugName = this.resolveTargetItemDebugName();
        if (debugName) {
            this.log(`🔎 [Debug] Item mục tiêu (ID nhập "${this.target_item_id}") = ${debugName}`, '#4a9eff');
        }
    }

    updateSettings(settings) {
        if (settings.proxy !== undefined) this.proxy = settings.proxy;

        if (settings.only_pickup_target !== undefined) this.only_pickup_target = settings.only_pickup_target;
        if (settings.target_item_id !== undefined) {
            this.target_item_id = settings.target_item_id;
            this.logTargetItemDebugName();
        }
        const pitchYawTouched = settings.lock_pitch_yaw !== undefined ||
            settings.lock_pitch !== undefined || settings.lock_yaw !== undefined;
        if (settings.lock_pitch_yaw !== undefined) this.lock_pitch_yaw = settings.lock_pitch_yaw;
        if (settings.lock_pitch !== undefined) this.lock_pitch = settings.lock_pitch;
        if (settings.lock_yaw !== undefined) this.lock_yaw = settings.lock_yaw;
        if (settings.move_delta_x !== undefined) this.move_delta_x = settings.move_delta_x;
        if (settings.move_delta_y !== undefined) this.move_delta_y = settings.move_delta_y;
        if (settings.move_delta_z !== undefined) this.move_delta_z = settings.move_delta_z;

        const autoCmdTouched = settings.auto_cmd_enabled !== undefined || settings.auto_cmd_text !== undefined;
        if (settings.auto_cmd_enabled !== undefined) this.auto_cmd_enabled = Boolean(settings.auto_cmd_enabled);
        if (settings.auto_cmd_text !== undefined) this.auto_cmd_text = String(settings.auto_cmd_text);

        const lowHpTouched = settings.low_hp_stop_enabled !== undefined || settings.low_hp_threshold !== undefined;
        if (settings.low_hp_stop_enabled !== undefined) this.low_hp_stop_enabled = Boolean(settings.low_hp_stop_enabled);
        if (settings.low_hp_threshold !== undefined) {
            const thr = Number(settings.low_hp_threshold);
            if (Number.isFinite(thr) && thr > 0) this.low_hp_threshold = thr;
        }

        const autoEatTouched = settings.auto_eat_meat !== undefined;
        if (settings.auto_eat_meat !== undefined) this.auto_eat_meat = Boolean(settings.auto_eat_meat);

        const autoWalkTouched = settings.auto_walk_enabled !== undefined;
        if (settings.auto_walk_enabled !== undefined) this.auto_walk_enabled = Boolean(settings.auto_walk_enabled);

        if (settings.reconnect_base_delay !== undefined) this._reconnectBaseDelay = settings.reconnect_base_delay;
        if (settings.reconnect_max_delay !== undefined) this._reconnectMaxDelay = settings.reconnect_max_delay;
        if (settings.reconnect_backoff_factor !== undefined) this._reconnectBackoffFactor = settings.reconnect_backoff_factor;
        if (settings.hard_reset_after_attempts !== undefined) this._hardResetAfterAttempts = settings.hard_reset_after_attempts;
        if (settings.hard_reset_cooldown_ms !== undefined) this._hardResetCooldownMs = settings.hard_reset_cooldown_ms;

        if (pitchYawTouched) {
            if (this.lock_pitch_yaw && !this.is_dead) {
                this.startPitchYawLockLoop();
            } else {
                this.stopPitchYawLockLoop();
            }
        }

        if (autoCmdTouched) {
            if (!this.auto_cmd_enabled) {
                this._cancelAutoCommand();
            } else if (this.running && this.joined_server && !this.is_dead && !this._emergency_stopping) {
                this.startAutoCommandSequence('bật từ UI').catch(() => {});
            }
        }

        if (autoEatTouched) {
            if (this.auto_eat_meat) {
                if (this.running && this.joined_server && !this.is_dead && !this._emergency_stopping) {
                    this.startAutoEatLoop();
                }
            } else {
                this._stopAutoEatLoop();
            }
        }

        if (autoWalkTouched) {
            if (this.auto_walk_enabled) {
                if (this.running && this.joined_server && !this.is_dead && !this._emergency_stopping) {
                    this.startAutoWalkLoop('bật từ UI');
                }
            } else {
                this.stopAutoWalkLoop();
            }
        }

        this.log(`⚙️ Cập nhật settings`, '#4a9eff');

        this.sendSettingsAck();

        if (lowHpTouched && this.low_hp_stop_enabled && this.running && this.joined_server) {
            this.checkLowHpEmergency();
        }
    }

    async smoothLook(targetYawRad, targetPitchRad, opts = {}) {
        if (!this.bot || !this.running || !this.bot.entity || this.is_dead || this._emergency_stopping) return;
        if (!this.bot._client || !this.bot._client.socket || this.bot._client.socket.destroyed) return;

        const maxStepRad = opts.maxStepRad || 0.16;
        const stepDelayMs = opts.stepDelayMs || 28;
        const myToken = ++this._look_token;
        const myEpoch = this._conn_epoch;

        const steps = computeSmoothLookSteps(
            this.bot.entity.yaw,
            this.bot.entity.pitch,
            targetYawRad,
            targetPitchRad,
            maxStepRad
        );
        if (steps.length === 0) return;

        this._smooth_looking = true;
        try {
            for (const step of steps) {
                if (this._look_token !== myToken || this._conn_epoch !== myEpoch) return;
                if (!this.bot || !this.running || !this.bot.entity || this.is_dead || this._emergency_stopping) return;
                try {
                    this.bot.look(step.yaw, step.pitch, true);
                } catch (e) {
                    return;
                }
                await this.sleep(stepDelayMs);
            }
        } finally {
            if (this._look_token === myToken) {
                this._smooth_looking = false;
            }
        }
    }

    applyLockedLook() {
        if (!this.bot || !this.running || !this.lock_pitch_yaw || this.is_dead || this._emergency_stopping) return;
        if (this._chest_busy || this._smooth_looking) return;
        // Khi Auto Đi hành lang thoáng đang chạy -> không giật đầu ngược về rương
        if (this.auto_walk_enabled && this._auto_walk_active) return;
        if (!this.bot.entity || !this.joined_server) return;
        if (!this.bot._client || !this.bot._client.socket || this.bot._client.socket.destroyed) return;
        try {
            const yawRad = normalizeAngleRad((this.lock_yaw || 0) * Math.PI / 180);
            const pitchRad = clampPitchRad((this.lock_pitch || 0) * Math.PI / 180);
            const dyaw = shortestAngleDeltaRad(this.bot.entity.yaw || 0, yawRad);
            const dpitch = pitchRad - (this.bot.entity.pitch || 0);
            const totalErr = Math.hypot(dyaw, dpitch);

            if (totalErr < 0.015) return;
            if (totalErr >= 0.12) {
                this.smoothLook(yawRad, pitchRad).catch(() => {});
            } else {
                this.bot.look(yawRad, pitchRad, true);
            }
        } catch (e) {}
    }

    startPitchYawLockLoop() {
        this.stopPitchYawLockLoop();
        if (!this.lock_pitch_yaw) return;
        this.log(`🔒 Đã khoá góc nhìn (mượt): Pitch=${this.lock_pitch}, Yaw=${this.lock_yaw}`, '#4a9eff');
        this.applyLockedLook();
        this._pitch_yaw_lock_timer = setInterval(() => {
            this.applyLockedLook();
        }, 250);
    }

    // ===== Auto Walk: Tự tìm hành lang trống thoáng & đi êm như người (KHÔNG sprint/jump -> KHÔNG tụt thanh thịt) =====
    _releaseWalkControls() {
        if (!this.bot) return;
        try {
            this.bot.setControlState('forward', false);
            this.bot.setControlState('back', false);
            this.bot.setControlState('left', false);
            this.bot.setControlState('right', false);
            this.bot.setControlState('sprint', false);
            this.bot.setControlState('jump', false);
        } catch (e) {}
    }

    onBotForcedMove() {
        // Server vừa dịch chuyển bot (vd: sau /home về mặt úp vào rương như Ảnh 2)
        // -> nhả phím ngay, đợi 180ms rồi quét lại hướng thoáng và quay mượt 1 lần
        if (!this._auto_walk_active) return;
        this._releaseWalkControls();
        this._auto_walk_dir = null;
        this._auto_walk_corridor_anchor = null;
        this._auto_walk_reorient_after = Date.now() + 180;
    }

    stopAutoWalkLoop() {
        this._auto_walk_active = false;
        this._auto_walk_token++;
        this._auto_walk_dir = null;
        this._auto_walk_corridor_anchor = null;
        if (this._auto_walk_timer) {
            clearInterval(this._auto_walk_timer);
            this._auto_walk_timer = null;
        }
        this._releaseWalkControls();
    }

    startAutoWalkLoop(reason = '') {
        this.stopAutoWalkLoop();
        if (!this.auto_walk_enabled || !this.running || !this.joined_server || !this.bot || this.is_dead || this._emergency_stopping) {
            return;
        }
        this._auto_walk_active = true;
        const myToken = ++this._auto_walk_token;
        const myEpoch = this._conn_epoch;
        this._auto_walk_reorient_after = Date.now() + 150;
        let lastPos = null;
        let stuckSince = 0;

        this.log(`🚶 [Auto Đi]${reason ? ` (${reason})` : ''} Bắt đầu tự tìm hướng trống thoáng để đi êm (không sprint/nhảy, giữ đầy thanh thịt)`, '#2ecc71');

        const blockAtCoord = (x, y, z) => {
            try {
                return this.bot ? this.bot.blockAt(new Vec3(x, y, z)) : null;
            } catch (e) {
                return null;
            }
        };

        const tickWalk = () => {
            if (this._auto_walk_token !== myToken || this._conn_epoch !== myEpoch) {
                this.stopAutoWalkLoop();
                return;
            }
            if (!this.auto_walk_enabled || !this.running || !this.joined_server || !this.bot || !this.bot.entity || this.is_dead || this._emergency_stopping) {
                this._releaseWalkControls();
                return;
            }
            if (this.findCompassSlot() !== -1) {
                this._releaseWalkControls();
                return;
            }
            // Tạm dừng bước khi đang ăn thịt / đang mở rương / đang xoay đầu mượt / đang goto thủ công
            if (this._eating_in_progress || this._chest_busy || this.bot.currentWindow || this._goto_in_progress) {
                this._releaseWalkControls();
                stuckSince = 0;
                return;
            }
            if (Date.now() < this._auto_walk_reorient_after) {
                this._releaseWalkControls();
                return;
            }
            if (this._smooth_looking) {
                this._releaseWalkControls();
                return;
            }

            const pos = this.bot.entity.position;
            const bx = Math.floor(pos.x);
            const by = Math.floor(pos.y);
            const bz = Math.floor(pos.z);

            // Kiểm tra bị kẹt vị trí khi đang đi thẳng (> 1.2s không dịch chuyển) -> đổi hướng thoáng khác
            if (this._auto_walk_dir && lastPos) {
                const moved = Math.hypot(pos.x - lastPos.x, pos.z - lastPos.z);
                if (moved < 0.03) {
                    if (!stuckSince) stuckSince = Date.now();
                    if (Date.now() - stuckSince > 1200) {
                        this._auto_walk_dir = null;
                        this._auto_walk_corridor_anchor = null;
                        stuckSince = 0;
                    }
                } else {
                    stuckSince = 0;
                }
            }
            lastPos = pos.clone();

            const chosen = findBestOpenCorridorDirection(
                blockAtCoord,
                bx,
                by,
                bz,
                this.bot.entity.yaw || 0,
                this._auto_walk_dir,
                24
            );

            if (!chosen) {
                this._releaseWalkControls();
                return;
            }

            const dirChanged = !this._auto_walk_dir ||
                this._auto_walk_dir.dx !== chosen.dx ||
                this._auto_walk_dir.dz !== chosen.dz;

            if (dirChanged) {
                this._auto_walk_dir = { name: chosen.name, dx: chosen.dx, dz: chosen.dz, yawRad: chosen.yawRad };
                this._auto_walk_corridor_anchor = { x: bx + 0.5, z: bz + 0.5 };
                stuckSince = 0;
                this._releaseWalkControls();
                this.log(`🚶 [Auto Đi] Chọn hướng trống thoáng ${chosen.name} (${chosen.openDist} ô phía trước)`, '#4a9eff');
                // Quay mượt 1 lần sang hướng hành lang thoáng (pitch hơi nhìn xuống đường -0.05 rad cho tự nhiên)
                this.smoothLook(chosen.yawRad, -0.05, { maxStepRad: 0.16, stepDelayMs: 26 }).catch(() => {});
                return;
            }

            // Nếu đầu bị server/gì đó kéo lệch khỏi hướng hành lang -> xoay mượt lại (không giật)
            const yawErr = Math.abs(shortestAngleDeltaRad(this.bot.entity.yaw || 0, chosen.yawRad));
            if (yawErr > 0.18) {
                this._releaseWalkControls();
                this.smoothLook(chosen.yawRad, -0.05, { maxStepRad: 0.16, stepDelayMs: 26 }).catch(() => {});
                return;
            }

            // Đi thẳng êm trên mặt phẳng: tuyệt đối tắt sprint & jump để exhaustion = 0 (không tụt thanh thịt)
            this.bot.setControlState('sprint', false);
            this.bot.setControlState('jump', false);
            this.bot.setControlState('back', false);
            this.bot.setControlState('forward', true);

            // Căn nhẹ vào tâm hành lang 1 ô bằng strafe nhỏ (không xoay đầu)
            const anchor = this._auto_walk_corridor_anchor || { x: bx + 0.5, z: bz + 0.5 };
            const latDx = chosen.dx === 0 ? (anchor.x - pos.x) : 0;
            const latDz = chosen.dz === 0 ? (anchor.z - pos.z) : 0;
            const yaw = this.bot.entity.yaw || 0;
            const strafe = -latDx * Math.cos(yaw) + latDz * Math.sin(yaw);
            this.bot.setControlState('left', strafe > 0.14);
            this.bot.setControlState('right', strafe < -0.14);
        };

        this._auto_walk_timer = setInterval(tickWalk, 100);
        tickWalk();
    }

    resetGotoState() {
        this._goto_ideal_pos = null;
        this._goto_in_progress = false;
        this.log('🔄 Đã reset trạng thái #goto', '#4a9eff');
    }

    async debugGoto() {
        if (!this.bot || !this.running) {
            this.log('⚠️ [DEBUG GOTO] Bot chưa sẵn sàng.', '#f5c842');
            return;
        }

        const before = this.bot.entity.position.clone();
        const DX = Math.round(Number(this.move_delta_x) || 0);
        const DY = Math.round(Number(this.move_delta_y) || 0);
        const DZ = Math.round(Number(this.move_delta_z) || 0);

        const baseX = Math.floor(before.x);
        const baseY = Math.floor(before.y);
        const baseZ = Math.floor(before.z);

        const expected = {
            x: baseX + DX + 0.5,
            y: baseY + DY,
            z: baseZ + DZ + 0.5,
        };

        const fmt3 = (v) => Number(v).toFixed(3);
        this.log(`🧪 [DEBUG GOTO] Vị trí HIỆN TẠI: X=${fmt3(before.x)} Y=${fmt3(before.y)} Z=${fmt3(before.z)}`, '#4a9eff');
        this.log(`🧪 [DEBUG GOTO] delta=(${DX}, ${DY}, ${DZ}) -> Mục tiêu: X=${fmt3(expected.x)} Y=${fmt3(expected.y)} Z=${fmt3(expected.z)}`, '#4a9eff');

        try {
            await this.moveOneBlockBaritoneStyle();

            if (!this.bot || !this.bot.entity || !this.running) {
                this.log('⚠️ [DEBUG GOTO] Bot đã mất kết nối giữa lúc di chuyển.', '#f5c842');
                return;
            }

            const after = this.bot.entity.position.clone();
            const diffX = after.x - expected.x;
            const diffY = after.y - expected.y;
            const diffZ = after.z - expected.z;
            const diffDist = Math.sqrt(diffX * diffX + diffZ * diffZ);

            this.log(`✅ [DEBUG GOTO] Vị trí SAU: X=${fmt3(after.x)} Y=${fmt3(after.y)} Z=${fmt3(after.z)}`, '#2ecc71');
            this.log(`📐 [DEBUG GOTO] LỆCH so với mục tiêu: ΔX=${fmt3(diffX)} ΔY=${fmt3(diffY)} ΔZ=${fmt3(diffZ)} (lệch ngang ~${diffDist.toFixed(3)} ô)`, diffDist <= 0.15 ? '#2ecc71' : '#f5c842');
        } catch (e) {
            this.log(`❌ [DEBUG GOTO] Lỗi: ${e.message || e}`, '#ff4d6d');
        }
    }

    _computeHitFaceAndCursor(block) {
        if (!block || !block.intersect || !block.position) {
            return { face: new Vec3(0, 1, 0), cursor: new Vec3(0.5, 0.5, 0.5) };
        }
        const lx = block.intersect.x - block.position.x;
        const ly = block.intersect.y - block.position.y;
        const lz = block.intersect.z - block.position.z;
        const candidates = [
            { face: new Vec3(-1, 0, 0), d: Math.abs(lx - 0) },
            { face: new Vec3(1, 0, 0), d: Math.abs(lx - 1) },
            { face: new Vec3(0, -1, 0), d: Math.abs(ly - 0) },
            { face: new Vec3(0, 1, 0), d: Math.abs(ly - 1) },
            { face: new Vec3(0, 0, -1), d: Math.abs(lz - 0) },
            { face: new Vec3(0, 0, 1), d: Math.abs(lz - 1) },
        ];
        candidates.sort((a, b) => a.d - b.d);
        return { face: candidates[0].face, cursor: new Vec3(lx, ly, lz) };
    }

    _interactBlockWithoutHeadSnap(block, face, cursor) {
        if (!this.bot || !this.bot._client || !block || !block.position) {
            throw new Error('Bot hoặc block không hợp lệ');
        }
        // Gửi đúng gói tin block_place của Minecraft 1.12.2 (hand + cursorX/Y/Z f32)
        // theo đúng tâm ngắm hiện tại (blockAtCursor) để không bị activateBlock ép lookAt giật đầu.
        const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0.5);
        const dirNum = faceVectorToDirection(face);
        const cx = cursor ? clamp01(cursor.x) : 0.5;
        const cy = cursor ? clamp01(cursor.y) : 0.5;
        const cz = cursor ? clamp01(cursor.z) : 0.5;
        this.bot._client.write('block_place', {
            location: block.position,
            direction: dirNum,
            hand: 0,
            cursorX: cx,
            cursorY: cy,
            cursorZ: cz,
        });
        try {
            if (typeof this.bot.swingArm === 'function') this.bot.swingArm();
        } catch (e) {}
    }

    async rightClickInteract() {
        const TAG = '🖱️ [CHUỘT PHẢI]';
        if (!this.bot || !this.running || this.is_dead || this._emergency_stopping) {
            this.log(`⚠️ ${TAG} Bot chưa sẵn sàng.`, '#f5c842');
            return;
        }

        // Không cắt ngang lúc bot đang ăn thịt để tránh tuột thanh thịt
        if (this._eating_in_progress) {
            const waitEnd = Date.now() + 2500;
            while (this._eating_in_progress && Date.now() < waitEnd && this.running && !this.is_dead) {
                await this.sleep(80);
            }
        }

        const pos = this.bot.entity ? this.bot.entity.position : null;

        if (this.bot.entity) {
            const liveYawDeg = (this.bot.entity.yaw * 180 / Math.PI);
            const livePitchDeg = (this.bot.entity.pitch * 180 / Math.PI);
            const lockTag2 = this.lock_pitch_yaw
                ? `đã CẤU HÌNH khoá pitch=${this.lock_pitch}, yaw=${this.lock_yaw}`
                : 'chưa bật Lock Pitch/Yaw';
            this.log(`👁️ ${TAG} Góc nhìn THỰC TẾ: pitch=${livePitchDeg.toFixed(2)}, yaw=${liveYawDeg.toFixed(2)} (${lockTag2}).`, '#9b59b6');
        }

        const REACH = 4.3;
        let block = null;
        try {
            block = this.bot.blockAtCursor(REACH);
        } catch (e) {
            block = null;
        }

        const lockTag = this.lock_pitch_yaw ? ` (đã khoá pitch=${this.lock_pitch}, yaw=${this.lock_yaw})` : ' (chưa khoá góc nhìn)';

        if (!block) {
            this.log(`⚠️ ${TAG} Không trúng block nào trong tầm reach (~${REACH} ô)${lockTag}`, '#ff4d6d');
            this._debugLogNearestChestOffset();
            return;
        }

        const dist = block.intersect && pos ? pos.distanceTo(block.intersect) : null;
        this.log(`🧭 ${TAG} Bot@(${pos.x.toFixed(2)},${pos.y.toFixed(2)},${pos.z.toFixed(2)})${lockTag} -> trúng ${block.displayName || block.name}@(${block.position.x},${block.position.y},${block.position.z})${dist !== null ? ` cách=${dist.toFixed(2)} ô` : ''}`, '#9b59b6');

        const isChestLike = block.name === 'chest' || block.name === 'trapped_chest';

        if (!isChestLike) {
            this.log(`⚠️ ${TAG} Block đang ngắm KHÔNG PHẢI rương (là "${block.name}").`, '#f5c842');
            this._debugLogNearestChestOffset();
        }

        if (isChestLike) {
            this._chest_busy = true;
            try {
                const windowOpenPromise = new Promise((resolve, reject) => {
                    const onOpen = (window) => {
                        clearTimeout(timer);
                        resolve(window);
                    };
                    const timer = setTimeout(() => {
                        this.bot.removeListener('windowOpen', onOpen);
                        reject(new Error('windowOpen không về sau 8000ms'));
                    }, 8000);
                    this.bot.once('windowOpen', onOpen);
                });

                const { face, cursor } = this._computeHitFaceAndCursor(block);
                this._interactBlockWithoutHeadSnap(block, face, cursor);
                const chestWindow = await windowOpenPromise;
                this.log(`✅ ${TAG} Đã mở rương thật tại (${block.position.x},${block.position.y},${block.position.z}).`, '#2ecc71');

                await this.sleep(180);

                const invStart = this._getChestInventoryStart(chestWindow);

                try {
                    const contents = [];
                    for (let i = 0; i < invStart; i++) {
                        const s = chestWindow.slots[i];
                        if (s) contents.push(`${s.displayName || s.name} (id:${s.name}) x${s.count} [slot ${i}]`);
                    }
                    if (contents.length === 0) {
                        this.log(`📦 ${TAG} Rương đang TRỐNG (${invStart} ô) trước khi cất.`, '#9b59b6');
                    } else {
                        this.log(`📦 ${TAG} Rương có ${contents.length}/${invStart} ô đang chứa đồ: ${contents.join(', ')}`, '#9b59b6');
                    }
                } catch (e) {}

                const hasTargetConfigured = String(this.target_item_id || '').trim() !== '';
                if (!hasTargetConfigured) {
                    this.log(`⚠️ ${TAG} Chưa cấu hình "Item ID" nên KHÔNG đẩy item nào - chỉ mở rương để test.`, '#f5c842');
                }
                const targetFilter = hasTargetConfigured
                    ? (it) => this.isTargetItem(it)
                    : () => false;
                const result = await this._depositIntoOpenWindow(chestWindow, TAG, targetFilter);
                if (result.full && result.pushed === 0) {
                    this.log(`⚠️ ${TAG} Rương đã đầy, KHÔNG cất được item nào. Còn ${result.stuck} ô item trong túi đồ.`, '#f5c842');
                } else if (hasTargetConfigured) {
                    this.log(`✅ ${TAG} Đã cất ${result.pushed} ô item khớp Item ID "${this.target_item_id}" vào rương. Còn ${result.stuck} ô item KHÁC trong túi đồ.`, '#2ecc71');
                }

                try {
                    this.bot.closeWindow(chestWindow || this.bot.currentWindow);
                } catch (e) {}
            } catch (e) {
                const msg = e && e.message ? e.message : String(e);
                this.log(`❌ ${TAG} Bấm chuột phải thất bại: ${msg}`, '#ff4d6d');

                try {
                    if (this.bot && this.bot.currentWindow) {
                        this.bot.closeWindow(this.bot.currentWindow);
                    }
                } catch (e2) {}

                if (isChestLike) {
                    let aboveInfo = 'không xác định được';
                    try {
                        const abovePos = block.position.offset(0, 1, 0);
                        const aboveBlock = this.bot.blockAt(abovePos);
                        if (aboveBlock) {
                            aboveInfo = `"${aboveBlock.displayName || aboveBlock.name}" (boundingBox=${aboveBlock.boundingBox})`;
                        } else {
                            aboveInfo = 'không đọc được block (ngoài tầm world)';
                        }
                    } catch (e) {
                        aboveInfo = `lỗi khi tra: ${e && e.message ? e.message : e}`;
                    }
                    this.log(`ℹ️ ${TAG} Gợi ý: rương chỉ mở được nếu KHÔNG có block đặc ngay phía TRÊN nó - block THẬT tại (${block.position.x},${block.position.y + 1},${block.position.z}) là: ${aboveInfo}.`, '#f5c842');
                }
            } finally {
                this._chest_busy = false;
                if (this.auto_eat_meat && this.running && this.joined_server && !this.is_dead && this._needsToEat()) {
                    this.runAutoEatCycle().catch(() => {});
                }
            }
        } else {
            try {
                const { face: face2, cursor: cursor2 } = this._computeHitFaceAndCursor(block);
                this._interactBlockWithoutHeadSnap(block, face2, cursor2);
                this.log(`✅ ${TAG} Đã bấm chuột phải vào ${block.displayName || block.name}.`, '#2ecc71');
            } catch (e) {
                const msg = e && e.message ? e.message : String(e);
                this.log(`❌ ${TAG} Bấm chuột phải thất bại: ${msg}`, '#ff4d6d');
            }
        }
    }

    _debugLogNearestChestOffset(maxDistance = 8) {
        if (!this.bot || !this.bot.entity) return;
        const TAG = '🖱️ [CHUỘT PHẢI]';
        let nearest = null;
        try {
            nearest = this.bot.findBlock({
                matching: (b) => b && (b.name === 'chest' || b.name === 'trapped_chest'),
                maxDistance,
            });
        } catch (e) {
            nearest = null;
        }

        if (!nearest) {
            this.log(`ℹ️ ${TAG} [DEBUG] Không thấy rương thật nào trong bán kính ${maxDistance} ô.`, '#666');
            return;
        }

        try {
            const eyeY = this.bot.entity.position.y + (this.bot.entity.height || 1.62);
            const eyeX = this.bot.entity.position.x;
            const eyeZ = this.bot.entity.position.z;
            const cx = nearest.position.x + 0.5;
            const cy = nearest.position.y + 0.5;
            const cz = nearest.position.z + 0.5;

            const dx = cx - eyeX;
            const dy = cy - eyeY;
            const dz = cz - eyeZ;
            const distXZ = Math.sqrt(dx * dx + dz * dz);
            const distTotal = Math.sqrt(dx * dx + dy * dy + dz * dz);

            const neededYawDeg = (Math.atan2(-dx, -dz) * 180 / Math.PI);
            const neededPitchDeg = (Math.atan2(dy, distXZ) * 180 / Math.PI);

            const liveYawDeg = (this.bot.entity.yaw * 180 / Math.PI);
            const livePitchDeg = (this.bot.entity.pitch * 180 / Math.PI);

            let yawDiff = neededYawDeg - liveYawDeg;
            while (yawDiff > 180) yawDiff -= 360;
            while (yawDiff < -180) yawDiff += 360;
            const pitchDiff = neededPitchDeg - livePitchDeg;

            this.log(`📏 ${TAG} [DEBUG] Rương thật gần nhất tại (${nearest.position.x},${nearest.position.y},${nearest.position.z}), cách bot ~${distTotal.toFixed(2)} ô.`, '#9b59b6');
            this.log(`📐 ${TAG} [DEBUG] Để ngắm TRÚNG rương đó cần: yaw=${neededYawDeg.toFixed(2)}, pitch=${neededPitchDeg.toFixed(2)} - so với góc hiện tại (yaw=${liveYawDeg.toFixed(2)}, pitch=${livePitchDeg.toFixed(2)}) -> LỆCH: yaw ${yawDiff >= 0 ? '+' : ''}${yawDiff.toFixed(2)}°, pitch ${pitchDiff >= 0 ? '+' : ''}${pitchDiff.toFixed(2)}°.`, '#f5c842');
        } catch (e) {}
    }

    async alignToCenter(targetX, targetZ, maxMs = 2000) {
        if (!this.bot || !this.running) return;
        if (!this.bot.entity) {
            this.log('⚠️ alignToCenter: bot.entity = undefined, bỏ qua', '#f5c842');
            return;
        }
        const start = Date.now();

        while (this.bot && this.running && Date.now() - start < maxMs) {
            if (!this.bot || !this.bot.entity) {
                this.log('⚠️ alignToCenter: mất entity giữa chừng, dừng', '#f5c842');
                break;
            }
            const pos = this.bot.entity.position;
            const dx = targetX - pos.x;
            const dz = targetZ - pos.z;
            const dist = Math.sqrt(dx * dx + dz * dz);

            if (dist <= 0.05) break;

            const yaw = this.bot.entity.yaw;
            const forward = -dx * Math.sin(yaw) - dz * Math.cos(yaw);
            const strafe  = -dx * Math.cos(yaw) + dz * Math.sin(yaw);

            this.bot.setControlState('sprint', false);
            this.bot.setControlState('jump', false);
            this.bot.setControlState('forward', forward > 0.02);
            this.bot.setControlState('back', forward < -0.02);
            this.bot.setControlState('left', strafe > 0.02);
            this.bot.setControlState('right', strafe < -0.02);

            await this.sleep(50);
        }

        if (this.bot) {
            this.bot.setControlState('forward', false);
            this.bot.setControlState('back', false);
            this.bot.setControlState('left', false);
            this.bot.setControlState('right', false);
            this.bot.setControlState('sprint', false);
            this.bot.setControlState('jump', false);
        }
    }

    _canWalkFlatDirectly(startPos, targetX, targetY, targetZ) {
        if (!this.bot || !startPos) return false;
        const baseX = Math.floor(startPos.x);
        const baseY = Math.floor(startPos.y);
        const baseZ = Math.floor(startPos.z);
        if (baseY !== targetY) return false;

        const dist = Math.hypot(targetX - baseX, targetZ - baseZ);
        if (dist <= 0 || dist > 8) return false;

        const endX = targetX + 0.5;
        const endZ = targetZ + 0.5;
        const samples = Math.max(2, Math.ceil(dist / 0.35));
        for (let i = 1; i <= samples; i++) {
            const t = i / samples;
            const sx = Math.floor(startPos.x + (endX - startPos.x) * t);
            const sz = Math.floor(startPos.z + (endZ - startPos.z) * t);
            const floor = this.bot.blockAt(new Vec3(sx, targetY - 1, sz));
            const feet = this.bot.blockAt(new Vec3(sx, targetY, sz));
            const head = this.bot.blockAt(new Vec3(sx, targetY + 1, sz));
            if (!isSafeFloorBlock(floor) || !isSafePassableBlock(feet) || !isSafePassableBlock(head)) {
                return false;
            }
        }
        return true;
    }

    async _walkFlatKeepingLook(targetX, targetZ, maxMs = 4500) {
        if (!this.bot || !this.running || !this.bot.entity) return false;
        const start = Date.now();
        let lastCheckAt = start;
        let lastCheckPos = this.bot.entity.position.clone();

        try {
            while (this.bot && this.running && !this.is_dead && !this._emergency_stopping && Date.now() - start < maxMs) {
                if (!this.bot.entity) return false;
                const pos = this.bot.entity.position;
                const dx = targetX - pos.x;
                const dz = targetZ - pos.z;
                const dist = Math.hypot(dx, dz);

                if (dist <= 0.06) return true;

                // Không dịch chuyển sau 700ms (có mob/vật cản) -> trả false để fallback pathfinder
                if (Date.now() - lastCheckAt >= 700) {
                    const progress = Math.hypot(pos.x - lastCheckPos.x, pos.z - lastCheckPos.z);
                    if (progress < 0.03) return false;
                    lastCheckAt = Date.now();
                    lastCheckPos = pos.clone();
                }

                const yaw = this.bot.entity.yaw || 0;
                const forward = -dx * Math.sin(yaw) - dz * Math.cos(yaw);
                const strafe = -dx * Math.cos(yaw) + dz * Math.sin(yaw);
                const deadzone = dist > 0.2 ? 0.04 : 0.02;

                this.bot.setControlState('sprint', false);
                this.bot.setControlState('jump', false);
                this.bot.setControlState('forward', forward > deadzone);
                this.bot.setControlState('back', forward < -deadzone);
                this.bot.setControlState('left', strafe > deadzone);
                this.bot.setControlState('right', strafe < -deadzone);

                await this.sleep(40);
            }
            return false;
        } finally {
            this._releaseWalkControls();
        }
    }

    async moveOneBlockBaritoneStyle() {
        if (!this.bot || !this.running || this.is_dead || this._emergency_stopping) return;

        if (this._goto_in_progress) {
            this.log('⚠️ Đang có 1 lệnh #goto khác chạy dở, bỏ qua.', '#f5c842');
            return;
        }

        const DX = Math.round(Number(this.move_delta_x) || 0);
        const DY = Math.round(Number(this.move_delta_y) || 0);
        const DZ = Math.round(Number(this.move_delta_z) || 0);

        if (DX === 0 && DY === 0 && DZ === 0) {
            this.log('⚠️ deltaX/deltaY/deltaZ đều = 0, bỏ qua.', '#f5c842');
            return;
        }

        this._goto_in_progress = true;
        let disabledLockForPathfinder = false;

        try {
            const startPos = this.bot.entity.position;
            const baseX = Math.floor(startPos.x);
            const baseY = Math.floor(startPos.y);
            const baseZ = Math.floor(startPos.z);

            const targetX = baseX + DX;
            const targetY = baseY + DY;
            const targetZ = baseZ + DZ;

            const centerX = targetX + 0.5;
            const centerZ = targetZ + 0.5;

            this._goto_ideal_pos = { x: centerX, y: targetY, z: centerZ };

            // Đường phẳng không vật cản -> đi ngang/thẳng giữ nguyên góc nhìn (không gọi pathfinder làm giật đầu, không sprint/jump làm tụt thanh thịt)
            if (this._canWalkFlatDirectly(startPos, targetX, targetY, targetZ)) {
                this.log(`🧭 [SmoothWalk] Đi phẳng ~${DX} ~${DY} ~${DZ} -> (${targetX}, ${targetY}, ${targetZ}) giữ nguyên hướng nhìn`, '#4a9eff');
                const flatOk = await this._walkFlatKeepingLook(centerX, centerZ);
                if (flatOk && this.bot && this.bot.entity) {
                    const after = this.bot.entity.position;
                    this.log(`✅ [SmoothWalk] Đã tới đích êm: (${after.x.toFixed(2)}, ${after.y.toFixed(2)}, ${after.z.toFixed(2)})`, '#2ecc71');
                    return;
                }
            }

            if (!this.bot.pathfinder) {
                this.log('❌ Pathfinder chưa sẵn sàng, không thể #goto.', '#ff4d6d');
                return;
            }

            if (this.lock_pitch_yaw) {
                disabledLockForPathfinder = true;
                this.stopPitchYawLockLoop();
            }

            this.log(`🧭 [Pathfinder] #goto ~${DX} ~${DY} ~${DZ} -> block đích (${targetX}, ${targetY}, ${targetZ})`, '#4a9eff');

            const goal = new goals.GoalBlock(targetX, targetY, targetZ);

            const gotoPromise = this.bot.pathfinder.goto(goal);
            const timeoutPromise = new Promise((_, reject) => {
                setTimeout(() => reject(new Error('goto timeout (30s)')), 30000);
            });

            await Promise.race([gotoPromise, timeoutPromise]);

            if (this.bot && this.bot.entity) {
                await this.alignToCenter(centerX, centerZ);
                const after = this.bot.entity.position;
                this.log(`✅ [Pathfinder] Đã tới đích: (${after.x.toFixed(2)}, ${after.y.toFixed(2)}, ${after.z.toFixed(2)})`, '#2ecc71');
            }
        } catch (e) {
            this.log(`⚠️ [Pathfinder] Không tới được đích (${DX},${DY},${DZ}): ${e && e.message ? e.message : e}`, '#f5c842');
        } finally {
            try {
                if (this.bot && this.bot.pathfinder) {
                    this.bot.pathfinder.setGoal(null);
                }
            } catch (e) {}

            if (disabledLockForPathfinder) {
                if (this.running && this.joined_server && !this.is_dead) {
                    this.startPitchYawLockLoop();
                }
            }
            this._goto_in_progress = false;
        }
    }

    waitForCompassAndOpen(maxWaitMs = 15000, intervalMs = 300) {
        if (!this.bot || !this.running || this.joined_server) return;
        const startedAt = Date.now();
        const myEpoch = this._conn_epoch;

        const isSlotCompass = () => this.findCompassSlot() !== -1;

        const check = () => {
            if (this._conn_epoch !== myEpoch) {
                this.log('⏹️ [Compass] Đã reconnect, hủy vòng lặp cũ', '#f5c842');
                return;
            }
            if (!this.bot || !this.running || this.joined_server) return;

            if (isSlotCompass()) {
                setTimeout(() => {
                    if (this._conn_epoch !== myEpoch) return;
                    if (!this.bot || !this.running || this.joined_server) return;
                    if (isSlotCompass()) {
                        this.log("🖱️ Compass đã ổn định, chuẩn bị mở GUI (sẽ đợi rồi mới click axe)...", '#f5c842');
                        this.verifyJoinViaAxe();
                    } else {
                        check();
                    }
                }, intervalMs);
                return;
            }

            if (Date.now() - startedAt > maxWaitMs) {
                this.log("⚠️ Đợi quá lâu vẫn chưa thấy compass ổn định, chuẩn bị mở đại (sẽ đợi rồi mới click axe)...", '#f5c842');
                this.verifyJoinViaAxe();
                return;
            }

            setTimeout(check, intervalMs);
        };

        check();
    }

    verifyJoinViaAxe(maxRetries = Infinity, retryDelay = this.AXE_RETRY_MS, firstDelay = this._initial_join_pending ? 1000 : this.COMPASS_OPEN_DELAY_MS) {
        if (this._verify_join_running || this.joined_server) return;
        const myEpoch = this._conn_epoch;
        const myToken = ++this._verify_token;
        const isStale = () => this._conn_epoch !== myEpoch || this._verify_token !== myToken;

        this._clearJoinRetryTimers();
        this._verify_join_running = true;
        this.log(`⏳ Chuẩn bị mở GUI compass: đợi ${Math.round(firstDelay / 1000)}s rồi mới click axe (nếu server đầy sẽ tự retry liên tục tới khi vào được)...`, '#4a9eff');

        let attempt = 0;
        const scheduleNext = (delayMs) => {
            if (isStale() || !this.running || !this.bot || this.joined_server) {
                this._verify_join_running = false;
                return;
            }
            if (this._verify_loop_timer) clearTimeout(this._verify_loop_timer);
            this._verify_loop_timer = setTimeout(verifyLoop, delayMs);
        };

        const nextRetryDelay = () => {
            if (this._server_full_mode) return this.SERVER_FULL_RETRY_MS;
            if (this.gui_opened) return Math.min(retryDelay, 3000);
            return retryDelay;
        };

        const verifyLoop = () => {
            this._verify_loop_timer = null;
            if (isStale()) return;

            if (!this.running || !this.bot) {
                this._verify_join_running = false;
                return;
            }

            if (this.joined_server) {
                this._verify_join_running = false;
                return;
            }

            if (this.isJoinedServer()) {
                this._verify_join_running = false;
                this.log("🎉 THÀNH CÔNG! Đã vào server! (phát hiện qua hotbar)", '#2ecc71');
                this.sendJoined();
                this.markJoinedServer();
                return;
            }

            this.touchActivity();

            if (this._server_full_close_timer) {
                clearTimeout(this._server_full_close_timer);
                this._server_full_close_timer = null;
            }

            attempt++;
            if (attempt > maxRetries) {
                this.log(`❌ Đã thử ${maxRetries} lần vẫn chưa vào được server. Đang reconnect...`, '#ff4d6d');
                this._verify_join_running = false;

                if (this.bot) {
                    try { if (this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
                    try { this.bot.quit(); } catch (e) {}
                    this.bot = null;
                }
                this._spawn_logged = false;
                this.joined_server = false;

                if (this.running) {
                    setTimeout(() => this.reconnect(), 1000);
                }
                return;
            }

            if (!this._compass_attempted) {
                this._compass_attempted = true;
                this._compass_attempted_at = Date.now();
                if (!this.gui_opened && !this._server_full_waiting && !this._server_full_mode && !this._joinDeadlineStartedAt) {
                    this._joinDeadlineStartedAt = Date.now();
                }
            }

            // Chỉ gửi /dn nếu chưa mở được GUI và chưa xác nhận server đầy
            if (!this.gui_opened && !this._server_full_waiting && !this._server_full_mode) {
                this.sendDn(attempt === 1 ? 'chuẩn bị mở GUI compass' : `retry lần ${attempt}`);
            }

            if (this.findCompassSlot() !== -1) {
                this.clicked_axe = false;
            }

            const doClickAndScheduleNext = () => {
                this._verify_click_timer = null;
                if (isStale() || !this.bot || !this.running || this.joined_server) return;

                const ok = this.clickAxeAuto(true);
                if (!ok) {
                    if (this.bot.currentWindow) {
                        if (!this._server_full_mode) {
                            this.log("♻️ GUI không đúng hoặc chưa có axe, đóng lại để mở lại compass...", '#f5c842');
                        }
                        try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
                    }
                    scheduleNext(nextRetryDelay());
                    return;
                }

                // Đợi ngắn (700ms) để nhận phản hồi server đầy hoặc hoàn tất chuyển server
                this._verify_click_timer = setTimeout(() => {
                    this._verify_click_timer = null;
                    if (isStale() || !this.bot || !this.running || this.joined_server) return;

                    if (this.isJoinedServer()) {
                        this._verify_join_running = false;
                        this.log("🎉 THÀNH CÔNG! Đã vào server!", '#2ecc71');
                        this.sendJoined();
                        this.markJoinedServer();
                        return;
                    }

                    if (this.bot.currentWindow) {
                        try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
                    }
                    scheduleNext(nextRetryDelay());
                }, 700);
            };

            const waitGuiAndClick = (deadlineAt) => {
                this._verify_click_timer = null;
                if (isStale() || !this.bot || !this.running || this.joined_server) return;

                const win = this.bot.currentWindow;
                if (win && win.slots && win.slots[23]) {
                    this._verify_click_timer = setTimeout(doClickAndScheduleNext, 150);
                    return;
                }

                if (Date.now() >= deadlineAt) {
                    doClickAndScheduleNext();
                    return;
                }

                this._verify_click_timer = setTimeout(() => waitGuiAndClick(deadlineAt), 100);
            };

            const openCompassStep = () => {
                this._verify_click_timer = null;
                if (isStale() || !this.bot || !this.running || this.joined_server) return;
                if (!this.bot.currentWindow) {
                    if (this._server_full_mode) {
                        this.log(`🔁 [Server đầy] Retry compass lần ${attempt}...`, '#f5c842');
                    } else {
                        this.log(`🔄 Lần thử ${attempt} - Mở GUI compass...`, '#f5c842');
                    }
                    let opened = this.openCompass();
                    if (!opened) {
                        try {
                            this._compass_opened = true;
                            this.bot.activateItem();
                            opened = true;
                        } catch (e) {}
                    }
                    if (opened) {
                        this._verify_click_timer = setTimeout(() => waitGuiAndClick(Date.now() + 2500), 400);
                    } else {
                        this.log("❌ Không mở được GUI, chờ lần retry sau...", '#ff4d6d');
                        scheduleNext(nextRetryDelay());
                    }
                } else {
                    if (!this._server_full_mode) {
                        this.log(`🔄 Lần thử ${attempt} - Click axe...`, '#f5c842');
                    }
                    doClickAndScheduleNext();
                }
            };

            if (this.bot.currentWindow && (attempt > 1 || this._server_full_waiting || this._server_full_mode)) {
                try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
                this._verify_click_timer = setTimeout(openCompassStep, 250);
            } else {
                openCompassStep();
            }
        };

        this._verify_loop_timer = setTimeout(verifyLoop, firstDelay);
    }

    debugDumpWindow(window, label = '') {
        try {
            if (!window) {
                this.log(`🐞 [DEBUG${label ? ' - ' + label : ''}] Không có window nào đang mở`, '#9b59b6');
                return;
            }
            const slots = window.slots || [];
            this.log(`🐞 [DEBUG${label ? ' - ' + label : ''}] GUI "${window.title || '?'}" có ${slots.length} ô:`, '#9b59b6');

            let any = false;
            for (let i = 0; i < slots.length; i++) {
                const slot = slots[i];
                if (!slot) continue;
                any = true;
                const name = slot.name || '?';
                const display = slot.displayName || name;
                const count = slot.count != null ? slot.count : 1;
                this.log(`   ▫️ Ô ${i}: ${display} (name=${name}, x${count})`, '#9b59b6');
            }
            if (!any) {
                this.log(`   (tất cả các ô đều trống)`, '#9b59b6');
            }
        } catch (e) {
            this.log(`🐞 [DEBUG] Lỗi khi dump window: ${e}`, '#ff4d6d');
        }
    }

    debugDumpHotbar(label = '') {
        try {
            if (!this.bot || !this.bot.inventory) {
                this.log(`🐞 [DEBUG${label ? ' - ' + label : ''}] Không có inventory`, '#9b59b6');
                return;
            }
            this.log(`🐞 [DEBUG${label ? ' - ' + label : ''}] Hotbar hiện tại:`, '#9b59b6');
            for (let i = 0; i < 9; i++) {
                const slot = this.bot.inventory.slots[36 + i];
                if (!slot) {
                    this.log(`   ▫️ Hotbar ${i} (slot ${36 + i}): (trống)`, '#9b59b6');
                    continue;
                }
                const name = slot.name || '?';
                const display = slot.displayName || name;
                const count = slot.count != null ? slot.count : 1;
                this.log(`   ▫️ Hotbar ${i} (slot ${36 + i}): ${display} (name=${name}, x${count})`, '#9b59b6');
            }
        } catch (e) {
            this.log(`🐞 [DEBUG] Lỗi khi dump hotbar: ${e}`, '#ff4d6d');
        }
    }

    clickAxeAuto(force = false) {
        if (!this.bot || !this.running) return false;
        if (this.clicked_axe && !force) return false;

        try {
            const window = this.bot.currentWindow;
            if (!window) {
                if (this.isJoinedServer()) {
                    this.log("🎉 THÀNH CÔNG! Đã vào server! (GUI đã đóng)", '#2ecc71');
                    this.sendJoined();
                    this.markJoinedServer();
                    return true;
                }
                this.log("❌ Chưa mở GUI!", '#ff4d6d');
                return false;
            }

            const slots = window.slots || [];
            const slot = slots[23];

            if (slot) {
                const nameLc = (slot.name || '').toLowerCase();
                const displayLc = (slot.displayName || '').toLowerCase();
                const isAxe = nameLc.includes('axe') || displayLc.includes('axe') || displayLc.includes('rìu');

                if (!isAxe) {
                    this.log(`❌ Ô 23 không phải Diamond Axe (đang là "${slot.displayName || slot.name}")`, '#ff4d6d');
                    return false;
                }

                const display = slot.displayName || slot.name || 'item';
                const compactLog = this._server_full_mode;
                if (compactLog) {
                    this.log(`🖱️ [Server đầy] Click ô 23 (${display})`, '#f5c842');
                } else {
                    this.log(`🖱️ Click vào ô 23 (${display})`, '#f5c842');
                }

                this._server_full_waiting = false;
                this._no_compass_ticks = 0;

                const clickPromise = this.bot.simpleClick.leftMouse(23, window);
                if (clickPromise && typeof clickPromise.catch === 'function') {
                    clickPromise.catch((err) => {});
                }

                this.clicked_axe = true;
                if (!compactLog) {
                    this.log(`✅ Đã click`, '#2ecc71');
                    this.debugDumpHotbar('Ngay sau khi click');
                }

                const myEpoch = this._conn_epoch;
                setTimeout(() => {
                    if (this._conn_epoch !== myEpoch || !this.running || !this.bot || this.joined_server) return;
                    if (!compactLog) {
                        this.debugDumpHotbar('500ms sau khi click');
                    }
                    if (this.isJoinedServer()) {
                        this.log("🎉 THÀNH CÔNG! Đã vào server!", '#2ecc71');
                        this.sendJoined();
                        this.markJoinedServer();
                    }
                }, 500);

                return true;
            } else {
                this.log("❌ Ô 23 chưa có item, chờ thử lại...", '#ff4d6d');
                return false;
            }
        } catch (e) {
            this.log(`❌ Lỗi click: ${e}`, '#ff4d6d');
            return false;
        }
    }

    isJoinedServer() {
        if (!this.bot) return false;
        try {
            if (this._server_full_waiting) return false;
            // Hotbar còn compass => vẫn ở lobby
            if (this.findCompassSlot() !== -1) return false;

            const slot5 = this.bot.inventory.slots[36 + 4];
            if (slot5) return true;

            return this.clicked_axe === true;
        } catch (e) {
            return false;
        }
    }

    closeBookWindowIfAny(reason = '') {
        try {
            const window = this.bot && this.bot.currentWindow;
            if (window && !this.joined_server) {
                this.log(`📕 Phát hiện GUI sách/menu tạm thời${reason ? ' (' + reason + ')' : ''}, đóng lại: "${window.title || '?'}"`, '#f5c842');
                this.bot.closeWindow(window);
                return true;
            }
        } catch (e) {
            this.log(`⚠️ Lỗi khi đóng GUI sách: ${e}`, '#ff4d6d');
        }
        return false;
    }

    markJoinedServer() {
        if (this.joined_server) return;
        this.joined_server = true;
        this._joinDeadlineStartedAt = null;
        this._server_full_waiting = false;
        this._server_full_mode = false;
        this._compass_attempted = false;
        this._compass_attempted_at = 0;
        this._no_compass_ticks = 0;
        this._verify_join_running = false;
        this._verify_token++;
        this._clearJoinRetryTimers();
        this._initial_join_pending = false;
        this.gui_opened = true;
        this.alreadyPlayingKickCount = 0;
        this.log("✅ Đã vào server!", '#2ecc71');

        const hpNow = this.bot && typeof this.bot.health === 'number' && Number.isFinite(this.bot.health)
            ? this.bot.health
            : null;
        if (hpNow !== null && hpNow > 0) {
            this._had_positive_health_in_server = true;
        }
        this.sendVitals(true);

        if (this.checkLowHpEmergency()) return;

        if (this.lock_pitch_yaw && !this.is_dead) {
            this.startPitchYawLockLoop();
        }
        if (this.auto_eat_meat && !this.is_dead) {
            this.startAutoEatLoop();
        }
        if (this.auto_walk_enabled && !this.is_dead) {
            this.startAutoWalkLoop('vào server / reconnect');
        }
        if (this.auto_cmd_enabled && !this.is_dead) {
            this.startAutoCommandSequence('vào server / reconnect').catch(() => {});
        }
    }

    runBot() {
        const botOptions = {
            host: this.host,
            port: this.port,
            username: this.username,
            version: '1.12.2',
            auth: 'offline',
            respawn: false,
            checkTimeoutInterval: 60000,
            hideErrors: true,
            connectTimeout: 30000,
        };

        if (this.session) {
            botOptions.session = this.session.session;
        }

        if (this.proxy && this.proxy.enabled !== false && this.proxy.host && this.proxy.port) {
            const { SocksClient } = require('socks');
            const proxy = this.proxy;

            botOptions.connect = (client) => {
                SocksClient.createConnection({
                    proxy: {
                        host: proxy.host,
                        port: parseInt(proxy.port, 10),
                        type: proxy.type || 5,
                        userId: proxy.user || undefined,
                        password: proxy.pass || undefined,
                    },
                    command: 'connect',
                    destination: {
                        host: this.host,
                        port: this.port,
                    },
                }, (err, info) => {
                    if (err) {
                        this.log(`❌ Không kết nối được qua proxy: ${err.message}`, '#ff4d6d');
                        client.emit('error', err);
                        return;
                    }
                    try { info.socket.setNoDelay(true); } catch (e) {}
                    try { info.socket.setKeepAlive(true, 1000); } catch (e) {}
                    client.setSocket(info.socket);
                    client.emit('connect');
                });
            };

            this.log(`🌐 Đang kết nối qua proxy ${proxy.host}:${proxy.port}...`, '#f5c842');
        }

        this.log("🔌 Đang kết nối tới server...", '#f5c842');
        this.touchActivity();

        try {
            this.bot = mineflayer.createBot(botOptions);
            this.connect_started_at = Date.now();
            this.login_reached = false;
            this._last_dn_at = 0;

            // Bảo vệ cấp gói tin: 100% CHẶN mọi gói tin hồi sinh tự động (client_command action 0),
            // chỉ cho phép đi qua khi người dùng tự bấm nút RESPAWN bằng tay.
            if (this.bot._client && typeof this.bot._client.write === 'function') {
                const origWrite = this.bot._client.write.bind(this.bot._client);
                this.bot._client.write = (packetName, params) => {
                    if (
                        packetName === 'client_command' &&
                        params &&
                        (params.actionId === 0 || params.action === 0 || params.payload === 0) &&
                        !this._allow_manual_respawn
                    ) {
                        this.log('🛡️ [Anti-Auto-Respawn] Đã chặn gói tin tự hồi sinh! Phải bấm RESPAWN bằng tay.', '#ff4d6d');
                        return;
                    }
                    return origWrite(packetName, params);
                };
            }
            if (typeof this.bot.respawn === 'function') {
                const origBotRespawn = this.bot.respawn.bind(this.bot);
                this.bot.respawn = () => {
                    if (!this._allow_manual_respawn) {
                        this.log('🛡️ [Anti-Auto-Respawn] Đã chặn bot.respawn() tự động! Phải hồi sinh bằng tay.', '#ff4d6d');
                        return;
                    }
                    return origBotRespawn();
                };
            }

            this.startHotbarMonitor();

            this.bot.loadPlugin(pathfinder);
            this.bot.once('spawn', () => {
                if (!this.bot) return;
                try {
                    const movements = new Movements(this.bot);
                    movements.canDig = false;
                    movements.allow1by1towers = false;
                    movements.allowParkour = false;
                    movements.allowSprinting = false;
                    this.bot.pathfinder.setMovements(movements);
                    this.log('✅ Pathfinder đã sẵn sàng', '#2ecc71');
                } catch (e) {
                    this.log(`⚠️ Lỗi khởi tạo pathfinder: ${e}`, '#f5c842');
                }
            });

            this.bot.on('login', () => {
                this.login_reached = true;
                this.touchActivity();
                this.log("✅ Login thành công", '#2ecc71');

                try {
                    if (this.bot.currentWindow) {
                        this.log(`📕 Có GUI đang mở lúc login ("${this.bot.currentWindow.title || '?'}"), đóng lại...`, '#f5c842');
                        this.bot.closeWindow(this.bot.currentWindow);
                    }
                } catch (e) {}

                this.sendDn('login');
            });

            this.bot.on('physicTick', () => {
                this.touchActivity();
                this._tossWatchdogTick();
            });

            this.bot.on('health', () => {
                this.onHealthUpdated();
            });

            this.bot.on('forcedMove', () => {
                this.onBotForcedMove();
            });

            this.bot.on('death', () => {
                if (this.checkLowHpEmergency()) return;
                this._onBotDeath();
            });

            this.bot.on('spawn', () => {
                if (this._spawn_logged) {
                    // Spawn lại (đổi world / về lobby / hồi sinh): check trạng thái sống & hotbar
                    if (this.is_dead && this.bot && typeof this.bot.health === 'number' && this.bot.health > 0) {
                        this.is_dead = false;
                        this.log('💚 Bot đã hồi sinh thành công!', '#2ecc71');
                        this.sendVitals(true);
                        if (this.joined_server && this.lock_pitch_yaw) {
                            this.startPitchYawLockLoop();
                        }
                        if (this.joined_server && this.auto_eat_meat) {
                            this.startAutoEatLoop();
                        }
                        if (this.joined_server && this.auto_walk_enabled) {
                            this.startAutoWalkLoop('sau khi hồi sinh');
                        }
                        if (this.joined_server && this.auto_cmd_enabled) {
                            this.startAutoCommandSequence('sau khi hồi sinh').catch(() => {});
                        }
                    }
                    this._no_compass_ticks = 0;
                    setTimeout(() => this.hotbarTick('spawn lại'), 1500);
                    return;
                }
                if (!this._spawn_logged) {
                    this._spawn_logged = true;
                    this._spawn_at = Date.now();
                    this.joined_server = false;
                    this.touchActivity();

                    this.fetchPublicIp().then((ip) => {
                        if (ip) this.sendIP(ip);
                    });

                    this.log(`🌍 Đã spawn vào server`, '#2ecc71');
                    this.sendStatus();
                    this.checkHeldItem();
                    this.logTargetItemDebugName();

                    try {
                        if (this.bot && this.bot.inventory && !this._inventory_listener_attached) {
                            this._inventory_listener_attached = true;
                            this.bot.inventory.on('updateSlot', (slot) => {
                                if (this.joined_server) {
                                    this.onInventorySlotChanged(slot);
                                    return;
                                }
                                if (slot !== 40) return;

                                const s = this.bot.inventory.slots[40];
                                const nm = s ? (s.displayName || s.name) : '(trống)';
                                const nameLc = s ? (s.name || '').toLowerCase() : '';
                                const displayLc = s ? (s.displayName || '').toLowerCase() : '';
                                this.log(`🐞 [DEBUG] Slot 40 (hotbar 4) đổi thành: ${nm}`, '#9b59b6');

                                const isBook = nameLc.includes('book') || displayLc.includes('sách') || displayLc.includes('sổ');
                                if (isBook) {
                                    this.closeBookWindowIfAny('slot 40 = sách');
                                }
                            });
                        }
                    } catch (e) {
                        this.log(`⚠️ Không gắn được listener hotbar: ${e}`, '#f5c842');
                    }

                    setTimeout(() => this.waitForCompassAndOpen(), 1000);
                }
            });

            this.bot.on('respawn', () => {
                setTimeout(() => this.hotbarTick('respawn'), 1500);
            });

            this.bot.on('kicked', (reason) => {
                if (this._emergency_stopping) return;
                try { if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
                this._onDisconnectedCleanup();

                let reasonStr;
                if (typeof reason === 'string') {
                    let parsedOk = false;
                    try {
                        const parsedJson = JSON.parse(reason);
                        const plain = BotInstance.chatJsonToPlainText(parsedJson);
                        if (plain) {
                            reasonStr = plain;
                            parsedOk = true;
                        }
                    } catch (e) { }
                    if (!parsedOk) reasonStr = reason;
                } else if (reason && typeof reason === 'object') {
                    const plain = BotInstance.chatJsonToPlainText(reason);
                    reasonStr = plain || String(reason);
                } else {
                    reasonStr = String(reason);
                }
                this.log(`⛔ Bị kick: ${reasonStr}`, '#ff4d6d');
                this._spawn_logged = false;
                this.joined_server = false;

                if (this.running) {
                    const isAlreadyPlaying = /đang chơi|already.*(playing|online|logged)/i.test(reasonStr);

                    if (isAlreadyPlaying) {
                        this.alreadyPlayingKickCount++;
                        this.log(`⚠️ Bị kick vì kẹt session ("${reasonStr}") → Tự kill node.exe để khởi động lại...`, '#ff4d6d');
                        this.showManualRestartHint('Kẹt session trên server');
                        return;
                    } else {
                        this.alreadyPlayingKickCount = 0;
                        // ⭐ Dùng reconnect() với backoff/hard-reset thay vì setTimeout cố định 1s,
                        // để chuỗi kick liên tiếp (không phải "đang chơi") cũng được bảo vệ khỏi loop vô hạn.
                        this.reconnect();
                    }
                }
            });

            this.bot.on('end', () => {
                if (this._emergency_stopping) return;
                try { if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
                this._onDisconnectedCleanup();

                const elapsed = (Date.now() - this.connect_started_at) / 1000;
                this.log(`🔴 Mất kết nối (sau ${elapsed.toFixed(1)}s)`, '#ff4d6d');
                this._spawn_logged = false;
                this.joined_server = false;
                if (this.running) {
                    // ⭐ FIX RECONNECT-LOOP-VÔ-HẠN: trước đây chờ đúng 1 khoảng cố định (10s)
                    // rồi login lại ngay, bất kể đã thất bại bao nhiêu lần liên tiếp. Giờ dùng
                    // reconnect() có backoff tăng dần + tự hardReset() nếu thất bại quá nhiều
                    // lần liên tiếp, tự động làm đúng việc "Dừng rồi Chạy lại" thủ công.
                    this.reconnect();
                }
            });

            this.bot.on('error', (err) => {
                if (this._emergency_stopping) return;
                try { if (this.bot && this.bot.pathfinder) this.bot.pathfinder.setGoal(null); } catch (e) {}
                this._onDisconnectedCleanup();

                const errStr = String(err);
                this.log(`❌ Lỗi: ${errStr.substring(0, 100)}`, '#ff4d6d');

                if (this.running) {
                    // ⭐ Tương tự 'end': dùng reconnect() có backoff + tự hardReset() thay vì
                    // setTimeout cố định 10s, để tránh loop vô hạn khi lỗi lặp lại liên tục.
                    this.reconnect();
                }
            });

            this.bot.on('message', (msg) => {
                this.touchActivity();

                // Server nhắc đăng nhập hoặc báo server đầy -> xử lý khi chưa vào server hoặc hotbar còn compass
                try {
                    const rawPlain = (msg && typeof msg.toString === 'function') ? msg.toString() : '';
                    let plain = rawPlain.replace(/§[0-9a-fk-or]/gi, '').trim();
                    if (!plain && msg && msg.json) {
                        plain = BotInstance.chatJsonToPlainText(msg.json).replace(/§[0-9a-fk-or]/gi, '').trim();
                    }

                    if (plain && (!this.joined_server || this.findCompassSlot() !== -1)) {
                        if (/\/dn\b|\/login\b|đăng nhập|dang nhap/i.test(plain)) {
                            this.sendDn('server yêu cầu đăng nhập', 15000);
                        }

                        if (/(?:hiện\s+)?máy chủ\s+(?:này\s+)?(?:đã\s+)?(?:bị\s+)?đầy|(?:this\s+)?server\s+is\s+(?:currently\s+)?full|chỉ thành viên có rank.*ưu tiên truy cập/i.test(plain)) {
                            const wasFullMode = this._server_full_mode;
                            this._server_full_mode = true;
                            this._server_full_waiting = true;
                            this._joinDeadlineStartedAt = null;
                            this.clicked_axe = false;
                            this._no_compass_ticks = 0;

                            if (!wasFullMode) {
                                this.log(`🔥 Máy chủ đang đầy - giữ nguyên kết nối ở lobby, chuyển sang retry compass liên tục (nghỉ ${this.SERVER_FULL_RETRY_MS}ms/lần, không tự disconnect).`, '#f5c842');
                            }

                            if (this.bot && this.bot.currentWindow && !this.joined_server) {
                                const myEpoch = this._conn_epoch;
                                if (this._server_full_close_timer) clearTimeout(this._server_full_close_timer);
                                this._server_full_close_timer = setTimeout(() => {
                                    this._server_full_close_timer = null;
                                    if (this._conn_epoch !== myEpoch || !this.running || !this.bot || this.joined_server) return;
                                    if (this.bot.currentWindow) {
                                        try { this.bot.closeWindow(this.bot.currentWindow); } catch (e) {}
                                    }
                                }, 250);
                            }

                            if (!this._verify_join_running && !this.joined_server) {
                                this.verifyJoinViaAxe();
                            }
                        }
                    }
                } catch (e) {}

                try {
                    let fullMessage = '';

                    if (msg && msg.json) {
                        fullMessage = BotInstance.chatJsonToPlainText(msg.json);
                    }

                    if (!fullMessage) {
                        fullMessage = msg.toString();
                    }

                    if (!fullMessage || fullMessage.trim().length === 0) return;
                    if (fullMessage.includes('[object Object]')) return;
                    if (fullMessage.startsWith('/')) return;
                    if (fullMessage.length > 500) return;

                    const strippedForFilter = fullMessage.replace(/§[0-9a-fk-or]/g, '').trim();
                    if (/^\*\*.+\*\*$/.test(strippedForFilter)) return;

                    process.stdout.write(JSON.stringify({
                        type: 'log',
                        msg: fullMessage
                    }) + '\n');

                } catch (e) {}
            });

            this.bot.on('windowOpen', (window) => {
                if (!window || this.joined_server) return;
                this.clearGuiOpenTimeout();
                if (!this._server_full_mode) {
                    this.log(`📂 GUI MỞ: "${window.title || '?'}"`, '#4a9eff');
                    this.debugDumpWindow(window, 'GUI vừa mở');
                }

                const title = (window.title || '').toLowerCase();
                if (title.includes('book') || title.includes('sách')) {
                    this.closeBookWindowIfAny('GUI sách');
                    return;
                }

                this.gui_opened = true;
                this._joinDeadlineStartedAt = null;

                if (!this._verify_join_running) {
                    this.verifyJoinViaAxe();
                }
            });

            this.log("✅ Bot đang chạy...", '#2ecc71');

        } catch (e) {
            this.log(`❌ Lỗi tạo bot: ${e}`, '#ff4d6d');
            if (this.running) {
                this.reconnect();
            }
        }
    }

    checkHeldItem() {
        if (!this.bot || !this.running) return;
        setTimeout(() => {
            if (!this.bot || !this.running) return;
            try {
                const held = this.bot.heldItem;
                if (held) {
                    const name = held.displayName || held.name || 'Unknown';
                    this.sendItem(name);
                    this.log(`🎒 ${name}`, '#f5c842');
                }
            } catch (e) {}
        }, 1000);
    }

    sleep(ms) {
        return new Promise((resolve) => setTimeout(resolve, ms));
    }

    normalizeItemId(id) {
        if (!id) return '';
        return String(id).trim().toLowerCase().replace(/^minecraft:/, '');
    }

    isNumericItemId(id) {
        return /^\d+$/.test(String(id || '').trim());
    }

    parseTargetItemId(raw) {
        const str = String(raw || '').trim();
        const m = str.match(/^(\d+)\s*:\s*(\d+)$/);
        if (m) {
            return { id: parseInt(m[1], 10), metadata: parseInt(m[2], 10) };
        }
        if (this.isNumericItemId(str)) {
            return { id: parseInt(str, 10), metadata: null };
        }
        return null;
    }

    isTargetItem(item) {
        if (!item) return false;
        const raw = String(this.target_item_id || '').trim();
        if (!raw) return false;

        const parsed = this.parseTargetItemId(raw);
        if (parsed) {
            if (item.type !== parsed.id) return false;
            if (parsed.metadata !== null) {
                const itemMeta = item.metadata != null ? item.metadata : 0;
                return itemMeta === parsed.metadata;
            }
            return true;
        }

        const target = this.normalizeItemId(raw);
        const nm = String(item.name || '').toLowerCase();
        return nm === target;
    }

    isInventoryFull() {
        if (!this.bot || !this.bot.inventory) return false;
        try {
            let filled = 0;
            for (let i = 9; i <= 44; i++) {
                if (this.bot.inventory.slots[i]) filled++;
            }
            return filled >= 36;
        } catch (e) {
            return false;
        }
    }

    _tossWatchdogTick() {
        if (!this.only_pickup_target || !this.joined_server || !this.running || !this.bot) return;
        const now = Date.now();

        if (this._toss_watchdog_last && now - this._toss_watchdog_last < 20) return;
        this._toss_watchdog_last = now;
        this.tossNonTargetItems();
    }

    onInventorySlotChanged(slot) {
        if (!this.bot || !this.running || this.is_dead || this._emergency_stopping) return;

        if (slot !== undefined && slot !== null && !(slot >= 9 && slot <= 44)) return;

        if (this.auto_eat_meat && this.joined_server && this._needsToEat()) {
            const changedItem = (slot !== undefined && slot !== null && this.bot.inventory)
                ? this.bot.inventory.slots[slot]
                : null;
            if (isMeatItem(changedItem)) {
                this.runAutoEatCycle().catch(() => {});
            }
        }

        if (this._pickup_filter_timer) clearTimeout(this._pickup_filter_timer);
        this._pickup_filter_timer = setTimeout(() => {
            this._pickup_filter_timer = null;
            this.tossNonTargetItems();
        }, 5);
    }

    async tossNonTargetItems() {
        if (!this.only_pickup_target) return;
        if (!this.bot || !this.bot.inventory || this.is_dead || this._emergency_stopping) return;
        if (!String(this.target_item_id || '').trim()) return;
        if (this._toss_non_target_in_progress) {
            this._toss_non_target_rerun = true;
            return;
        }

        if (this.bot.currentWindow || this._eating_in_progress) {
            this._toss_non_target_rerun = true;
            if (!this._toss_defer_retry_timer) {
                this._toss_defer_retry_timer = setTimeout(() => {
                    this._toss_defer_retry_timer = null;
                    this.tossNonTargetItems();
                }, 300);
            }
            return;
        }

        this._toss_non_target_in_progress = true;

        try {
            do {
                this._toss_non_target_rerun = false;

                if (this.bot.currentWindow || this._eating_in_progress || this.is_dead || this._emergency_stopping) {
                    this._toss_non_target_rerun = true;
                    break;
                }
                let items = [];
                try {
                    items = this.bot.inventory.items().filter((it) => {
                        if (!it) return false;
                        if (this.isTargetItem(it)) return false;
                        // Đang bật Auto Ăn thịt -> KHÔNG vứt thịt trong 36 ô
                        if (this.auto_eat_meat && isMeatItem(it)) return false;
                        return true;
                    });
                } catch (e) { items = []; }

                for (const item of items) {
                    if (!this.only_pickup_target || !this.running || !this.bot || this.is_dead || this._emergency_stopping) break;
                    if (this.bot.currentWindow || this._eating_in_progress) {
                        this._toss_non_target_rerun = true;
                        break;
                    }

                    let currentItem = null;
                    try { currentItem = this.bot.inventory.slots[item.slot]; } catch (e) { currentItem = null; }
                    if (!currentItem) continue;
                    if (this.isTargetItem(currentItem)) continue;
                    if (this.auto_eat_meat && isMeatItem(currentItem)) continue;
                    if (currentItem.type !== item.type) continue;

                    try {
                        const itemLabel = `${currentItem.displayName || currentItem.name} x${currentItem.count}`;

                        await this.bot.clickWindow(currentItem.slot, 0, 0);
                        await this.bot.clickWindow(-999, 0, 0);

                        let attempts = 0;
                        while (this.bot.inventory && this.bot.inventory.cursorItem && attempts < 3) {
                            this.log(`🔄 Đang có item trên tay (${this.bot.inventory.cursorItem.displayName || '?'}), thả nốt...`, '#f5c842');
                            await this.bot.clickWindow(-999, 0, 0);
                            attempts++;
                            await this.sleep(50);
                        }

                        this.log(`🗑️ Q: ${itemLabel}`, '#f5c842');
                    } catch (e) {
                        this.log(`⚠️ Lỗi khi Q item: ${e && e.message ? e.message : e}`, '#f5c842');
                        try {
                            if (this.bot.currentWindow) {
                                this.bot.closeWindow(this.bot.currentWindow);
                            }
                        } catch (e2) {}
                    }

                    await this.sleep(10);
                }
            } while (this._toss_non_target_rerun && this.only_pickup_target && this.running && this.bot);
        } finally {
            this._toss_non_target_in_progress = false;
        }
    }
}

process.on('message', (msg) => {
    const { type, username, password, session, host, port, data, settings } = msg;

    if (type === 'init') {
        botInstance = new BotInstance(username, password, session, host, port, settings || {});
        botInstance.start();
    }

    if (type === 'stop') {
        if (botInstance) {
            botInstance.stop();
        }
    }

    if (type === 'chat') {
        if (botInstance) {
            botInstance.chat(data.msg);
        }
    }

    if (type === 'move') {
        if (botInstance) {
            botInstance.move(data.direction);
        }
    }

    if (type === 'respawn') {
        if (botInstance) {
            botInstance.respawn();
        }
    }

    if (type === 'update_settings') {
        if (botInstance) {
            botInstance.updateSettings(data);
        }
    }

    if (type === 'debug_goto') {
        if (botInstance) {
            botInstance.debugGoto();
        }
    }

    if (type === 'reset_goto') {
        if (botInstance) {
            botInstance.resetGotoState();
        }
    }

    if (type === 'right_click') {
        if (botInstance) {
            botInstance.rightClickInteract().catch((e) => {
                botInstance.log(`❌ 🖱️ [CHUỘT PHẢI] Lỗi: ${e && e.message ? e.message : e}`, '#ff4d6d');
            });
        }
    }
});

process.on('SIGINT', () => {
    if (botInstance) {
        botInstance.stop();
    }
    process.exit(0);
});

process.on('SIGTERM', () => {
    if (botInstance) {
        botInstance.stop();
    }
    process.exit(0);
});