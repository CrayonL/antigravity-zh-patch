/**
 * 文件用途：Antigravity 2.0 中文汉化补丁主控程序（支持安装、更新、还原与状态查询）。
 * 核心职责：执行进程占用校验、原始 app.asar 备份与版本比对、补丁注入及原子还原。
 */

'use strict';

const fs = require('fs');
const path = require('path');
const vm = require('vm');
const readline = require('readline/promises');
const { execFileSync } = require('child_process');
const { parseAsarHeader, readAsarFile, rewriteAsar } = require('./asarCodec');
const { buildInlinePreloadBundle } = require('./zhInjector');
const { locateAntigravityApp, launchAntigravity, terminateAntigravity } = require('./appLocator');
const {
  buildPatchedTray,
  buildPatchedMain,
  buildPatchedMenu,
  buildPatchedIpcHandlers,
} = require('./nativePatch');
const zhDict = require('./zhDict');

// 默认安装路径与 ASAR 内部目标路径常量
const DEFAULT_ASAR_PATH = path.join(process.env.LOCALAPPDATA || '', 'Programs', 'antigravity', 'resources', 'app.asar');
const BACKUP_SUFFIX = '.orig.bak';
const TARGET_PROCESS_NAME = 'Antigravity.exe';
const PRELOAD_REL_PATH = 'dist/preload.js';
const TRAY_REL_PATH = 'dist/tray.js';
const MAIN_REL_PATH = 'dist/main.js';
const MENU_REL_PATH = 'dist/menu.js';
const IPC_REL_PATH = 'dist/ipcHandlers.js';
const DICT_REL_PATH = 'dist/zhDict.js';
const PKG_REL_PATH = 'package.json';
const PROCESS_CHECK_TIMEOUT_MS = 5000;
const APP_RUNNING_ERROR_CODE = 'ERR_APP_RUNNING';
const ANSI = Object.freeze({ red: '\x1b[91m', green: '\x1b[92m', yellow: '\x1b[93m', reset: '\x1b[0m' });

// 补丁起止标记，保证重复安装幂等且可精确识别
const PATCH_MARKER_START = '// === ANTIGRAVITY_ZH_PATCH_START ===';
const PATCH_MARKER_END = '// === ANTIGRAVITY_ZH_PATCH_END ===';

/**
 * 检测 Windows 系统中 Antigravity.exe 是否仍在运行。
 * @returns {boolean}
 */
function isAppRunning() {
  if (process.platform !== 'win32') {
    return false;
  }
  const output = execFileSync(
    'tasklist',
    ['/FI', `IMAGENAME eq ${TARGET_PROCESS_NAME}`, '/NH'],
    { encoding: 'utf8', timeout: PROCESS_CHECK_TIMEOUT_MS }
  );
  return output.toLowerCase().includes(TARGET_PROCESS_NAME.toLowerCase());
}

/**
 * 读取 ASAR 内部 package.json 的版本号，用于检测软件是否已自动更新。
 * @param {string} asarPath ASAR 文件路径
 * @returns {string}
 */
function readAsarAppVersion(asarPath) {
  const pkgBuf = readAsarFile(asarPath, PKG_REL_PATH);
  const pkg = JSON.parse(pkgBuf.toString('utf8'));
  return String(pkg.version || 'unknown');
}

/**
 * 检查指定 ASAR 文件是否已注入汉化补丁标记。
 * @param {string} asarPath ASAR 文件路径
 * @returns {boolean}
 */
function isAsarPatched(asarPath) {
  const preloadText = readAsarFile(asarPath, PRELOAD_REL_PATH).toString('utf8');
  return preloadText.includes(PATCH_MARKER_START) && preloadText.includes(PATCH_MARKER_END);
}

/**
 * 生成内联中文渲染层 IIFE 后的 dist/preload.js 内容（零本地 require，支持幂等覆写）。
 * @param {string} preloadText 原始或已打补丁的 preload.js 源码
 * @returns {string}
 */
