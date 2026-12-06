/**
 * 文件用途：Antigravity 2.0 中文汉化补丁自动化测试套件。
 * 核心职责：覆盖词典翻译、受保护 DOM 排除、MutationObserver 增量汉化、
 *          ASAR 读写完整性校验，以及基于真实 app.asar 副本的安装/幂等升级/还原全流程。
 */

'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const vm = require('vm');
const { PassThrough } = require('stream');
const { spawnSync } = require('child_process');

const { computeIntegrity, parseAsarHeader, readAsarFile, rewriteAsar } = require('./asarCodec');
const { translateString, translateSubtree, installZhCnOverlay } = require('./zhInjector');
const {
  resolveExecutablePath,
  normalizeCandidateToAsar,
  parseRegistryInstallPaths,
  locateAntigravityApp,
  launchAntigravity,
  terminateAntigravity,
} = require('./appLocator');
const {
  DEFAULT_ASAR_PATH,
  BACKUP_SUFFIX,
  PATCH_MARKER_START,
  PATCH_MARKER_END,
  APP_RUNNING_ERROR_CODE,
  formatError,
  resolveTargetAsarPath,
  buildPatchedPreload,
  buildPatchedTray,
  buildPatchedMain,
  buildPatchedMenu,
  buildPatchedIpcHandlers,
  getPatchStatus,
  installPatch,
  restorePatch,
  runInteractiveMenu,
} = require('./patcher');

/**
 * 计算磁盘文件的 SHA-256 摘要，用于验证字节级无损还原。
 * @param {string} filePath 文件路径
 * @returns {string}
 */
