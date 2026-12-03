/**
 * 桥接层核心 —— 设备生命周期 + HID 协议编排。
 *
 * 平移自上游 src/main/index.js（IPC handlers、EXEC/READ 分发表、托盘状态机）
 * 与 src/main/hid.js（两轮打开重试、断连分发）。差异只有两点：
 *  - HID 读写走 Tauri invoke（Rust hidapi），字节布局完全一致
 *  - 主进程推送（webContents.send）改为本地订阅（本模块就运行在主窗口里）
 */

import * as P from '../shared/protocol.js';
import * as i18n from '../shared/i18n.js';
import { linkAction, openOrder, deviceAnswered } from '../shared/link.js';
import { createSteadyBattery, parseBatteryMemory } from '../shared/battery.js';

const { invoke } = window.__TAURI__.core;
const { listen } = window.__TAURI__.event;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ── 全局状态（对应上游 main/index.js 顶部）─────────────────
let device = null; // 当前设备（Rust 持有真实句柄）：{ path, productId, product, isWireless }
let deviceInfo = null; // 0x8F 型号信息（parseModelInfo 结果）
let batteryLevel = null; // 最近一次读到的电量（托盘显示）
let batteryCharging = false;
let batteryReported = false; // 这条连接上收到过设备的电量上报（收到之前，手里的电量只能算「上一次的读数」）
let lastPushDpi = null; // 上一次推送的 DPI 索引（检测鼠标 DPI 键切换）
let lastPushProfile = null; // 上一次推送的配置序号（检测鼠标上的配置切换键）
let writing = false; // 写操作进行中（电量轮询跳过，避免打断 apply/宏上传序列）
let batteryTimer = null;

// ── 连接跟随（见 shared/link.js）：进了软件自动连接，鼠标在接收器和线缆之间移动时连接跟着换 ──
let wanted = true; // 想要连接。启动时就是 true：自动连，没连上时设备出现也自动连；用户点「断开」后为 false，点「连接」再变回 true
let linkLost = false; // 连着的接口消失了（hid://error），要重新找一条能接的
let linkGen = 0; // 用户每点一次断开就 +1：让已经在途的切换作废
let reconcileTimer = null;
let reconciling = null; // 正在进行的这一次对连接
let rerun = false; // 对连接期间又来了变化：做完再来一次
let pendingReconcile = false; // 正在往鼠标里写时来了变化，写完再对一次
let retries = 0; // 换不过去时的重试次数（接口刚冒出来时可能还打不开）
const RETRY_DELAYS = [600, 1500, 4000];
const steadyBattery = createSteadyBattery(); // 有线时的电量抖动

// 本地订阅（替代 webContents.send）
const subs = { battery: [], profile: [], disconnected: [], status: [], deviceChanged: [], arrived: [] };
const emitSub = (name, arg) => {
  for (const cb of subs[name]) {
    try {
      cb(arg);
    } catch (_) {
      /* 回调异常不影响其它监听者 */
    }
  }
};

// ── 枚举缓存（TTL 10s；保留上游两轮重试的结构）──────────────
let deviceCache = null;
let cacheAt = 0;
let enumeratePromise = null;
const CACHE_TTL_MS = 10000;

function invalidateCache() {
  deviceCache = null;
  cacheAt = 0;
  enumeratePromise = null;
}

async function listDevicesAsync(force = false) {
  if (force) invalidateCache();
  if (deviceCache && Date.now() - cacheAt < CACHE_TTL_MS) return deviceCache;
  if (enumeratePromise) return enumeratePromise;
  enumeratePromise = invoke('hid_list')
    .then((list) => {
      deviceCache = list;
      cacheAt = Date.now();
      enumeratePromise = null;
      return list;
    })
    .catch((e) => {
      enumeratePromise = null;
      throw e;
    });
  return enumeratePromise;
}

// ── 设备操作原语（对应上游 MouseDevice 的三个方法）──────────
function devOps() {
  return {
    /** 发送 Feature Report（8 字节数据区 + reportId=9） */
    sendFeatureReport: (data) => invoke('hid_send_feature', { bytes: [P.REPORT_ID, ...data] }),
    /** 读取 Feature Report（返回已剥离 reportId 的数据区） */
    getFeatureReport: async (len = P.REPORT_DATA_LEN) => {
      const raw = await invoke('hid_get_feature', { len });
      return new Uint8Array(raw).slice(1);
    },
    /** 发送 Output Report（宏分块上传等） */
    sendReport: (data) => invoke('hid_write_output', { bytes: [P.REPORT_ID, ...data] }),
  };
}

// ── HID 串行队列（上游 withIo：feature 读写共用通道，并发会互相顶掉响应）──
let ioQueue = Promise.resolve();
function withIo(fn) {
  const run = ioQueue.then(fn, fn); // 前一次失败也要继续，否则队列会永久卡死
  ioQueue = run.then(
    () => {},
    () => {},
  );
  return run;
}