function buildPatchedPreload(preloadText) {
  const startIdx = preloadText.indexOf(PATCH_MARKER_START);
  const endIdx = preloadText.indexOf(PATCH_MARKER_END);
  let cleanText = preloadText;
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = preloadText.slice(0, startIdx).trimEnd();
    const after = preloadText.slice(endIdx + PATCH_MARKER_END.length).trimStart();
    cleanText = after ? `${before}\n${after}` : before;
  }
  const hookBlock = ['', PATCH_MARKER_START, buildInlinePreloadBundle(zhDict), PATCH_MARKER_END, ''].join('\n');
  return `${cleanText.trimEnd()}\n${hookBlock}`;
}

/**
 * 校验生成的 JS 文本语法是否合法，防止写入存在语法错误的代码。
 * @param {string} code JS 源代码
 * @param {string} filename 用于报错定位的文件名
 */
function assertValidJsSyntax(code, filename) {
  new vm.Script(code, { filename });
}

/**
 * 确定并准备用于打补丁的干净源备份文件路径。
 * @param {string} asarPath 目标 app.asar 路径
 * @param {string} backupPath 备份 app.asar.orig.bak 路径
 * @returns {string} 作为构建基准的干净源文件路径
 */
function ensureCleanBackup(asarPath, backupPath) {
  const currentlyPatched = isAsarPatched(asarPath);
  const backupExists = fs.existsSync(backupPath);

  if (!backupExists) {
    if (currentlyPatched) {
      throw new Error('当前 app.asar 已打补丁但缺少原始备份文件，请先重装或恢复原版');
    }
    fs.copyFileSync(asarPath, backupPath);
    return backupPath;
  }

  // 若软件已自动更新为未打补丁的新版本，则刷新原始备份避免回退旧版
  if (!currentlyPatched) {
    const curVer = readAsarAppVersion(asarPath);
    const bakVer = readAsarAppVersion(backupPath);
    if (curVer !== bakVer) {
      fs.copyFileSync(asarPath, backupPath);
    }
  }
  return backupPath;
}

/**
 * 解析目标 app.asar 路径：优先使用显式路径，否则自动检索本机 Antigravity 安装目录。
 * @param {string | undefined} explicitPath 显式传入的路径
 * @param {() => ({ asarPath: string } | null)} [locateFn] 可注入路径检索函数
 * @returns {string}
 */
function resolveTargetAsarPath(explicitPath, locateFn = locateAntigravityApp) {
  if (explicitPath) {
    return explicitPath;
  }
  const located = locateFn();
  return located ? located.asarPath : DEFAULT_ASAR_PATH;
}

/**
 * 查询目标 app.asar 的当前版本、备份状态与补丁安装状态。
 * @param {string} [asarPath] 可选自定义 app.asar 路径（省略时自动检索）
 * @returns {{ asarPath: string, exists: boolean, version: string, patched: boolean, hasBackup: boolean }}
 */
function getPatchStatus(asarPath) {
  const targetPath = resolveTargetAsarPath(asarPath);
  const backupPath = `${targetPath}${BACKUP_SUFFIX}`;
  if (!fs.existsSync(targetPath)) {
    return {
      asarPath: targetPath,
      exists: false,
      version: 'N/A',
      patched: false,
      hasBackup: fs.existsSync(backupPath),
    };
  }
  return {
    asarPath: targetPath,
    exists: true,
    version: readAsarAppVersion(targetPath),
    patched: isAsarPatched(targetPath),
    hasBackup: fs.existsSync(backupPath),
  };
}

/**
 * 从干净源 ASAR 中构建并通过语法校验的补丁文件映射。
 * @param {string} cleanSourcePath 未打补丁的原始 ASAR 路径
 * @returns {{ updates: Record<string, string>, trayPatched: boolean, mainPatched: boolean, menuPatched: boolean, ipcPatched: boolean }}
 */
