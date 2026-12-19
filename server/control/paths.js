/**
 * paths.js —— 多工作台（Hub）路径与环境约定
 *
 * 布局（exe 同级）：
 *   数据\control\workspaces.json     工作台注册表
 *   数据\control\admin-code.txt      管理口令
 *   数据\control\control-secret.json 管理会话签名密钥
 *   数据\control\bin\cloudflared.exe 共享的 cloudflared（首次公网时释放）
 *   数据\control\run\pids.json       运行中的子进程/隧道（自愈）
 *
 * 工作台目录：<root>\<工作台名称>\
 *
 * 通用工作台默认布局：D:\Projects\工作台\{工作台.exe, 数据, 工作区, 材料, 归档}
 */
'use strict';

const path = require('path');
const fs = require('fs');
const os = require('os');

const isPkg = !!process.pkg;
// pkg 内 __dirname 是快照路径，exe 同级目录要用 execPath 推
const APP_ROOT = isPkg ? path.dirname(process.execPath) : path.resolve(__dirname, '..', '..');

const DEFAULT_DATA_DIR = path.join(APP_ROOT, '数据');
const DEFAULT_WORKSPACE_ROOT = process.platform === 'win32'
  ? 'D:\\Projects\\工作台\\工作区'
  : path.join(os.homedir(), 'Projects', '工作台', '工作区');
const DEFAULT_ARCHIVE_DIR = process.platform === 'win32'
  ? 'D:\\Projects\\工作台\\归档'
  : path.join(os.homedir(), 'Projects', '工作台', '归档');

// 材料型工作台（旧称比赛型）落到独立目录，避免和普通工作台混在一起
const DEFAULT_COMPETITION_ROOT = process.platform === 'win32'
  ? 'D:\\Projects\\工作台\\材料'
  : path.join(os.homedir(), 'Projects', '工作台', '材料');

function resolveDataDir(v) {
  const dir = v ? path.resolve(v) : DEFAULT_DATA_DIR;
  return dir;
}

function resolveRoot(v) {
  const raw = v || process.env.MW_WORKSPACE_ROOT || DEFAULT_WORKSPACE_ROOT;
  return path.resolve(raw);
}

function resolveArchiveDir(v) {
  const raw = v || process.env.MW_ARCHIVE_DIR || DEFAULT_ARCHIVE_DIR;
  return path.resolve(raw);
}

function resolveCompetitionRoot(v) {
  const raw = v || process.env.MW_COMPETITION_ROOT || DEFAULT_COMPETITION_ROOT;
  return path.resolve(raw);
}

function controlDir(dataDir) {
  return path.join(dataDir, 'control');
}

function adminCodeFile(dataDir) {
  return path.join(controlDir(dataDir), 'admin-code.txt');
}

function secretFile(dataDir) {
  return path.join(controlDir(dataDir), 'control-secret.json');
}

function registryFile(dataDir) {
  return path.join(controlDir(dataDir), 'workspaces.json');
}

function runDir(dataDir) {
  return path.join(controlDir(dataDir), 'run');
}

function binDir(dataDir) {
  return path.join(controlDir(dataDir), 'bin');
}

/** 数据目录/子目录可写性检查；返回 {ok, msg} */
function ensureWritableDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.mw-write-test-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    try { fs.unlinkSync(probe); } catch { /* 杀软占用可忽略 */ }
    return { ok: true };
  } catch (e) {
    return { ok: false, msg: `目录不可写：${dir}（${e.code || e.message}）` };
  }
}

module.exports = {
  isPkg,
  APP_ROOT,
  DEFAULT_DATA_DIR,
  DEFAULT_WORKSPACE_ROOT,
  DEFAULT_ARCHIVE_DIR,
  DEFAULT_COMPETITION_ROOT,
  resolveDataDir,
  resolveRoot,
  resolveArchiveDir,
  resolveCompetitionRoot,
  controlDir,
  adminCodeFile,
  secretFile,
  registryFile,
  runDir,
  binDir,
  ensureWritableDir,
};