/** node-hid / hidapi 在设备拔出时的错误特征 */
function isDeviceGoneError(e) {
  const m = String((e && e.message) || e || '');
  return /hid_read_timeout|GetOverlappedResult|0x0000048F|0x48F|not connected|device not found|cannot open device|0x00000002|HidD_|IO 线程已退出|Windows error/i.test(m);
}

async function withDevice(fn) {
  if (!device) throw new Error('设备未连接，请先连接鼠标');
  return withIo(async () => {
    if (!device) throw new Error('设备未连接，请先连接鼠标');
    try {
      return await fn(devOps());
    } catch (e) {
      if (isDeviceGoneError(e)) {
        handleDeviceGone(e);
        throw new Error('鼠标已断开（被拔出或接收器掉线），请重新连接');
      }
      throw e;
    }
  });
}

/** 设备拔出/掉线：丢掉当前连接；之后由 reconcile 看剩下的接口里还有没有能接的 */
function handleDeviceGone(err, fromPath) {
  if (!device) return; // 已处理过，避免重复
  // 旧连接的迟到错误不能误伤新连接（Rust 事件带 path）
  if (fromPath && fromPath !== device.path) return;
  console.warn('[hid] 设备已断开:', String((err && err.message) || err || ''));
  forgetDevice();
  linkLost = true;
  scheduleReconcile(400); // 给系统一点时间把接口列表更新干净
}

/** 丢掉当前连接的状态（设备可能还在，只是要换一条路连） */
function forgetDevice() {
  device = null;
  deviceInfo = null;
  lastPushDpi = null;
  lastPushProfile = null;
  invalidateCache(); // 重新插上后接口路径可能变化
  invoke('hid_close').catch(() => {}); // 清掉 Rust 侧残余状态（IO 线程可能已退出）
  resetQuickStatus();
  updateTrayBattery(null);
}

/** 写序列结束。期间来了设备变化（鼠标插线 / 拔线）没有处理，现在再对一次连接 */
function endWrite() {
  writing = false;
  if (pendingReconcile) {
    pendingReconcile = false;
    scheduleReconcile(0);
  }
}

// ── 操作分发表：action → 命令构造器（上游原样平移）──────────
const EXEC_ACTIONS = {
  // 非 8K 接收器/有线时 2000Hz+ 会被硬件钳制为 1000Hz（实机验证），提前在应用层钳制
  setRate: (hz) => P.buildSetRate(P.clampRate(hz, deviceInfo ? deviceInfo.is8KReceiver : null)),
  setDpi: (index, dpi, flag, color) => P.buildSetResolution(index, P.dpiToHw(dpi), flag || 0, color),
  setDpiLevel: (levels, curIndex) => P.buildSetDpiLevel(levels, curIndex),
  // PAW3950 的 LOD 需按官方 apply 流程做 UI→硬件码旋转（0→2, 1→0, 2→1）
  setLod: (hw) => P.buildSetLod(P.lodToHw(hw, deviceInfo ? deviceInfo.sensor : null)),
  setRipple: (on) => P.buildSetRipple(on),
  setAngleSnap: (on) => P.buildSetAngleSnap(on),
  setMotionSync: (on) => P.buildSetMotionSync(on),
  setSensorMode: (mode) => P.buildSetSensorMode(mode),
  setDebounce: (t) => P.buildSetDebounce(t),
  setFireKey: (loop, interval) => P.buildSetFireKey(loop, interval),
  setSleepTime: (t) => P.buildSetSleepTime(t),
  setKey: (index, keyType, keyValue) => {
    let code;
    switch (keyType) {
      case 'mouse':
        code = P.encodeMouseKey(keyValue);
        break;
      case 'keyboard': {
        const hidCode = P.HID_KEY_CODES[keyValue];
        if (hidCode == null) throw new Error(`未知键盘键: ${keyValue}`);
        code = P.encodeKeyboardKey(hidCode, 0);
        break;
      }
      case 'media':
        code = P.encodeMediaKey(keyValue);
        break;
      case 'macro':
        code = P.encodeMacroKey(parseInt(keyValue, 10));
        break;
      default:
        throw new Error(`未知按键类型: ${keyType}`);
    }
    return P.buildSetKey(index, code);
  },
  // 原样写回 32 位键码（读设备时反解不出来的自定义键）
  setKeyRaw: (index, code32) => P.buildSetKey(index, code32 >>> 0),
  setProfile: (index) => P.buildSetProfile(index),
  setReceiverLed: (mode) => P.buildSetReceiverLed(mode),
};