function buildAsarUpdates(cleanSourcePath) {
  const origPreload = readAsarFile(cleanSourcePath, PRELOAD_REL_PATH).toString('utf8');
  const origTray = readAsarFile(cleanSourcePath, TRAY_REL_PATH).toString('utf8');
  const origMain = readAsarFile(cleanSourcePath, MAIN_REL_PATH).toString('utf8');
  const origMenu = readAsarFile(cleanSourcePath, MENU_REL_PATH).toString('utf8');
  const origIpc = readAsarFile(cleanSourcePath, IPC_REL_PATH).toString('utf8');
  const dictSource = fs.readFileSync(path.join(__dirname, 'zhDict.js'), 'utf8');

  const patchedPreload = buildPatchedPreload(origPreload);
  const trayResult = buildPatchedTray(origTray);
  const mainResult = buildPatchedMain(origMain);
  const menuResult = buildPatchedMenu(origMenu);
  const ipcResult = buildPatchedIpcHandlers(origIpc);

  assertValidJsSyntax(patchedPreload, PRELOAD_REL_PATH);
  assertValidJsSyntax(trayResult.content, TRAY_REL_PATH);
  assertValidJsSyntax(mainResult.content, MAIN_REL_PATH);
  assertValidJsSyntax(menuResult.content, MENU_REL_PATH);
  assertValidJsSyntax(ipcResult.content, IPC_REL_PATH);
  assertValidJsSyntax(dictSource, DICT_REL_PATH);

  const updates = { [PRELOAD_REL_PATH]: patchedPreload };
  if (trayResult.matched) {
    updates[TRAY_REL_PATH] = trayResult.content;
  }
  if (mainResult.matched) {
    updates[MAIN_REL_PATH] = mainResult.content;
  }
  if (menuResult.matched) {
    updates[MENU_REL_PATH] = menuResult.content;
  }
  if (ipcResult.matched) {
    updates[IPC_REL_PATH] = ipcResult.content;
    updates[DICT_REL_PATH] = dictSource;
  }
  return {
    updates,
    trayPatched: trayResult.matched,
    mainPatched: mainResult.matched,
    menuPatched: menuResult.matched,
    ipcPatched: ipcResult.matched,
  };
}

/**
 * 安装或更新中文汉化补丁到指定或自动检索到的 app.asar，可选完成后自动拉起软件。
 * @param {object} [options] 配置项（asarPath / autoLaunch / skipProcessCheck / checkRunning / locateFn / launchFn）
 * @returns {object}
 */
function installPatch(options = {}) {
  const checkRunning = options.checkRunning || isAppRunning;
  if (!options.skipProcessCheck && checkRunning()) {
    throw createAppRunningError('试');
  }
  const asarPath = resolveTargetAsarPath(options.asarPath, options.locateFn);
  if (!fs.existsSync(asarPath)) {
    throw new Error(`未找到目标文件（自动检索与默认路径均不存在）: ${asarPath}`);
  }

  const backupPath = `${asarPath}${BACKUP_SUFFIX}`;
  const cleanSourcePath = ensureCleanBackup(asarPath, backupPath);
  const version = readAsarAppVersion(cleanSourcePath);
  const { updates, trayPatched, mainPatched, menuPatched, ipcPatched } = buildAsarUpdates(cleanSourcePath);

  const result = rewriteAsar({ sourcePath: cleanSourcePath, targetPath: asarPath, updates });
  // 回读校验确保新生成的 ASAR 完整可读
  if (!isAsarPatched(asarPath)) {
    throw new Error('补丁写入后回读校验失败，未检测到补丁标记');
  }
  let launchedExePath = null;
  if (options.autoLaunch) {
    const launchFn = options.launchFn || launchAntigravity;
    launchedExePath = launchFn(asarPath).exePath;
  }
  return {
    asarPath,
    version,
    backupPath,
    trayPatched,
    mainPatched,
    menuPatched,
    ipcPatched,
    updatedCount: result.updatedCount,
    launchedExePath,
  };
}