function sha256File(filePath) {
  const buf = fs.readFileSync(filePath);
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * 构造最小化内存 DOM 元素桩对象，用于离线测试 DOM 翻译与保护逻辑。
 * @param {string} tagName 标签名
 * @param {object} [opts] 属性、选择器匹配集合及子节点
 * @returns {object}
 */
function createMockElement(tagName, opts = {}) {
  const attrs = new Map(Object.entries(opts.attrs || {}));
  const matchedSelectors = new Set(opts.matchedSelectors || []);
  const el = {
    nodeType: 1,
    tagName: tagName.toUpperCase(),
    parentElement: null,
    childNodes: [],
    _matchedSelectors: matchedSelectors,
    getAttribute: (name) => (attrs.has(name) ? attrs.get(name) : null),
    setAttribute: (name, val) => attrs.set(name, String(val)),
    closest(selector) {
      const parts = selector.split(',').map((s) => s.trim().toLowerCase());
      let cur = this;
      while (cur) {
        if (parts.includes(cur.tagName.toLowerCase())) {
          return cur;
        }
        for (const s of cur._matchedSelectors) {
          if (parts.includes(s.toLowerCase())) {
            return cur;
          }
        }
        cur = cur.parentElement;
      }
      return null;
    },
  };
  for (const child of opts.children || []) {
    child.parentElement = el;
    el.childNodes.push(child);
  }
  return el;
}

/**
 * 构造最小化内存文本节点桩对象。
 * @param {string} text 文本内容
 * @returns {{ nodeType: number, nodeValue: string, parentElement: object | null }}
 */
function createMockText(text) {
  return { nodeType: 3, nodeValue: text, parentElement: null };
}

test('zhInjector.translateString 覆盖精确词典、空白保留、动态正则与超长过滤', () => {
  assert.equal(translateString('Prevent Sleep'), '防止休眠');
  assert.equal(translateString('  Open IDE  '), '  打开 IDE  ');
  assert.equal(translateString('3 agents running'), '3 个智能体运行中');
  assert.equal(translateString('Version 2.34.0'), '版本 2.34.0');
  assert.equal(translateString('Unmapped random phrase'), null);
  assert.equal(translateString('A'.repeat(200)), null);
});

test('zhInjector.translateSubtree 汉化安全 UI 并严格保护代码块与聊天正文', () => {
  const uiText = createMockText('Prevent Sleep');
  const codeText = createMockText('Settings');
  const proseText = createMockText('Save');
  const inputEl = createMockElement('input', {
    attrs: { placeholder: 'Ask anything, @ to mention, / for actions' },
  });
  const codeEl = createMockElement('code', { children: [codeText] });
  const proseEl = createMockElement('div', {
    matchedSelectors: ['.markdown-body'],
    children: [proseText],
  });
  const btnEl = createMockElement('button', {
    attrs: { 'aria-label': 'Close' },
    children: [uiText],
  });
  const root = createMockElement('div', { children: [btnEl, inputEl, codeEl, proseEl] });

  translateSubtree(root);

  assert.equal(uiText.nodeValue, '防止休眠');
  assert.equal(btnEl.getAttribute('aria-label'), '关闭');
  assert.equal(inputEl.getAttribute('placeholder'), '随时提问，输入 @ 引用上下文，输入 / 调用指令');
  // 代码块和 markdown 正文中的英文绝不被误翻译
  assert.equal(codeText.nodeValue, 'Settings');
  assert.equal(proseText.nodeValue, 'Save');
});

test('zhInjector.installZhCnOverlay 支持防重复挂载与增量 DOM 回调翻译', () => {
  let capturedCb = null;
  let disconnected = false;
  let scheduledFn = null;

  class FakeObserver {
    constructor(cb) {
      capturedCb = cb;
    }
    observe() {}
    disconnect() {
      disconnected = true;
    }
  }

  const fakeGlobal = {
    setTimeout: (fn) => {
      scheduledFn = fn;
      return 1;
    },
    clearTimeout: () => {
      scheduledFn = null;
    },
  };
  const body = createMockElement('body', { children: [createMockText('Application')] });
  const fakeDoc = { readyState: 'complete', body };

  const dispose = installZhCnOverlay({
    globalObj: fakeGlobal,
    doc: fakeDoc,
    MutationObserver: FakeObserver,
  });
  assert.equal(typeof dispose, 'function');
  assert.equal(body.childNodes[0].nodeValue, '应用程序');

  // 重复挂载返回 null
  assert.equal(
    installZhCnOverlay({ globalObj: fakeGlobal, doc: fakeDoc, MutationObserver: FakeObserver }),
    null
  );

  // 模拟动态新增节点触发异步批处理翻译
  const dynamicNode = createMockElement('span', { children: [createMockText('Remote Control')] });
  capturedCb([{ type: 'childList', addedNodes: [dynamicNode] }]);
  assert.equal(typeof scheduledFn, 'function');
  scheduledFn();
  assert.equal(dynamicNode.childNodes[0].nodeValue, '远程控制');

  dispose();
  assert.equal(disconnected, true);
});

test('asarCodec 与 patcher 拒绝非法路径、空备份还原及进程占用保护', () => {
  assert.throws(() => readAsarFile(DEFAULT_ASAR_PATH, '../secret.txt'), /非法/);
  assert.throws(() => computeIntegrity('not-a-buffer'), TypeError);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zh-edge-'));
  try {
    const missingAsar = path.join(tmpDir, 'missing.asar');
    assert.throws(
      () => installPatch({ asarPath: missingAsar, skipProcessCheck: true }),
      /未找到目标文件/
    );
    assert.throws(
      () => restorePatch({ asarPath: missingAsar, skipProcessCheck: true }),
      /未找到原始备份文件/
    );
    assert.throws(
      () => installPatch({ asarPath: missingAsar, checkRunning: () => true }),
      /正在运行/
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('端到端副本集成测试：真实 app.asar 安装、幂等重复安装、版本刷新与无损还原', () => {
  const defaultBackup = `${DEFAULT_ASAR_PATH}${BACKUP_SUFFIX}`;
  const cleanFixtureSource = fs.existsSync(defaultBackup) ? defaultBackup : DEFAULT_ASAR_PATH;
  assert.equal(fs.existsSync(cleanFixtureSource), true, '需存在本机 Antigravity app.asar 供副本测试');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zh-e2e-'));
  const copyAsar = path.join(tmpDir, 'app.asar');
  const copyBackup = `${copyAsar}${BACKUP_SUFFIX}`;

  try {
    fs.copyFileSync(cleanFixtureSource, copyAsar);
    const origSha256 = sha256File(copyAsar);
    const origPkgBytes = readAsarFile(copyAsar, 'package.json');

    // 1. 首次安装
    const res1 = installPatch({ asarPath: copyAsar, skipProcessCheck: true });
    assert.equal(fs.existsSync(copyBackup), true);
    assert.equal(res1.trayPatched, true);
    assert.equal(res1.mainPatched, true);
    assert.equal(res1.menuPatched, true);
    assert.equal(res1.ipcPatched, true);
    assert.equal(res1.updatedCount, 6);
    assert.equal(getPatchStatus(copyAsar).patched, true);

    // 校验内联补丁、主进程托盘/菜单补丁与未修改文件均完整无损
    assert.deepEqual(readAsarFile(copyAsar, 'package.json'), origPkgBytes);
    const patchedPreloadContent = readAsarFile(copyAsar, 'dist/preload.js').toString('utf8');
    assert.ok(patchedPreloadContent.includes('防止休眠'));
    assert.ok(patchedPreloadContent.includes('installZhCnOverlay'));
    assert.doesNotMatch(patchedPreloadContent, /require\s*\(\s*['"]\./);

    const patchedMainContent = readAsarFile(copyAsar, 'dist/main.js').toString('utf8');
    assert.ok(patchedMainContent.includes("label: '当前无运行中的智能体'"));
    assert.ok(patchedMainContent.includes('label: `打开 ${electron_1.app.getName()}`'));
    assert.ok(patchedMainContent.includes("label: '退出'"));

    const patchedMenuContent = readAsarFile(copyAsar, 'dist/menu.js').toString('utf8');
    assert.ok(patchedMenuContent.includes("label: '新建窗口'"));
    assert.ok(patchedMenuContent.includes("label: '文档'"));
    assert.ok(patchedMenuContent.includes("label: '连接到 WSL'"));
    assert.ok(patchedMenuContent.includes("label: '在本地重新打开'"));
    // 确保菜单查找键未被破坏
    assert.ok(patchedMenuContent.includes("addItemToSubmenu(menu, 'File', 0,"));
    assert.ok(patchedMenuContent.includes("item.label === 'View'"));
    assert.ok(patchedMenuContent.includes("addItemToSubmenu(menu, 'Help', 0,"));

    const patchedIpcContent = readAsarFile(copyAsar, 'dist/ipcHandlers.js').toString('utf8');
    assert.ok(patchedIpcContent.includes('__zhTranslateMenuLabel'));
    assert.ok(readAsarFile(copyAsar, 'dist/zhDict.js').toString('utf8').includes('Conversation Archived'));

    assert.equal(buildPatchedMain('no match').matched, false);
    assert.equal(buildPatchedMenu('no match').matched, false);
    assert.equal(buildPatchedIpcHandlers('no match').matched, false);

    // 校验 unpacked 条目仍被完整保留
    const { header } = parseAsarHeader(copyAsar);
    assert.equal(
      header.files.node_modules.files['chrome-devtools-mcp'].files.LICENSE.unpacked,
      true
    );

    // 2. 幂等重复安装：preload.js 补丁标记仅出现一次
    installPatch({ asarPath: copyAsar, skipProcessCheck: true });
    const preloadAfterTwice = readAsarFile(copyAsar, 'dist/preload.js').toString('utf8');
    const markerCount = preloadAfterTwice.split(PATCH_MARKER_START).length - 1;
    assert.equal(markerCount, 1);

    // 3. 验证 buildPatchedPreload 与 buildPatchedTray 单元测试
    const twicePreload = buildPatchedPreload(buildPatchedPreload('console.log(1);'));
    assert.equal(twicePreload.split(PATCH_MARKER_START).length - 1, 1);
    assert.equal(buildPatchedTray('no match here').matched, false);

    // 4. 验证软件升级后（未打补丁且版本号变高）重装补丁自动刷新备份
    const bumpedPkg = JSON.stringify({ ...JSON.parse(origPkgBytes.toString('utf8')), version: '9.9.9' });
    rewriteAsar({
      sourcePath: copyBackup,
      targetPath: copyAsar,
      updates: { 'package.json': bumpedPkg },
    });
    const resUpgraded = installPatch({ asarPath: copyAsar, skipProcessCheck: true });
    assert.equal(resUpgraded.version, '9.9.9');

    // 5. 还原并重新测试从原版安装 -> 字节级无损还原
    restorePatch({ asarPath: copyAsar, skipProcessCheck: true });
    assert.equal(fs.existsSync(copyBackup), false);

    // 重新基于原始副本完整验证 restore SHA-256 100% 一致
    fs.copyFileSync(cleanFixtureSource, copyAsar);
    installPatch({ asarPath: copyAsar, skipProcessCheck: true });
    restorePatch({ asarPath: copyAsar, skipProcessCheck: true });
    assert.equal(sha256File(copyAsar), origSha256);
    assert.equal(getPatchStatus(copyAsar).patched, false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('回归测试：manage.bat 必须为纯 ASCII + CRLF 且在真实 cmd.exe 中无报错退出', () => {
  const batPath = path.join(__dirname, 'manage.bat');
  const rawBuf = fs.readFileSync(batPath);
  const rawText = rawBuf.toString('binary');

  // 1. 校验无非 ASCII 字节，杜绝 cmd.exe GBK/UTF-8 编码冲突
  const nonAsciiBytes = [...rawBuf].filter((b) => b >= 128);
  assert.equal(nonAsciiBytes.length, 0, 'manage.bat 不应包含非 ASCII 字符');

  // 2. 校验所有换行均为 CRLF，不存在裸 LF 导致 goto 偏移错位
  const bareLf = rawText.replace(/\r\n/g, '').includes('\n');
  assert.equal(bareLf, false, 'manage.bat 必须全部使用 CRLF 换行');

  // 3. 在真实 cmd.exe 中依次输入 3（查看状态）、回车返回主菜单、0（退出），验证零报错且输出完整中文
  const res = spawnSync('cmd.exe', ['/d', '/c', batPath], {
    input: '3\r\n\r\n0\r\n',
    encoding: 'utf8',
    timeout: 8000,
  });
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  assert.equal(res.status, 0, `cmd.exe 退出码异常: ${res.status}\n${combined}`);
  assert.doesNotMatch(combined, /不是内部或外部命令|not recognized as an internal/i);
  assert.match(combined, /Antigravity 2\.0 简体中文汉化补丁管理工具/);
  assert.match(combined, /补丁状态:/);
});

test('回归测试：注入到 preload.js 的补丁块必须在严格 Electron 沙盒（禁用本地 require）中生效', () => {
  const patched = buildPatchedPreload('const electron_1 = require("electron");\n');
  const startIdx = patched.indexOf(PATCH_MARKER_START);
  const endIdx = patched.indexOf(PATCH_MARKER_END);
  assert.notEqual(startIdx, -1, '未找到补丁起始标记');
  assert.notEqual(endIdx, -1, '未找到补丁结束标记');

  const patchBlock = patched.slice(startIdx, endIdx + PATCH_MARKER_END.length);
  // 严格 Electron sandbox preload 禁止任何本地相对路径 require
  assert.doesNotMatch(patchBlock, /require\s*\(\s*['"]\./, '沙盒 preload 补丁块严禁调用相对路径 require');

  const newConvText = createMockText('New Conversation');
  const autoText = createMockText('Automations');
  const codeText = createMockText('Settings');
  const rootEl = createMockElement('html', {
    children: [
      createMockElement('div', { children: [newConvText, autoText] }),
      createMockElement('code', { children: [codeText] }),
    ],
  });
  const fakeDoc = {
    readyState: 'complete',
    documentElement: rootEl,
    body: rootEl,
    addEventListener: () => {},
  };
  class FakeObserver {
    observe() {}
    disconnect() {}
  }

  // 构造严格沙盒上下文：仅允许 require('electron')，其余模块一律报错
  const sandboxGlobal = {
    document: fakeDoc,
    MutationObserver: FakeObserver,
    setTimeout: (fn) => {
      fn();
      return 1;
    },
    clearTimeout: () => {},
    addEventListener: () => {},
    console,
  };
  sandboxGlobal.globalThis = sandboxGlobal;
  sandboxGlobal.require = (modName) => {
    if (modName === 'electron') {
      return {};
    }
    throw new Error(`module not found: ${modName}`);
  };

  vm.runInNewContext(patchBlock, sandboxGlobal, { filename: 'sandbox-preload.js' });

  assert.equal(newConvText.nodeValue, '新建对话');
  assert.equal(autoText.nodeValue, '自动化');
  assert.equal(codeText.nodeValue, 'Settings');
});

test('回归测试：覆盖设置各子页长文案（>180字符）、动态倒计时、欢迎语及菜单项', () => {
  // 1. 超过旧版 180 字符阈值的两条长说明必须命中，超长无关正文仍被拦截
  const creditDesc =
    "When toggled on, Antigravity will use your AI credits to fulfill model requests once you're out of model quota. Antigravity will always use your model quota first before using AI credits.";
  const customDesc =
    'The breakdown below shows token usage from customizations like rules, skills, and MCP. If a budget is exceeded, large rules are demoted to path pointers and large customizations are excluded automatically.';
  assert.ok(creditDesc.length > 180 && customDesc.length > 180);
  assert.equal(
    translateString(creditDesc),
    '开启后，当模型配额用尽时，Antigravity 将使用你的 AI 积分来满足模型请求。系统始终优先消耗模型配额，再使用 AI 积分。'
  );
  assert.equal(
    translateString(customDesc),
    '下方明细展示了规则、技能和 MCP 等自定义项的 Token 占用情况。若超出预算，较长的规则会降级为路径引用，大型自定义项将被自动排除。'
  );
  assert.equal(translateString('A'.repeat(350)), null);

  // 2. 动态插值文案：欢迎语、订阅方案、升级提示、配额倒计时、自定义明细展开
  assert.equal(
    translateString('Hey Alex, what should we build today?'),
    '你好，Alex，今天想做点什么？'
  );
  assert.equal(translateString('Your Plan: Google AI Pro'), '当前方案：Google AI Pro');
  assert.equal(
    translateString('You can upgrade to a Google AI Ultra plan to receive higher rate limits.'),
    '你可以升级到 Google AI Ultra 方案以获得更高的速率限制。'
  );
  assert.equal(
    translateString('You have used some of your weekly limit, it will fully refresh in 6 days, 22 hours.'),
    '你已使用部分每周配额，将在 6 天 22 小时后完全重置。'
  );
  assert.equal(
    translateString('You have used some of your 5-hour limit, it will fully refresh in 3 hours, 26 minutes.'),
    '你已使用部分 5 小时配额，将在 3 小时 26 分钟后完全重置。'
  );
  assert.equal(translateString('Show 3 breakdowns'), '查看 3 项明细');
  assert.equal(translateString('Show 21 breakdowns'), '查看 21 项明细');
  assert.equal(translateString('Hide 3 breakdowns'), '收起 3 项明细');

  // 3. 菜单与设置项 DOM 子树及 input placeholder 翻译
  const searchInput = createMockElement('input', {
    attrs: { placeholder: 'Search shortcuts...' },
  });
  const learnMoreLink = createMockElement('a', { children: [createMockText('Learn more.')] });
  const menuText = createMockText('Command Palette');
  const root = createMockElement('div', {
    children: [searchInput, learnMoreLink, menuText],
  });
  translateSubtree(root);
  assert.equal(searchInput.getAttribute('placeholder'), '搜索快捷键...');
  assert.equal(learnMoreLink.childNodes[0].nodeValue, '了解更多。');
  assert.equal(menuText.nodeValue, '命令面板');

  // 4. 补全快捷键、语音模式与模型配额页新增词条
  assert.equal(translateString('Move Conversation Up'), '上移对话');
  assert.equal(translateString('Move Conversation Down'), '下移对话');
  assert.equal(translateString('Previous Side Panel Tab'), '上一个侧边栏标签页');
  assert.equal(translateString('Next Side Panel Tab'), '下一个侧边栏标签页');
  assert.equal(translateString('Open Keyboard Shortcuts'), '打开快捷键设置');
  assert.equal(translateString('Open Settings'), '打开设置');
  assert.equal(translateString('Submit Prompt (Alternate to Enter)'), '提交提示词（替代回车键）');
  assert.equal(
    translateString('Enter always submits. This adds a second shortcut.'),
    '回车键始终用于提交。此项用于添加第二个快捷键。'
  );
  assert.equal(translateString('Jump to Previous Prompt'), '跳转到上一条提示词');
  assert.equal(translateString('Jump to Next Prompt'), '跳转到下一条提示词');
  assert.equal(translateString('Cancel Generation'), '取消生成');
  assert.equal(
    translateString('The voice used in Voice mode. Powered by Gemini Live.'),
    '语音模式下使用的声音，由 Gemini Live 提供支持。'
  );
  assert.equal(translateString('Microphone'), '麦克风');
  assert.equal(
    translateString('Input device for voice mode and dictation.'),
    '用于语音模式和语音听写的输入设备。'
  );
  assert.equal(translateString('System default'), '系统默认');
  assert.equal(
    translateString("How loud Antigravity's voice is."),
    '控制 Antigravity 语音播报的音量大小。'
  );
  assert.equal(translateString('Claude and GPT models'), 'Claude 与 GPT 模型');
  assert.equal(translateString('Gemini 4 Argon Weekly Limit'), 'Gemini 4 Argon 每周配额');

  // 5. 划词悬浮工具栏（Quote / Side Question）：即使位于聊天正文容器内的按钮也能汉化，同时正文段落仍受保护
  const proseParagraphText = createMockText('Save');
  const quoteBtnText = createMockText('Quote');
  const sideQBtnText = createMockText('Side Question');
  const proseContainer = createMockElement('div', {
    matchedSelectors: ['.markdown-body'],
    children: [
      createMockElement('p', { children: [proseParagraphText] }),
      createMockElement('button', { children: [quoteBtnText] }),
      createMockElement('button', { children: [sideQBtnText] }),
    ],
  });
  translateSubtree(proseContainer);
  assert.equal(proseParagraphText.nodeValue, 'Save');
  assert.equal(quoteBtnText.nodeValue, '引用');
  assert.equal(sideQBtnText.nodeValue, '侧边提问');
});

test('appLocator 自动检索路径、注册表解析、独立进程启动与 installPatch 自动拉起集成', () => {
  // 1. 路径归一化与可执行文件推导
  assert.equal(
    normalizeCandidateToAsar('"D:\\Apps\\Antigravity\\Antigravity.exe",0'),
    path.join('D:\\Apps\\Antigravity', 'resources', 'app.asar')
  );
  assert.equal(
    normalizeCandidateToAsar('E:\\Custom\\Antigravity'),
    path.join('E:\\Custom\\Antigravity', 'resources', 'app.asar')
  );
  assert.equal(
    resolveExecutablePath('D:\\Apps\\Antigravity\\resources\\app.asar'),
    path.join('D:\\Apps\\Antigravity', 'Antigravity.exe')
  );

  // 2. 注册表输出解析
  const sampleReg = [
    'HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\Antigravity',
    '    InstallLocation    REG_SZ    D:\\MyApps\\Antigravity',
    '    DisplayIcon    REG_SZ    "D:\\MyApps\\Antigravity\\Antigravity.exe",0',
    '    UninstallString    REG_SZ    "D:\\MyApps\\Antigravity\\Uninstall Antigravity.exe" /S',
  ].join('\r\n');
  const regPaths = parseRegistryInstallPaths(sampleReg);
  assert.equal(regPaths.length, 3);
  assert.equal(regPaths[0], path.join('D:\\MyApps\\Antigravity', 'resources', 'app.asar'));

  // 3. 真实本机自动检索应能定位到 Antigravity 2.0（而非 Antigravity IDE）
  const located = locateAntigravityApp();
  assert.ok(located, '本机应能自动检索到 Antigravity 2.0 安装路径');
  assert.ok(fs.existsSync(located.asarPath));
  assert.ok(located.exePath.endsWith('Antigravity.exe'));
  assert.doesNotMatch(located.exePath, /Antigravity IDE\.exe$/i);

  // 4. launchAntigravity 以 detached + unref 方式启动，缺失 exe 时明确报错
  let spawnArgs = null;
  let unrefCalled = false;
  const launched = launchAntigravity('D:\\Apps\\Antigravity\\resources\\app.asar', {
    existsFn: () => true,
    spawnFn: (exe, args, opts) => {
      spawnArgs = { exe, args, opts };
      return {
        pid: 4242,
        unref: () => {
          unrefCalled = true;
        },
      };
    },
  });
  assert.equal(launched.pid, 4242);
  assert.equal(spawnArgs.exe, path.join('D:\\Apps\\Antigravity', 'Antigravity.exe'));
  assert.equal(spawnArgs.opts.detached, true);
  assert.equal(unrefCalled, true);
  assert.throws(
    () => launchAntigravity('D:\\Missing\\resources\\app.asar', { existsFn: () => false }),
    /未找到 Antigravity 可执行文件/
  );

  // 5. 端到端副本验证：省略 asarPath 时通过 locateFn 自动定位，并在 autoLaunch: true 时触发启动
  const defaultBackup = `${DEFAULT_ASAR_PATH}${BACKUP_SUFFIX}`;
  const cleanFixtureSource = fs.existsSync(defaultBackup) ? defaultBackup : DEFAULT_ASAR_PATH;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ag-zh-launch-'));
  const copyAsar = path.join(tmpDir, 'resources', 'app.asar');
  try {
    fs.mkdirSync(path.dirname(copyAsar), { recursive: true });
    fs.copyFileSync(cleanFixtureSource, copyAsar);
    let launchedTarget = null;
    const res = installPatch({
      skipProcessCheck: true,
      autoLaunch: true,
      locateFn: () => ({ asarPath: copyAsar, exePath: resolveExecutablePath(copyAsar), source: 'mock' }),
      launchFn: (targetAsar) => {
        launchedTarget = targetAsar;
        return { exePath: resolveExecutablePath(targetAsar), pid: 9999 };
      },
    });
    assert.equal(res.asarPath, copyAsar);
    assert.equal(launchedTarget, copyAsar);
    assert.equal(res.launchedExePath, resolveExecutablePath(copyAsar));
    assert.equal(
      resolveTargetAsarPath(undefined, () => ({ asarPath: copyAsar })),
      copyAsar
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('归档弹窗与左侧对话栏原生右键上下文菜单（ipcHandlers）汉化验证', () => {
  // 1. 归档 Toast 弹窗（含中间嵌 <svg> 图标的拆分文本节点与 Undo 按钮）
  const toastTitle = createMockText('Conversation Archived');
  const toastPrefix = createMockText('View archived in the sidebar (');
  const toastSuffix = createMockText(' menu).');
  const undoBtnText = createMockText('Undo');
  const toastRoot = createMockElement('div', {
    children: [
      toastTitle,
      createMockElement('div', {
        children: [toastPrefix, createMockElement('svg'), toastSuffix],
      }),
      createMockElement('button', { children: [undoBtnText] }),
    ],
  });
  translateSubtree(toastRoot);
  assert.equal(toastTitle.nodeValue, '对话已归档');
  assert.equal(toastPrefix.nodeValue, '可在侧边栏（');
  assert.equal(toastSuffix.nodeValue, ' 菜单）中查看已归档对话。');
  assert.equal(undoBtnText.nodeValue, '撤销');

  // 2. 基于真实 dist/ipcHandlers.js 的原生右键菜单模板构造器验证
  const defaultBackup = `${DEFAULT_ASAR_PATH}${BACKUP_SUFFIX}`;
  const cleanSource = fs.existsSync(defaultBackup) ? defaultBackup : DEFAULT_ASAR_PATH;
  const origIpc = readAsarFile(cleanSource, 'dist/ipcHandlers.js').toString('utf8');
  const { content: patchedIpc, matched } = buildPatchedIpcHandlers(origIpc);
  assert.equal(matched, true);

  // 幂等性验证：重复打补丁不重复插入辅助函数
  const twiceIpc = buildPatchedIpcHandlers(patchedIpc);
  assert.equal(twiceIpc.content.split('function __zhTranslateMenuLabel').length - 1, 1);

  // 提取注入的上下文菜单片段并在独立沙盒执行，验证菜单项、子菜单及原始 id 回调完好
  const startIdx = patchedIpc.indexOf("const { EXACT_MAP: __zhExactMap");
  const endIdx = patchedIpc.indexOf('\n/**\n * Registers all IPC handlers', startIdx);
  const snippet = patchedIpc.slice(startIdx, endIdx);
  const zhDict = require('./zhDict');
  const ctx = {
    require: (id) => {
      if (id === './zhDict') return zhDict;
      throw new Error(`unexpected require: ${id}`);
    },
  };
  vm.runInNewContext(`${snippet}\nthis.buildContextMenuTemplate = buildContextMenuTemplate;`, ctx);

  let selectedId = null;
  const template = ctx.buildContextMenuTemplate(
    [
      { id: 'rename', label: 'Rename' },
      { id: 'pin', label: 'Pin' },
      { id: 'archive', label: 'Archive' },
      { type: 'separator' },
      {
        id: 'move',
        label: 'Move to Project',
        type: 'submenu',
        submenu: [
          { id: 'proj-1', label: 'MyCustomProject' },
          { id: 'remove-proj', label: 'Remove from Project' },
        ],
      },
      { id: 'delete', label: 'Delete' },
    ],
    (id) => {
      selectedId = id;
    }
  );

  assert.equal(template[0].label, '重命名');
  assert.equal(template[1].label, '置顶');
  assert.equal(template[2].label, '归档');
  assert.equal(template[3].type, 'separator');
  assert.equal(template[4].label, '移动到项目');
  assert.equal(template[4].submenu[0].label, 'MyCustomProject');
  assert.equal(template[4].submenu[1].label, '从项目中移除');
  assert.equal(template[5].label, '删除');

  template[2].click();
  assert.equal(selectedId, 'archive');
});

test('大小写/省略号兼容及 2.35.2 截图新增词条（设置/快捷键/项目与对话菜单）验证', () => {
  // 1. Sentence case 与 Title Case 统一兼容，单字不误翻小写
  assert.equal(translateString('Your plan: Google AI Pro'), '当前方案：Google AI Pro');
  assert.equal(translateString('Enable AI credit overages'), '启用 AI 积分超额使用');
  assert.equal(translateString('Prevent sleep'), '防止休眠');
  assert.equal(translateString('Keep in menu bar'), '驻留系统托盘');
  assert.equal(translateString('Notification settings'), '通知设置');
  assert.equal(translateString('Conversation steps'), '对话步骤');
  assert.equal(translateString('Open links in'), '链接打开方式');
  assert.equal(translateString('Download location'), '下载位置');
  assert.equal(translateString('Browsing history'), '浏览历史');
  assert.equal(translateString('Browser actuation rules'), '浏览器操作规则');
  assert.equal(translateString('Change…'), '更改...');
  assert.equal(translateString('open'), null);

  // 2. 应用程序与高级设置页
  assert.equal(translateString('Manage Antigravity app settings.'), '管理 Antigravity 应用设置。');
  assert.equal(translateString('Automatic check for updates'), '自动检查更新');
  assert.equal(
    translateString(
      'Automatically prompt you to restart the app when a new update is available. When disabled, you can check for updates manually from the app menu.'
    ),
    '有新版本可用时自动提示重启应用。禁用后，你仍可从应用菜单手动检查更新。'
  );

  // 3. 快捷键列表新增词条与布局控制
  assert.equal(translateString('Toggle Model Selector'), '切换模型选择器');
  assert.equal(translateString('Toggle Project Selector'), '切换项目选择器');
  assert.equal(translateString('Toggle Environment Selector'), '切换环境选择器');
  assert.equal(translateString('Toggle Voice Recording'), '开关语音录制');
  assert.equal(translateString('Mute Voice Mic'), '静音语音麦克风');
  assert.equal(translateString('Mute Voice Speaker'), '静音语音扬声器');
  assert.equal(translateString('Find in Conversation'), '在对话中查找');
  assert.equal(translateString('Find in Pane'), '在面板中查找');
  assert.equal(translateString('Add to Chat/Quote'), '添加到对话 / 引用');
  assert.equal(translateString('Comment on Selection'), '对选中内容添加批注');
  assert.equal(translateString('Side Question Selection'), '对选中内容侧边提问');
  assert.equal(translateString('Split Conversation Horizontally'), '水平拆分对话');
  assert.equal(translateString('Split Conversation Vertically'), '垂直拆分对话');
  assert.equal(translateString('Pin / Unpin Conversation'), '置顶 / 取消置顶对话');
  assert.equal(translateString('Archive This Conversation'), '归档当前对话');
  assert.equal(translateString('Layout Controls'), '布局控制');
  assert.equal(translateString('Toggle Side Panel'), '切换右侧辅助面板');
  assert.equal(translateString('Switch to Tab 3'), '切换到标签页 3');

  // 4. 项目菜单与对话菜单新增词条
  assert.equal(translateString('Copy Project Name'), '复制项目名称');
  assert.equal(translateString('Show in File Explorer'), '在文件资源管理器中显示');
  assert.equal(translateString('Delete Project'), '删除项目');
  assert.equal(translateString('Mark Unread'), '标为未读');
  assert.equal(translateString('Split'), '拆分视图');
});

test('回归测试：工具权限、权限预设下拉说明、外观高级设置、终端快捷键、浏览器操作权限与概览面板', () => {
  // 1. 图 1 与图 4：工具权限页与权限预设下拉框（含小字说明）
  const generalEntries = [
    ['File access rules', '文件访问规则'],
    ['Configure allowed and denied paths for file reads and writes.', '配置文件读写的允许和拒绝路径。'],
    ['Terminal commands', '终端命令'],
    ['Configure allowed terminal commands.', '配置允许执行的终端命令。'],
    ['MCP tools', 'MCP 工具'],
    ['Configure external tools via Model Context Protocol.', '通过模型上下文协议 (MCP) 配置外部工具。'],
    ['Plugin permissions', '插件权限'],
    ['Changes plugins can make without asking.', '插件无需询问即可执行的更改。'],
    ['Every command requires approval.', '每条命令都需要批准后执行。'],
    ['Ask before sensitive operations.', '执行敏感操作前先询问。'],
    ['Auto', '自动'],
    ['Automatically decide if commands run.', '自动判断是否直接运行命令。'],
    ['Turbo', '极速'],
    ['Run all commands without restrictions.', '无限制直接运行所有命令。'],
    ['Orchestrator', '编排器'],
  ];
  for (const [en, zh] of generalEntries) {
    assert.equal(translateString(en), zh);
  }

  // 2. 图 3：外观页高级设置
  const appearanceEntries = [
    ['Chat Layout', '聊天布局'],
    ['Configure the maximum width of the conversation panel.', '配置对话面板的最大宽度。'],
    ['Narrow', '窄屏'],
    ['Fill', '铺满'],
    ['Accessibility', '无障碍'],
    ['Screen reader mode', '屏幕阅读器模式'],
    ['Optimize the interface and terminal output for screen readers.', '针对屏幕阅读器优化界面和终端输出。'],
  ];
  for (const [en, zh] of appearanceEntries) {
    assert.equal(translateString(en), zh);
  }

  // 3. 图 2：快捷键底部布局与终端快捷键及右侧概览面板
  const shortcutAndOverviewEntries = [
    ['Toggle Maximize Side Panel', '切换最大化右侧面板'],
    ['Toggle Overview Panel', '切换概览面板'],
    ['Split Terminal', '拆分终端'],
    ['New Terminal Tab', '新建终端标签页'],
    ['Terminal: Add to Chat', '终端：添加到对话'],
    ['Terminal: Select All', '终端：全选'],
    ['Files', '文件'],
    ['Terminal', '终端'],
  ];
  for (const [en, zh] of shortcutAndOverviewEntries) {
    assert.equal(translateString(en), zh);
  }

  // 4. 图 5：浏览器操作权限子页
  const browserPermEntries = [
    ['Browser Actuation Permissions', '浏览器操作权限'],
    ['Execute URLs', '可执行网址'],
    ['Allow/deny agent browser actuation access to specific URLs.', '允许或拒绝智能体在指定网址执行浏览器操作。'],
    ['Download files', '文件下载'],
    ['Allow/deny agent browser file downloads from specific sites.', '允许或拒绝智能体从指定网站下载文件。'],
  ];
  for (const [en, zh] of browserPermEntries) {
    assert.equal(translateString(en), zh);
  }

  // 5. 本地与远程对话权限区块及单词小写安全边界
  assert.equal(
    translateString('Configure what the agent can do in local and remote conversations.'),
    '配置智能体在本地和远程对话中可执行的操作。'
  );
  assert.equal(
    translateString('Configure what the agent can do in local and remote conversations. Learn more.'),
    '配置智能体在本地和远程对话中可执行的操作。了解更多。'
  );
  assert.equal(translateString('This computer'), '本机');
  assert.equal(translateString('Remote'), '远程');
  assert.equal(translateString('Controls permissions for remote conversations.'), '控制远程对话的权限。');

  // 单词小写安全边界：不误翻正文中独立出现的小写普通英文单词
  assert.equal(translateString('auto'), null);
  assert.equal(translateString('turbo'), null);
  assert.equal(translateString('files'), null);
  assert.equal(translateString('terminal'), null);
  assert.equal(translateString('remote'), null);
});

test('Antigravity 2.38 新增界面词条、动态正则与 API Keys 三段 DOM 拆分验证', () => {
  const entries238 = [
    ['Hide snow', '隐藏飘雪'],
    ['Show snow', '显示飘雪'],
    ['Show Less', '收起'],
    ['Create with Prompt', '通过提示词创建'],
    ['+ New', '+ 新建'],
    ['New', '新建'],
    ["Connect an account so the agent can run automations while you're offline.", '连接账号后，智能体即可在你离线时继续运行自动化任务。'],
    ['Set up or change a remote automation in chat', '在对话中设置或修改远程自动化'],
    ['Describe what should run and when — the agent will ask any follow-up questions and configure the schedule for you.', '描述需要运行的任务和时间——智能体会向你确认细节并自动配置计划任务。'],
    ['Set up in chat', '在对话中设置'],
    ['No automations yet', '暂无自动化任务'],
    ["Run a prompt on a schedule, like a morning summary of yesterday's changes. Runs show up here.", '按计划自动运行提示词（例如每天早晨总结昨天的变更），运行记录会显示在这里。'],
    ['Search settings', '搜索设置'],
    ['Search settings...', '搜索设置...'],
    ['Environment', '环境'],
    ['Seasonal touches', '节日装饰'],
    ['Small holiday details through Jan 1', '持续至 1 月 1 日的节日小装饰'],
    ['Context and quota indicator', '上下文与配额指示器'],
    ['Show how full the context window is next to the send button. Click it for a breakdown and to see your model quota.', '在发送按钮旁显示上下文窗口占用率，点击可查看详情与模型配额。'],
    ['Upgrade to AI Ultra', '升级到 AI Ultra'],
    ['API Keys', 'API 密钥'],
    ['Gemini API Key', 'Gemini API 密钥'],
    ['Enter API key', '输入 API 密钥'],
    ['Configure global network secrets and environment variables for your remote environments.', '配置远程环境的全局网络密钥与环境变量。'],
    ['Network secrets', '网络密钥'],
    ['+ Add secret', '+ 添加密钥'],
    ['Add secret', '添加密钥'],
    ['Never exposed inside your environment. Injected by the proxy only on requests to allowed hosts.', '永远不会直接暴露在你的环境中，仅在请求允许的主机时由代理自动注入。'],
    ['No global network secrets saved yet.', '尚未保存任何全局网络密钥。'],
    ['Environment variables', '环境变量'],
    ['+ Add variable', '+ 添加变量'],
    ['Add variable', '添加变量'],
    ['Available directly inside your environment. Code running in the environment can read these values.', '可在你的环境中直接使用，运行在环境中的代码可以直接读取这些值。'],
    ['No global environment variables saved yet.', '尚未保存任何全局环境变量。'],
  ];
  for (const [en, zh] of entries238) {
    assert.equal(translateString(en), zh);
  }

  // 动态正则规则
  assert.equal(translateString('Show 3 More'), '显示更多 3 项');
  assert.equal(translateString('Small holiday details through Dec 31'), '持续至 Dec 31 的节日小装饰');
  assert.equal(translateString('Upgrade to AI Pro'), '升级到 AI Pro');

  // API Keys 三段拆分 DOM 结构：Add + <a>your Google AI Studio key</a> + 后续说明
  const prefixText = createMockText('Add ');
  const linkText = createMockText('your Google AI Studio key');
  const suffixText = createMockText(' to use Gemini models at API pricing for chats on this computer.');
  const apiRow = createMockElement('div', {
    children: [prefixText, createMockElement('a', { children: [linkText] }), suffixText],
  });
  translateSubtree(apiRow);
  assert.equal(prefixText.nodeValue, '添加 ');
  assert.equal(linkText.nodeValue, '你的 Google AI Studio 密钥');
  assert.equal(suffixText.nodeValue, ' 即可按 API 计费在本机对话中使用 Gemini 模型。');

  // 单词小写防误翻边界
  assert.equal(translateString('new'), null);
  assert.equal(translateString('environment'), null);
});

test('terminateAntigravity 进程关闭与交互式菜单红字报错、回车暂停及强杀重试', async () => {
  // 1. terminateAntigravity 调用 taskkill 并轮询等待退出
  let taskkillCall = null;
  let pollChecks = 0;
  const termRes = terminateAntigravity({
    execFn: (file, args) => {
      taskkillCall = { file, args };
      return '';
    },
    isRunningFn: () => {
      pollChecks += 1;
      return pollChecks < 2;
    },
    sleepFn: () => {},
  });
  assert.equal(termRes.terminated, true);
  assert.equal(taskkillCall.file, 'taskkill');
  assert.deepEqual(taskkillCall.args, ['/F', '/IM', 'Antigravity.exe', '/T']);
  assert.equal(pollChecks, 2);

  // 超时未退出时明确报错
  assert.throws(
    () =>
      terminateAntigravity({
        execFn: () => '',
        isRunningFn: () => true,
        sleepFn: () => {},
        maxAttempts: 2,
      }),
    /仍在运行/
  );

  // 辅助函数：运行内存交互菜单流并收集完整输出
  async function runMenuWithInputs(inputs, opts) {
    const input = new PassThrough();
    const output = new PassThrough();
    let collected = '';
    output.on('data', (chunk) => {
      collected += chunk.toString('utf8');
    });
    const done = runInteractiveMenu('mock.asar', { input, output, ...opts });
    for (const line of inputs) {
      input.write(`${line}\n`);
      await new Promise((r) => setTimeout(r, 10));
    }
    await done;
    return collected;
  }

  // 场景 1：进程占用报错 -> 拒绝强杀(n) -> 回车返回 -> 退出(0)
  let terminateCalled1 = false;
  const out1 = await runMenuWithInputs(['1', 'n', '', '0'], {
    executeFn: () => {
      const err = new Error('检测到 Antigravity.exe 正在运行！');
      err.code = APP_RUNNING_ERROR_CODE;
      throw err;
    },
    terminateFn: () => {
      terminateCalled1 = true;
    },
  });
  assert.equal(terminateCalled1, false);
  assert.ok(out1.includes('\x1b[91m[错误] 检测到 Antigravity.exe 正在运行！\x1b[0m'));
  assert.ok(out1.includes('是否强制关闭正在运行的 Antigravity.exe 并继续？'));
  assert.ok(out1.includes('已取消操作。'));
  assert.ok(out1.includes('按回车键返回主菜单...'));

  // 场景 2：进程占用报错 -> 确认强杀(y) -> 自动终止进程并重试成功 -> 回车确认启动 -> 回车返回 -> 退出(0)
  let terminateCalled2 = false;
  let launchCalled2 = 0;
  let attempts = 0;
  const out2 = await runMenuWithInputs(['1', 'y', '', '', '0'], {
    executeFn: (_cmd, _asar, cliOpts) => {
      attempts += 1;
      if (attempts === 1) {
        const err = new Error('检测到 Antigravity.exe 正在运行！');
        err.code = APP_RUNNING_ERROR_CODE;
        throw err;
      }
      assert.equal(cliOpts.noLaunch, true);
      cliOpts.logFn('RETRY_INSTALL_OK');
      return { asarPath: 'mock.asar' };
    },
    terminateFn: () => {
      terminateCalled2 = true;
      return { terminated: true };
    },
    launchFn: (target) => {
      launchCalled2 += 1;
      return { exePath: `launched:${target}` };
    },
  });
  assert.equal(terminateCalled2, true);
  assert.equal(attempts, 2);
  assert.equal(launchCalled2, 1);
  assert.ok(out2.includes('正在结束 Antigravity.exe...'));
  assert.ok(out2.includes('RETRY_INSTALL_OK'));
  assert.ok(out2.includes('是否立即启动 Antigravity？'));
  assert.ok(out2.includes('已启动软件: launched:mock.asar'));
  assert.ok(out2.includes('按回车键返回主菜单...'));

  // 场景 3：普通报错后应等待回车才重打主菜单，不立刻刷屏
  const out3 = await runMenuWithInputs(['1', '', '0'], {
    executeFn: () => {
      throw new Error('磁盘空间不足');
    },
  });
  const errIdx = out3.indexOf(formatError('磁盘空间不足'));
  const pauseIdx = out3.indexOf('按回车键返回主菜单...', errIdx);
  const secondBannerIdx = out3.indexOf('Antigravity 2.0 简体中文汉化补丁管理工具', errIdx);
  assert.notEqual(errIdx, -1);
  assert.notEqual(pauseIdx, -1);
  assert.ok(secondBannerIdx > pauseIdx, '报错后必须等待回车暂停，不能直接刷出第二遍主菜单');

  // 场景 4：安装成功后输入 n 暂不启动 -> 回车返回 -> 退出(0)
  let launchCalled4 = 0;
  const out4 = await runMenuWithInputs(['1', 'n', '', '0'], {
    executeFn: (_cmd, _asar, cliOpts) => {
      cliOpts.logFn('INSTALL_OK');
      return { asarPath: 'mock.asar' };
    },
    launchFn: () => {
      launchCalled4 += 1;
      return { exePath: 'should-not-run' };
    },
  });
  assert.equal(launchCalled4, 0);
  assert.ok(out4.includes('是否立即启动 Antigravity？'));
  assert.ok(out4.includes('暂不启动。'));
  assert.ok(out4.includes('按回车键返回主菜单...'));
});