// ── 读取分发表：readType → { builder, parse }（上游原样平移）──
const READ_ACTIONS = {
  rate: {
    build: () => P.buildReadRate(),
    parse: (buf) => {
      const entry = P.RATE_TABLE.find((r) => r.code === buf[1]);
      return entry ? entry.hz : null;
    },
  },
  resolution: {
    build: (slot) => P.buildReadResolution(slot),
    parse: (buf) => ({
      dpi: P.hwToDpi(buf[2] | (buf[3] << 8)),
      color: P.bytesToColor(buf),
    }),
  },
  dpiLevel: {
    build: () => P.buildReadDpiLevel(),
    parse: (buf) => ({ levels: buf[1], current: buf[2] }),
  },
  sensor: {
    build: (sub) => P.buildReadSensor(sub),
    parse: (buf) => buf[2],
  },
  misc: {
    build: (sub) => P.buildReadMisc(sub),
    parse: (buf, sub) => {
      if (sub === 2) return { loops: buf[2], interval: buf[3] };
      if (sub === 3) return buf[2] | (buf[3] << 8);
      return buf[2];
    },
  },
  receiverLed: {
    build: () => P.buildReadReceiverLed(),
    parse: (buf) => buf[1],
  },
  // 0x86,9：当前配置序号在 buf[2]
  profileIndex: {
    build: () => P.buildReadKey(9),
    parse: (buf) => buf[2],
  },
  modelInfo: {
    build: () => P.buildReadModelInfo(),
    parse: (buf) => {
      const info = P.parseModelInfo(buf, device ? device.isWireless : false);
      if (!info) throw new Error('型号信息解析失败');
      return info;
    },
  },
  battery: {
    build: () => P.buildReadBattery(),
    parse: (buf) => {
      const raw = buf[1];
      return raw > 100 ? raw - 128 : raw;
    },
  },
  key: {
    build: (index) => P.buildReadKey(index),
    parse: (buf) => (buf[5] << 24) | (buf[4] << 16) | (buf[3] << 8) | buf[2],
  },
  matchInfo: {
    build: () => P.buildReadMatchInfo(),
    parse: (buf) => ({ online: buf[6] === 1 }),
  },
};

// ── 读取序列（上游时序原样保留）────────────────────────────
async function readBatteryValue() {
  if (!device) return null;
  const dev = devOps();
  await dev.sendFeatureReport(P.buildReadBattery());
  await sleep(50);
  const buf = await dev.getFeatureReport(P.REPORT_DATA_LEN);
  if (buf[0] !== 0x89) return null;
  const raw = buf[1];
  const charging = raw > 100;
  const level = charging ? raw - 128 : raw;
  if (level < 0 || level > 100) return null;
  // 设备休眠时可能回显 0x89 但数据区全 0 —— 真实电量 0% 已关机，视为无效读取
  if (level === 0) return null;
  return { level, charging };
}

/**
 * 读一次电量并给人看。有线上报每 3 秒一次，读数在相邻两个值之间抖动（接近满电时 96 / 97），
 * 经过 steadyBattery 压一下；无线时原样返回
 */
async function readBattery() {
  const val = await readBatteryValue();
  if (!val || !device || device.isWireless) return val;
  return { level: steadyBattery.push(val.level), charging: val.charging };
}

async function readDeviceInfo() {
  if (!device) return null;
  try {
    const dev = devOps();
    await dev.sendFeatureReport(P.buildReadModelInfo());
    await sleep(50);
    const buf = await dev.getFeatureReport(P.REPORT_DATA_LEN);
    return P.parseModelInfo(buf, device.isWireless);
  } catch (_) {
    return null;
  }
}

/** 一次读出整套配置（连接时对齐 UI；单项失败置 null 不影响整体） */
async function readConfigSnapshot() {
  const dev = devOps();
  const read = async (bytes, wait = 45) => {
    await dev.sendFeatureReport(bytes);
    await sleep(wait);
    return dev.getFeatureReport(P.REPORT_DATA_LEN);
  };
  const opt = async (bytes, fn, wait) => {
    try {
      const buf = await read(bytes, wait);
      return buf[0] === bytes[0] ? fn(buf) : null;
    } catch (_) {
      return null;
    }
  };

  const sensor = deviceInfo ? deviceInfo.sensor : null;
  const snap = {
    profileIndex: null,
    levels: null,
    current: null,
    slots: [],
    rate: null,
    lod: null,
    ripple: null,
    angleSnap: null,
    motionSync: null,
    sensorMode: null,
    debounce: null,
    sleepTime: null,
    buttons: [],
    receiverLed: null,
  };

  snap.profileIndex = await opt(P.buildReadKey(9), (b) => b[2]);

  const dpiLevel = await opt(P.buildReadDpiLevel(), (b) => ({ levels: b[1], current: b[2] }));
  if (dpiLevel) {
    snap.levels = Math.min(Math.max(dpiLevel.levels, 1), 6);
    snap.current = Math.min(Math.max(dpiLevel.current, 0), snap.levels - 1);
  }
  // 档位数读不到时按 6 档探一遍（0x82 对任意 slot 都会回值）
  for (let i = 0; i < (snap.levels || 6); i++) {
    const slot = await opt(P.buildReadResolution(i), (b) => ({
      dpi: P.hwToDpi(b[2] | (b[3] << 8)),
      color: P.bytesToColor(b),
    }));
    if (slot) snap.slots.push(slot);
  }

  snap.rate = await opt(P.buildReadRate(), (b) => {
    const entry = P.RATE_TABLE.find((r) => r.code === b[1]);
    return entry ? entry.hz : null;
  });
  const lodHw = await opt(P.buildReadSensor(1), (b) => b[2]);
  snap.lod = lodHw == null ? null : P.lodFromHw(lodHw, sensor);
  snap.ripple = await opt(P.buildReadSensor(2), (b) => b[2] === 1);
  snap.angleSnap = await opt(P.buildReadSensor(3), (b) => b[2] === 1);
  snap.motionSync = await opt(P.buildReadSensor(4), (b) => b[2] === 1);
  snap.sensorMode = await opt(P.buildReadSensor(5), (b) => b[2]);
  snap.debounce = await opt(P.buildReadMisc(1), (b) => b[2]);
  snap.sleepTime = await opt(P.buildReadMisc(3), (b) => P.nearestSleepStep(b[2] | (b[3] << 8)));

  for (let i = 0; i < 6; i++) {
    const code = await opt(P.buildReadKey(i), (b) => ((b[5] << 24) | (b[4] << 16) | (b[3] << 8) | b[2]) >>> 0);
    if (code != null) snap.buttons.push(code);
  }

  if (deviceInfo && deviceInfo.is8KReceiver) {
    snap.receiverLed = await opt(P.buildReadReceiverLed(), (b) => b[1]);
  }
  return snap;
}