/**
 * 从原始备份文件无损还原官方 app.asar。
 * @param {{ asarPath?: string, skipProcessCheck?: boolean, checkRunning?: () => boolean, locateFn?: Function }} [options]
 * @returns {{ asarPath: string, version: string }}
 */
function restorePatch(options = {}) {
  const checkRunning = options.checkRunning || isAppRunning;
  if (!options.skipProcessCheck && checkRunning()) {
    throw createAppRunningError('还原');
  }
  const asarPath = resolveTargetAsarPath(options.asarPath, options.locateFn);
  const backupPath = `${asarPath}${BACKUP_SUFFIX}`;
  if (!fs.existsSync(backupPath)) {
    throw new Error(`未找到原始备份文件，无法还原: ${backupPath}`);
  }
  // 还原前校验备份头部完整
  parseAsarHeader(backupPath);
  fs.copyFileSync(backupPath, asarPath);
  const version = readAsarAppVersion(asarPath);
  fs.unlinkSync(backupPath);
  return { asarPath, version };
}

/**
 * 统一按 NO_COLOR 开关为终端输出附加 ANSI 颜色。
 * @param {string} code ANSI 颜色前缀
 * @param {string} text 原始文本
 * @returns {string}
 */
const colorize = (code, text) => (process.env.NO_COLOR ? text : `${code}${text}${ANSI.reset}`);

/**
 * 构造带高亮红色的错误提示文本。
 * @param {string} message 原始错误描述
 * @returns {string}
 */
function formatError(message) {
  return colorize(ANSI.red, `[错误] ${message}`);
}

/**
 * 构造标识进程占用的错误对象，便于交互模式提供一键结束进程选项。
 * @param {string} actionHint 操作结尾提示词（如“试”或“还原”）
 * @returns {Error & { code: string }}
 */
function createAppRunningError(actionHint) {
  const err = new Error(`检测到 ${TARGET_PROCESS_NAME} 正在运行！请先彻底退出软件（含右下角系统托盘）后再${actionHint}。`);
  err.code = APP_RUNNING_ERROR_CODE;
  return err;
}

/**
 * 打印交互式中文管理工具主菜单，并展示自动检索到的目标路径。
 * @param {string} detectedPath 当前目标 app.asar 路径
 * @param {(line?: string) => void} [logFn] 输出函数
 */
function printMenuBanner(detectedPath, logFn = console.log) {
  logFn('\n========================================================');
  logFn('  Antigravity 2.0 简体中文汉化补丁管理工具');
  logFn('========================================================');
  logFn(`目标路径: ${detectedPath}`);
  logFn('提示：安装或还原前请彻底退出 Antigravity（或按提示自动关闭）。\n');
  logFn('  [1] 自动检索并安装 / 更新汉化补丁');
  logFn('  [2] 一键还原官方原版');
  logFn('  [3] 查看当前补丁状态');
  logFn('  [0] 退出\n');
}

/**
 * 执行单条 CLI 指令并向控制台打印中文结果。
 * @param {string} cmd 子命令名称（install / restore / status）
 * @param {string | undefined} asarPath 目标 app.asar 路径（未传则自动检索）
 * @param {{ noLaunch?: boolean, logFn?: (line: string) => void }} [cliOpts] 命令行行为选项
 */