function deviceState() {
  return device
    ? {
        opened: true,
        productId: device.productId,
        isWireless: device.isWireless,
        path: device.path,
        modelInfo: deviceInfo,
      }
    : { opened: false };
}

function getConstants() {
  return {
    rateTable: P.RATE_TABLE,
    lodTable: P.LOD_TABLE,
    ledModeTable: P.LED_MODE_TABLE,
    sleepSteps: P.SLEEP_STEPS,
    profileCount: P.PROFILE_COUNT,
    mouseKeys: Object.keys(P.MOUSE_KEYS),
    mediaKeys: Object.keys(P.MEDIA_KEYS),
    mouseKeyCodes: P.MOUSE_KEYS,
    mediaKeyCodes: P.MEDIA_KEYS,
    modifiers: P.MODIFIERS,
    hidKeyCodes: P.HID_KEY_CODES,
    keyMatrix: P.KEY_MATRIX,
    sensors: {
      PAW3395: { id: P.SENSOR.PAW3395, maxDpi: P.maxDpiForSensor(P.SENSOR.PAW3395) },
      PAW3950: { id: P.SENSOR.PAW3950, maxDpi: P.maxDpiForSensor(P.SENSOR.PAW3950) },
    },
    dpiStep: 50,
    dpiMin: 50,
  };
}

// ── 设备打开（两轮重试：缓存倒序 Col02 优先 → 强制重新枚举）──
async function attemptOpen(list) {
  let lastErr = null;
  for (const d of list) {
    try {
      const entry = await invoke('hid_open', { path: d.path });
      return { entry, err: null };
    } catch (e) {
      lastErr = e;
    }
  }
  return { entry: null, err: lastErr };
}

/**
 * pathArg：不传 = 自动挑（枚举靠后的先试）；传路径 = 只试它；传路径数组 = 按顺序试这几个
 */
async function openDevice(pathArg) {
  // 打开也进队列：设备切换期间不能让轮询/浮层读插进来
  const opened = await withIo(async () => {
    if (device) {
      try {
        await invoke('hid_close');
      } catch (_) {
        /* 句柄可能已失效 */
      }
    }
    const pick = (all) => {
      if (!pathArg) return [...all].reverse();
      if (Array.isArray(pathArg)) return openOrder(all, (d) => pathArg.includes(d.path));
      return all.filter((d) => d.path === pathArg);
    };
    let first = pick(deviceCache || []);
    if (pathArg && !Array.isArray(pathArg) && first.length === 0) first = [{ path: pathArg }]; // 指定 path 但不在缓存里，直接试
    if (first.length) {
      const r1 = await attemptOpen(first);
      if (r1.entry) return r1.entry;
    }
    // 第二轮：缓存可能已过期（设备切换 8K/有线无线模式后会重新枚举，旧路径失效）
    invalidateCache();
    const fresh = await listDevicesAsync(true);
    if (fresh.length === 0) {
      throw new Error('未找到 Incott 鼠标（VID 0x093A），请确认已插好或接收器在线');
    }
    const second = pick(fresh);
    if (Array.isArray(pathArg) && second.length === 0) {
      throw new Error('要换过去的接口已经不在了');
    }
    const r2 = await attemptOpen(second.length ? second : [...fresh].reverse());
    if (r2.entry) return r2.entry;
    throw new Error(
      `无法打开鼠标${r2.err ? `（${String(r2.err.message || r2.err).slice(0, 120)}）` : ''}——设备可能刚切换模式仍在重新枚举，请稍等 2 秒重试`,
    );
  });
  device = opened;
  wanted = true;
  linkLost = false;
  steadyBattery.reset(); // 换了上报来源：下一个读数直接采纳
  batteryReported = false; // 新的连接：还没收到过这条连接上的上报
  deviceInfo = await withIo(() => readDeviceInfo()); // 连接即识别型号/传感器/8K 接收器（失败为 null）
  lastPushDpi = null; // 新连接重新建立推送基线
  lastPushProfile = null;
  pollBattery(); // 连接后立即读一次电量更新托盘
  refreshQuickStatus(); // 浮层用的 DPI/回报率/配置（后台补读，不阻塞连接返回）
  return deviceState();
}