function executeCommand(cmd, asarPath, cliOpts = {}) {
  const log = cliOpts.logFn || console.log;
  if (cmd === 'status') {
    const st = getPatchStatus(asarPath);
    log(`目标文件: ${st.asarPath}\n文件存在: ${st.exists ? '是' : '否'}\n应用版本: ${st.version}`);
    log(`补丁状态: ${st.patched ? '已安装中文补丁' : '官方原版（未安装）'}\n原始备份: ${st.hasBackup ? '存在 (.orig.bak)' : '无'}`);
    return;
  }
  if (cmd === 'install') {
    const res = installPatch({ asarPath, autoLaunch: !cliOpts.noLaunch });
    log(colorize(ANSI.green, `中文补丁安装成功！应用版本: ${res.version}`));
    log(`目标路径: ${res.asarPath}`);
    log(`已更新内部文件数: ${res.updatedCount}（托盘计数: ${res.trayPatched ? '已应用' : '跳过'}，托盘/主菜单: ${res.mainPatched && res.menuPatched ? '已应用' : '部分跳过'}，右键菜单: ${res.ipcPatched ? '已应用' : '跳过'}）`);
    log(`原始备份已保存至: ${res.backupPath}`);
    if (res.launchedExePath) log(`已自动打开软件: ${res.launchedExePath}`);
    return res;
  }
  if (cmd === 'restore') {
    const res = restorePatch({ asarPath });
    log(colorize(ANSI.green, `已无损还原官方原版！应用版本: ${res.version}`));
    log(`目标文件: ${res.asarPath}`);
    return res;
  }
  throw new Error('用法: node patcher.js <install|restore|status|interactive> [--asar <路径>] [--no-launch]');
}

/**
 * 安全读取单行用户输入，流关闭或中断时返回 null。
 * @param {import('readline/promises').Interface} rl readline 接口实例
 * @param {string} promptText 提示语
 * @returns {Promise<string | null>}
 */
async function askLine(rl, promptText) {
  try {
    return (await rl.question(promptText)).trim();
  } catch (_err) {
    return null;
  }
}

/**
 * 安装或还原成功后询问用户是否立即启动软件，默认直接回车启动。
 * @param {import('readline/promises').Interface} rl readline 接口实例
 * @param {string} targetAsar 目标 app.asar 路径
 * @param {{ launchFn: Function, logOut: Function, logErr: Function }} ctx
 */
async function promptLaunch(rl, targetAsar, ctx) {
  const ans = await askLine(rl, colorize(ANSI.yellow, `\n是否立即启动 ${TARGET_PROCESS_NAME.replace('.exe', '')}？(Y/n，直接回车启动): `));
  if (ans === null || ans.toLowerCase() === 'n' || ans.toLowerCase() === 'no') {
    ctx.logOut('暂不启动。');
    return;
  }
  try {
    const launched = ctx.launchFn(targetAsar);
    ctx.logOut(`已启动软件: ${launched.exePath}`);
  } catch (err) {
    ctx.logErr(formatError(err.message));
  }
}

/**
 * 执行选定的交互操作；若遇进程占用则红色报错并询问是否结束进程后继续。
 * @param {import('readline/promises').Interface} rl readline 接口实例
 * @param {{ cmd: string, asarPath?: string, cliOpts: object, executeFn: Function, terminateFn: Function, launchFn: Function, logOut: Function, logErr: Function }} ctx
 */
async function runActionWithKillPrompt(rl, ctx) {
  const { cmd, asarPath, cliOpts, executeFn, terminateFn, logOut, logErr } = ctx;
  const execOpts = { ...cliOpts, noLaunch: true };
  let actionResult = null;
  try {
    actionResult = executeFn(cmd, asarPath, execOpts);
  } catch (err) {
    logErr(formatError(err.message));
    if (err.code !== APP_RUNNING_ERROR_CODE || (cmd !== 'install' && cmd !== 'restore')) {
      await askLine(rl, '\n按回车键返回主菜单...');
      return;
    }
    const confirm = await askLine(rl, colorize(ANSI.yellow, `是否强制关闭正在运行的 ${TARGET_PROCESS_NAME} 并继续？(y/N，直接回车取消): `));
    if (!confirm || (confirm.toLowerCase() !== 'y' && confirm.toLowerCase() !== 'yes')) {
      logOut('已取消操作。');
      await askLine(rl, '\n按回车键返回主菜单...');
      return;
    }
    try {
      logOut(`正在结束 ${TARGET_PROCESS_NAME}...`);
      terminateFn({ isRunningFn: isAppRunning });
      actionResult = executeFn(cmd, asarPath, execOpts);
    } catch (retryErr) {
      logErr(formatError(retryErr.message));
    }
  }
  if (actionResult && !cliOpts.noLaunch && (cmd === 'install' || cmd === 'restore')) {
    await promptLaunch(rl, actionResult.asarPath || resolveTargetAsarPath(asarPath), ctx);
  }
  await askLine(rl, '\n按回车键返回主菜单...');
}