// ── 连接跟随 ───────────────────────────────────────────────
const RECONCILE_DELAY = 600; // 接口是一个一个冒出来的（有线有 Col01、Col02），等列表稳定下来再动

function scheduleReconcile(delay) {
  clearTimeout(reconcileTimer);
  reconcileTimer = setTimeout(reconcile, delay);
}

/**
 * 设备列表变了（或者连着的接口没了）之后，把连接对到鼠标当前所在的那条路上：
 *  - 连着接收器、出现了有线鼠标 → 换到有线（这时接收器不应答读命令，也不再上报）
 *  - 连着的接口不见了 → 试剩下的接口（拔线后回到接收器）；一个都没有才告诉界面「已断开」
 *  - 还没连上、出现了可以连的接口 → 让界面去连（比如接收器插回来了）
 * 正在往鼠标里写的时候不换——会打断写序列，写完再对一次
 */
function reconcile() {
  reconcileTimer = null;
  if (!wanted) return;
  if (writing) {
    pendingReconcile = true;
    return;
  }
  if (reconciling) {
    rerun = true;
    return reconciling;
  }
  const gen = linkGen;
  reconciling = (async () => {
    if (linkLost) await afterLoss(gen);
    else await follow(gen);
  })();
  const settled = () => {
    reconciling = null;
    if (rerun) {
      rerun = false;
      scheduleReconcile(RECONCILE_DELAY);
    }
  };
  reconciling.then(settled, settled);
  return reconciling;
}

/** 连着的接口没了（拔线、接收器被拔）：把剩下的接口挨个试一遍，一个都打不开才算断开 */
async function afterLoss(gen) {
  linkLost = false;
  if (device) forgetDevice();
  let list = [];
  try {
    list = await listDevicesAsync(true);
  } catch (_) {
    /* 枚举失败：当作没有可以接的 */
  }
  if (gen !== linkGen) return;
  if (!list.length) {
    emitSub('disconnected', undefined); // 回到「未连接」；设备再出现时会自动重连（wanted 没变）
    return;
  }
  try {
    const st = await openDevice(openOrder(list).map((d) => d.path));
    if (gen !== linkGen) return;
    await announce(st.isWireless ? 'toWireless' : 'toWired', st, gen);
  } catch (e) {
    console.warn('[hid] 重新连接失败:', String((e && e.message) || e));
    if (gen === linkGen) emitSub('disconnected', undefined);
  }
}

/** 设备列表变了：看鼠标是不是换了路（连着接收器时插上了线） */
async function follow(gen) {
  try {
    const list = await listDevicesAsync(true);
    if (gen !== linkGen) return;
    const action = linkAction(device, list);
    if (action === 'gone') {
      await afterLoss(gen);
    } else if (action === 'connect') {
      // 还没连上、设备出现了（刚进软件那一次是界面自己先连的，这里接的是之后的）：
      // 连接流程带着转圈和读配置，在界面那边，所以只发个信号
      emitSub('arrived', undefined);
    } else if (action === 'toWired') {
      const st = await openDevice(openOrder(list, (d) => !d.isWireless).map((d) => d.path));
      if (gen !== linkGen) return;
      retries = 0;
      await announce('toWired', st, gen);
    } else {
      retries = 0;
    }
  } catch (e) {
    // 接口刚冒出来时可能还打不开：隔一会儿再试，几次都不行就等下一次设备变化
    const delay = RETRY_DELAYS[retries++];
    if (delay != null) scheduleReconcile(delay);
    else console.warn('[hid] 连接没换成:', String((e && e.message) || e));
  }
}

/** 换好连接之后告诉界面，并把新连接上读到的回报率 / 档位推给它（读数屏跟着鼠标走） */
async function announce(reason, st, gen) {
  await refreshQuickStatus();
  if (gen !== linkGen) return;
  emitSub('deviceChanged', { reason, state: st });
  emitSub('status', { power: batteryLevel, charging: batteryCharging, rate: quick.rate, dpiIndex: quick.dpiIndex, profileIndex: quick.profile });
}