/**
 * 启动基于 Node.js readline 的 UTF-8 交互式中文菜单，规避 cmd.exe 乱码与跳转错位。
 * @param {string | undefined} asarPath 目标 app.asar 路径
 * @param {object} [cliOpts] 命令行行为与测试注入选项
 * @returns {Promise<void>}
 */
async function runInteractiveMenu(asarPath, cliOpts = {}) {
  const out = cliOpts.output || process.stdout;
  const errOut = cliOpts.errOutput || cliOpts.output || process.stderr;
  const logOut = (line = '') => out.write(`${line}\n`);
  const logErr = (line) => errOut.write(`${line}\n`);
  const rl = readline.createInterface({ input: cliOpts.input || process.stdin, output: out });
  const choiceToCmd = Object.freeze({ '1': 'install', '2': 'restore', '3': 'status' });
  const resolved = resolveTargetAsarPath(asarPath);
  const displayPath = fs.existsSync(resolved) ? `${resolved}（已自动检测）` : '未自动检测到，请安装客户端或用 --asar 指定';
  const execCtx = { asarPath, cliOpts: { ...cliOpts, logFn: logOut }, executeFn: cliOpts.executeFn || executeCommand, terminateFn: cliOpts.terminateFn || terminateAntigravity, launchFn: cliOpts.launchFn || launchAntigravity, logOut, logErr };
  try {
    while (true) {
      printMenuBanner(displayPath, logOut);
      const choice = await askLine(rl, '请输入操作编号并按回车: ');
      if (choice === null || choice === '0') {
        logOut('已退出管理工具。');
        break;
      }
      const cmd = choiceToCmd[choice];
      if (!cmd) {
        logOut(colorize(ANSI.yellow, '[提示] 无效编号，请输入 0 / 1 / 2 / 3。'));
        await askLine(rl, '\n按回车键返回主菜单...');
        continue;
      }
      logOut('');
      await runActionWithKillPrompt(rl, { ...execCtx, cmd });
    }
  } finally {
    rl.close();
  }
}

/**
 * 解析命令行参数并执行对应子命令（install / restore / status / interactive）。
 * @param {string[]} argv 命令行参数数组
 * @returns {Promise<void>}
 */
async function runCli(argv) {
  const cmd = argv[0];
  const asarFlagIdx = argv.indexOf('--asar');
  const asarPath = asarFlagIdx !== -1 ? argv[asarFlagIdx + 1] : undefined;
  const cliOpts = { noLaunch: argv.includes('--no-launch') };
  if (cmd === 'interactive') {
    await runInteractiveMenu(asarPath, cliOpts);
    return;
  }
  executeCommand(cmd, asarPath, cliOpts);
}

if (require.main === module) {
  runCli(process.argv.slice(2)).catch((err) => {
    console.error(formatError(err.message));
    process.exitCode = 1;
  });
}

module.exports = Object.freeze({
  DEFAULT_ASAR_PATH, BACKUP_SUFFIX, PATCH_MARKER_START, PATCH_MARKER_END, APP_RUNNING_ERROR_CODE,
  formatError, resolveTargetAsarPath, buildPatchedPreload, buildPatchedTray, buildPatchedMain,
  buildPatchedMenu, buildPatchedIpcHandlers, getPatchStatus, installPatch, restorePatch, runInteractiveMenu,
});