// ── api 方法（对应 mouse:* IPC）────────────────────────────
async function exec(action, ...args) {
  const builder = EXEC_ACTIONS[action];
  if (!builder) throw new Error(`未知操作: ${action}`);
  const cmdBytes = builder(...args);
  writing = true;
  try {
    return await withDevice((dev) => dev.sendFeatureReport(cmdBytes).then(() => true));
  } finally {
    endWrite();
  }
}

async function read(readType, ...args) {
  if (readType === 'battery') {
    const fresh = await withDevice(() => readBattery());
    // 读不到（无线时这条命令不带电量）：手里是什么就给什么
    const val = fresh || recallBattery();
    if (!val) throw new Error('设备未响应（可能处于休眠状态）');
    if (fresh) setBatteryFromRead(fresh); // 手动刷新同步托盘；充电标志不从这里来（见 setBatteryFromRead）
    // 「上一次的读数」只标到这条连接上的第一包上报为止。以前只要读命令读不到就标，于是无线下
    // 每分钟的刷新都把它标成上一次的，等下一包上报（几秒）才改回来——鼠标明明醒着也在报
    return { level: batteryLevel, charging: batteryCharging, remembered: !fresh && !batteryReported };
  }
  const def = READ_ACTIONS[readType];
  if (!def) throw new Error(`未知读取: ${readType}`);
  const cmdBytes = def.build(...args);
  return withDevice(async (dev) => {
    await dev.sendFeatureReport(cmdBytes);
    await sleep(50);
    const buf = await dev.getFeatureReport(P.REPORT_DATA_LEN);
    // 设备休眠/无响应时返回全 0（无命令回显），视为无效读取
    if (buf[0] !== cmdBytes[0]) {
      throw new Error('设备未响应（可能处于休眠状态）');
    }
    return def.parse(buf, ...args);
  });
}

async function readConfig() {
  const snap = await withDevice(() => readConfigSnapshot());
  // 设备没应答（多半是无线鼠标在休眠）时读回来的是一整份空快照：标出来，界面等它醒了再补读
  snap.answered = deviceAnswered(snap);
  // 顺带把配置序号同步给托盘浮层
  if (snap && snap.profileIndex != null) {
    quick.profile = snap.profileIndex;
    broadcastTrayStatus();
  }
  return snap;
}

async function apply(ops) {
  writing = true;
  try {
    return await withDevice(async (dev) => {
      for (const op of ops) {
        const { action, args = [] } = op;
        const builder = EXEC_ACTIONS[action];
        if (!builder) throw new Error(`未知操作: ${action}`);
        await dev.sendFeatureReport(builder(...args));
        await sleep(op.delay ?? 200);
      }
      return true;
    });
  } finally {
    endWrite();
  }
}

async function uploadMacro(macro) {
  if (macro == null || typeof macro.slot !== 'number') {
    throw new Error('宏数据无效');
  }
  if (macro.uid == null) macro.uid = Date.now() >>> 0;
  const bytes = P.encodeMacro(macro);
  const slot = macro.slot & 0xff;
  writing = true;
  try {
    return await withDevice(async (dev) => {
      for (let i = 0; i < 10; i++) {
        await dev.sendFeatureReport(P.buildMacroBlock(10, i, slot));
        await sleep(80);
        await dev.sendReport(bytes.slice(i * 32, i * 32 + 32));
        await sleep(80);
      }
      return true;
    });
  } finally {
    endWrite();
  }
}

// ── 托盘状态机（对应上游 quick / refreshQuickStatus / trayStatus）──
const quick = { dpi: null, dpiIndex: null, levels: null, rate: null, profile: null };
let quickRefresh = null; // 正在进行的那一次补读（换了连接后要等它读完）

function resetQuickStatus() {
  quick.dpi = null;
  quick.dpiIndex = null;
  quick.levels = null;
  quick.rate = null;
  quick.profile = null;
}

function trayStatus() {
  return {
    connected: !!device,
    // 型号在这里给（语言无关）；连接方式只给代码，浮层按当前语言拼成「G24 Pro · 8K」或「G24 Pro · 有线」
    name: deviceInfo ? deviceInfo.name || deviceInfo.model : null,
    link: deviceInfo && deviceInfo.is8KReceiver ? '8k' : device && !device.isWireless ? 'wired' : null,
    wireless: device ? !!device.isWireless : false,
    battery: batteryLevel,
    charging: batteryCharging,
    dpi: quick.dpi,
    dpiIndex: quick.dpiIndex,
    levels: quick.levels,
    rate: quick.rate,
    profile: quick.profile,
    profileCount: P.PROFILE_COUNT,
  };
}

/** 状态推送（Rust 缓存，浮层可见时才转发给它） */
function broadcastTrayStatus() {
  invoke('tray_set_status', { status: trayStatus() }).catch(() => {});
}

/**
 * 读一次 DPI 档位、当前档 DPI、回报率（3 条命令，约 150ms）；单项失败保持旧值。
 * 三条命令共用通道，不能重入：已经在读了就返回那一次，调用方可以 await 它
 */
function refreshQuickStatus() {
  if (!device || writing) return Promise.resolve();
  if (quickRefresh) return quickRefresh;
  quickRefresh = readQuickStatus().finally(() => {
    quickRefresh = null;
  });
  return quickRefresh;
}

async function readQuickStatus() {
  try {
    await withIo(async () => {
      if (!device) return;
      const dev = devOps();
      const read = async (bytes) => {
        await dev.sendFeatureReport(bytes);
        await sleep(45);
        return dev.getFeatureReport(P.REPORT_DATA_LEN);
      };
      const lv = await read(P.buildReadDpiLevel());
      if (lv[0] === 0x83) {
        quick.levels = Math.min(Math.max(lv[1], 1), 6);
        quick.dpiIndex = Math.min(Math.max(lv[2], 0), quick.levels - 1);
      }
      const resCmd = P.buildReadResolution(quick.dpiIndex == null ? 0 : quick.dpiIndex);
      const res = await read(resCmd);
      // 设备回显的是读命令码（0x82 / 0x81，带读位）。上游这里写成了 0x02 / 0x01，
      // 判断永远不成立，浮层上的 DPI 数值一直是「--」——2026-11-23 真机只读检查时发现。
      if (res[0] === resCmd[0]) quick.dpi = P.hwToDpi(res[2] | (res[3] << 8));
      const rateCmd = P.buildReadRate();
      const rate = await read(rateCmd);
      if (rate[0] === rateCmd[0]) {
        const entry = P.RATE_TABLE.find((r) => r.code === rate[1]);
        if (entry) quick.rate = entry.hz;
      }
    });
  } catch (e) {
    if (isDeviceGoneError(e)) handleDeviceGone(e);
    return;
  }
  broadcastTrayStatus();
}

function updateTrayBattery(battery, charging) {
  batteryLevel = battery;
  if (charging != null) batteryCharging = charging;
  if (battery == null) batteryCharging = false;
  if (battery != null) rememberBattery(battery, batteryCharging);
  invoke('tray_set_battery', { level: battery, charging: batteryCharging }).catch(() => {});
  broadcastTrayStatus();
}

/**
 * 读命令（0x89）拿到的电量。充电标志只信设备的主动上报：实测插线充电时上报里带着这一位（b0 = 228 → 100%），
 * 0x89 回来的却不带（100）。照 0x89 办的话，每分钟的轮询和点一下电量图标都会把「充电中」清掉，
 * 3 秒后下一包上报再点回来，看着就是一闪。所以 0x89 只用来更新电量；它哪天要是带了充电位，也只往「充电中」改，不清。
 * （上报每 3 秒一包，鼠标充满、停下充电后由它把标志收回去）
 */
function setBatteryFromRead(val) {
  updateTrayBattery(val.level, val.charging ? true : undefined);
}

// ── 上一次知道的电量 ───────────────────────────────────────
// 无线（8K 接收器）时读命令不带电量，电量只能等鼠标上报；鼠标睡着以后既不应答也不上报
// （docs/protocol.md §4）。刚启动、刚换路、刚重连的那一会儿手里可能什么都没有：先把上一次知道的拿出来显示。
const BATTERY_MEMORY = 'incott-battery-memory';
let lastBattery = readBatteryMemory();

/** localStorage 里上一次知道的电量（启动时读一次；读不到就算了） */
function readBatteryMemory() {
  try {
    return parseBatteryMemory(localStorage.getItem(BATTERY_MEMORY));
  } catch (_) {
    return null;
  }
}

/** 设备报了电量：记下来，存到下次启动也还知道 */
function rememberBattery(level, charging) {
  lastBattery = { level, charging, at: Date.now() };
  try {
    localStorage.setItem(BATTERY_MEMORY, JSON.stringify(lastBattery));
  } catch (_) {
    /* 存不下就只在这次运行里记得 */
  }
}

/**
 * 手里没有新读数：把上一次知道的电量拿去给托盘显示。返回它，或者 null（从来没有读到过）
 */
function recallBattery() {
  if (!lastBattery) return null;
  batteryLevel = lastBattery.level;
  batteryCharging = lastBattery.charging;
  invoke('tray_set_battery', { level: batteryLevel, charging: batteryCharging }).catch(() => {});
  broadcastTrayStatus();
  return lastBattery;
}

async function pollBattery() {
  if (!device || writing) return; // 未连接或正在写，跳过本次
  try {
    const val = await withIo(() => readBattery());
    if (val != null) setBatteryFromRead(val);
    else if (batteryLevel == null) recallBattery(); // 刚换了一条连接：先显示上一次知道的，等鼠标上报
  } catch (e) {
    if (isDeviceGoneError(e)) handleDeviceGone(e);
  }
}

/** DPI 键切换提示：窗口露着的时候读数屏和 DPI 页自己会亮，不用提示；窗口藏着才走系统通知 */
function notifyDpiSwitch(s) {
  if (document.visibilityState === 'visible' && !document.hidden) return;
  const parts = [i18n.t('dpiSwitchToast').replace('{n}', s.dpiIndex + 1)];
  if (s.rate) parts.push(`${s.rate}Hz`);
  parts.push(`${i18n.t('batteryLabel')} ${s.power}%${s.charging ? '⚡' : ''}`);
  const text = parts.join(' · ');
  invoke('notify', { title: 'Incott Mouse Driver', body: text }).catch(() => {});
}

// ── 设备主动上报（Input Report：电量/DPI/回报率/配置变化）────
function onData(buf) {
  if (!device) return;
  const s = P.parseStatusPush(buf);
  if (!s) return;
  batteryReported = true;
  // 有线上报每 3 秒一次，读数会在相邻两个值之间抖动：压一下再给人看
  const level = device.isWireless ? s.power : steadyBattery.push(s.power);
  if (level !== batteryLevel || s.charging !== batteryCharging) {
    updateTrayBattery(level, s.charging);
  }
  emitSub('battery', { level: batteryLevel, charging: batteryCharging });
  // 界面据此让读数屏 / DPI 页跟着鼠标走（按了 DPI 键换了档位等）
  emitSub('status', s);
  // 浮层的 DPI/回报率/配置跟着推送走；换了档位要补读该档的 DPI 数值
  if (s.dpiIndex !== quick.dpiIndex) {
    quick.dpiIndex = s.dpiIndex;
    refreshQuickStatus();
  }
  if (s.rate != null) quick.rate = s.rate;
  quick.profile = s.profileIndex;
  broadcastTrayStatus();
  if (lastPushDpi != null && s.dpiIndex !== lastPushDpi) {
    notifyDpiSwitch(s);
  }
  lastPushDpi = s.dpiIndex;
  // 鼠标上的配置切换键：硬件只改序号标记，真正的配置由界面把预设灌进去
  if (s.profileIndex !== lastPushProfile) {
    const changed = lastPushProfile != null;
    lastPushProfile = s.profileIndex;
    if (changed) emitSub('profile', s.profileIndex);
  }
}

// ── 导出给 preload-shim 组装 window.api ────────────────────
export const api = {
  listDevices: () => listDevicesAsync(),
  openDevice: (path) => openDevice(path),
  closeDevice: () => {
    wanted = false; // 用户主动断开：连接不再跟着鼠标走，已经在途的切换作废
    linkLost = false;
    linkGen++;
    clearTimeout(reconcileTimer);
    reconcileTimer = null;
    return withIo(async () => {
      if (device) {
        try {
          await invoke('hid_close');
        } catch (_) {
          /* 已关闭 */
        }
      }
      device = null;
      deviceInfo = null;
      lastPushDpi = null;
      lastPushProfile = null;
      invalidateCache();
      resetQuickStatus();
      updateTrayBattery(null); // 托盘电量归零为「未连接」
      return deviceState();
    });
  },
  getState: () => Promise.resolve(deviceState()),
  getConstants: () => Promise.resolve(getConstants()),
  exec,
  read,
  readConfig,
  apply,
  uploadMacro,
  onProfile: (cb) => subs.profile.push(cb),
  onBattery: (cb) => subs.battery.push(cb),
  onDisconnected: (cb) => subs.disconnected.push(cb),
  /** 订阅鼠标主动上报的状态 { power, charging, rate, dpiIndex, profileIndex } */
  onStatus: (cb) => subs.status.push(cb),
  /** 订阅连接自动切换（鼠标插线 / 拔线）：{ reason: 'toWired' | 'toWireless', state } */
  onDeviceChanged: (cb) => subs.deviceChanged.push(cb),
  /** 还没连上、设备出现了：界面据此走一遍连接流程 */
  onDeviceArrived: (cb) => subs.arrived.push(cb),
};

/** 启动：事件订阅 + 预枚举 + 电量轮询（对应上游 whenReady 里的初始化） */
export async function boot() {
  await listen('hid://data', (ev) => {
    onData(new Uint8Array(ev.payload));
  });
  await listen('hid://error', (ev) => {
    const p = ev.payload || {};
    handleDeviceGone(new Error(p.message || 'hid error'), p.path);
  });
  // 浮层弹出/请求刷新时补读实时状态
  await listen('tray://refresh', () => {
    refreshQuickStatus();
  });
  // 设备增减（鼠标插线 / 拔线、接收器插拔）：连接跟着鼠标走。枚举缓存先作废——
  // 界面连接之前会先看一眼设备列表，不能让它看到设备出现之前的空列表
  await listen('hid://devices', () => {
    invalidateCache();
    scheduleReconcile(RECONCILE_DELAY);
  });
  listDevicesAsync().catch(() => {}); // 后台预枚举（连接时秒开）
  if (!batteryTimer) {
    batteryTimer = setInterval(pollBattery, 60000);
  }
}
