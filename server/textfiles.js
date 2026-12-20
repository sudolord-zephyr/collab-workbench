/**
 * textfiles.js —— 文本文件路径规则、白名单、文件树与模板
 *
 * 通用工作台把「代码区」放宽为：`code/` 下任意层级 + 常见文本扩展名（或已知无扩展名文件）。
 * 服务端（index.js / collab.js）与测试共用本模块，避免三处规则不一致。
 */
'use strict';

const fs = require('fs');
const path = require('path');

/** 允许协同编辑/写入的文本扩展名（小写，不含点） */
const TEXT_EXTS = new Set([
  'md', 'markdown', 'mdx', 'txt', 'text', 'log',
  'csv', 'tsv', 'json', 'jsonc', 'json5', 'yml', 'yaml', 'toml', 'ini', 'conf', 'cfg', 'env', 'properties',
  'html', 'htm', 'xhtml', 'css', 'scss', 'sass', 'less',
  'js', 'mjs', 'cjs', 'jsx', 'ts', 'tsx', 'vue', 'svelte',
  'py', 'pyw', 'ipynb', 'm', 'r', 'jl', 'lua', 'pl', 'rb', 'php',
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'java', 'kt', 'kts', 'go', 'rs', 'swift', 'dart',
  'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'bat', 'cmd', 'sql', 'graphql', 'gql',
  'tex', 'sty', 'cls', 'bib', 'bst', 'cls',
  'xml', 'xsd', 'xsl', 'svg', 'mmd', 'dot', 'gv', 'gnuplot', 'plt',
  'diff', 'patch', 'gitignore', 'gitattributes', 'editorconfig', 'dockerignore',
]);

/** 没有扩展名但常见且确定是文本的文件名（小写比较） */
const TEXT_NAMES = new Set([
  'dockerfile', 'makefile', 'gnumakefile', 'cmakelists.txt', 'license', 'licence', 'readme',
  'changelog', 'contributing', 'authors', 'notice', 'procfile', 'rakefile', 'gemfile',
  '.gitignore', '.gitattributes', '.editorconfig', '.npmrc', '.nvmrc', '.prettierrc',
]);

const ILLEGAL_CHARS = /[\\/:*?"<>|\x00-\x1f]/;
const MAX_DEPTH = 8;
const MAX_PATH_LEN = 300;
const MAX_EDIT_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 2000;
const MAX_TREE_DEPTH = 8;

function isTextName(name) {
  const base = String(name || '').toLowerCase();
  if (!base) return false;
  if (TEXT_NAMES.has(base)) return true;
  const i = base.lastIndexOf('.');
  if (i <= 0 || i === base.length - 1) return false;
  return TEXT_EXTS.has(base.slice(i + 1));
}

function extOf(name) {
  const base = String(name || '').toLowerCase();
  const i = base.lastIndexOf('.');
  return i > 0 ? base.slice(i + 1) : '';
}

/** 校验单段目录 / 文件名；返回 null 表示不合法 */
function safeSegment(seg) {
  if (typeof seg !== 'string') return null;
  if (!seg || seg.length > 80) return null;
  if (ILLEGAL_CHARS.test(seg)) return null;
  if (seg === '.' || seg === '..') return null;
  if (/[ .]$/.test(seg)) return null; // Windows 不允许结尾空格/点
  return seg;
}

/**
 * 校验 `code/<多级>/<文件名>`，返回规范化后的 rel 或 null。
 * 只允许 code/ 前缀；最后一段必须是文本文件（白名单扩展名或已知无扩展名文件）。
 */
function safeCodeRel(rel) {
  if (typeof rel !== 'string') return null;
  let r = rel.replace(/\\/g, '/').trim();
  if (!r || r.length > MAX_PATH_LEN) return null;
  if (r.startsWith('/') || /^[a-zA-Z]:/.test(r)) return null;
  const parts = r.split('/');
  if (parts[0] !== 'code') return null;
  if (parts.length < 2 || parts.length - 1 > MAX_DEPTH) return null;
  for (let i = 0; i < parts.length; i++) {
    if (!safeSegment(parts[i])) return null;
  }
  if (!isTextName(parts[parts.length - 1])) return null;
  return parts.join('/');
}

/** 校验 `code/<多级目录>`（新建文件夹用） */
function safeCodeDir(rel) {
  if (typeof rel !== 'string') return null;
  let r = rel.replace(/\\/g, '/').trim();
  if (!r || r.length > MAX_PATH_LEN) return null;
  if (r.startsWith('/') || /^[a-zA-Z]:/.test(r)) return null;
  const parts = r.split('/');
  if (parts[0] !== 'code') return null;
  if (parts.length < 2 || parts.length > MAX_DEPTH) return null;
  for (const p of parts) if (!safeSegment(p)) return null;
  return parts.join('/');
}

/** 只读材料：`materials/<任意层级>/<任意文件>`（不允许写） */
function safeMaterialRel(rel) {
  if (typeof rel !== 'string') return null;
  let r = rel.replace(/\\/g, '/').trim();
  if (!r || r.length > MAX_PATH_LEN) return null;
  if (r.startsWith('/') || /^[a-zA-Z]:/.test(r)) return null;
  const parts = r.split('/');
  if (parts[0] !== 'materials') return null;
  if (parts.length < 2 || parts.length - 1 > MAX_DEPTH) return null;
  for (const p of parts) if (!safeSegment(p)) return null;
  return parts.join('/');
}

/** 旧版论文区（兼容读取）：paper/<单层>/<py|m|md|tex> */
function safePaperRel(rel) {
  if (typeof rel !== 'string') return null;
  const r = rel.replace(/\\/g, '/').trim();
  if (!/^paper\/[^/]+\.(py|m|md|tex)$/.test(r)) return null;
  if (r.includes('..')) return null;
  return r;
}

/** 旧版论文区任意文本文件（只读查看，不用于协同写） */
function safePaperReadRel(rel) {
  if (typeof rel !== 'string') return null;
  const r = rel.replace(/\\/g, '/').trim();
  if (!r || r.length > MAX_PATH_LEN) return null;
  if (r.startsWith('/') || /^[a-zA-Z]:/.test(r)) return null;
  const parts = r.split('/');
  if (parts[0] !== 'paper' || parts.length !== 2) return null;
  if (!safeSegment(parts[1])) return null;
  if (!isTextName(parts[1])) return null;
  return r;
}

/** 只读材料区中的文本文件（只读查看；PDF/图片等二进制不在此列） */
function safeMaterialReadRel(rel) {
  const m = safeMaterialRel(rel);
  if (!m) return null;
  const name = m.split('/').pop();
  return isTextName(name) ? m : null;
}

/** 可读文本：code 文本 / paper 文本 / materials 文本（均只读路由读取；写操作仍只允许 code） */
function safeReadRel(rel) {
  return safeCodeRel(rel) || safePaperRel(rel) || safePaperReadRel(rel) || safeMaterialReadRel(rel);
}

/** 新建文件模板 */
function templateFor(rel) {
  const ext = extOf(rel);
  if (ext === 'py') return '# 新建 Python 脚本（队友可同时编辑）\nprint("hello")\n';
  if (ext === 'm') return '% 新建 MATLAB 脚本（队友可同时编辑）\ndisp("hello");\n';
  if (ext === 'md' || ext === 'markdown' || ext === 'mdx') return '# 新建文档\n\n> 全队实时协同编辑。\n\n';
  if (ext === 'tex') return '\\documentclass{article}\n\\begin{document}\nHello.\n\\end{document}\n';
  if (ext === 'json' || ext === 'jsonc') return '{\n  \n}\n';
  if (ext === 'yml' || ext === 'yaml') return '# yaml\n';
  if (ext === 'csv' || ext === 'tsv') return '';
  if (ext === 'html' || ext === 'htm') return '<!doctype html>\n<html>\n<head><meta charset="utf-8" /><title>新建页面</title></head>\n<body>\n\n</body>\n</html>\n';
  if (ext === 'sh' || ext === 'bash') return '#!/usr/bin/env bash\nset -euo pipefail\n\n';
  if (ext === 'ps1') return '# PowerShell\n';
  if (ext === 'sql') return '-- SQL\n';
  if (ext === 'css' || ext === 'scss') return '/* styles */\n';
  if (ext === 'js' || ext === 'mjs' || ext === 'cjs' || ext === 'ts' || ext === 'tsx' || ext === 'jsx') return '// 新建脚本\n\n';
  return '';
}

/** 递归列出某目录（跳过隐藏/临时目录），返回 { name, rel, size } 与目录节点 */
function listDir(absRoot, relRoot, depth, budget) {
  const out = { dirs: [], files: [] };
  if (depth > MAX_TREE_DEPTH) return out;
  let ents;
  try {
    ents = fs.readdirSync(absRoot, { withFileTypes: true });
  } catch {
    return out;
  }
  ents.sort((a, b) => {
    if (a.isDirectory() !== b.isDirectory()) return a.isDirectory() ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh-Hans-CN');
  });
  for (const e of ents) {
    if (budget.left <= 0) break;
    const name = e.name;
    if (name.startsWith('.') || name === 'node_modules' || name === '__pycache__') continue;
    const abs = path.join(absRoot, name);
    const rel = `${relRoot}/${name}`;
    if (e.isDirectory()) {
      budget.left--;
      const sub = listDir(abs, rel, depth + 1, budget);
      out.dirs.push({ type: 'dir', name, rel, children: { dirs: sub.dirs, files: sub.files } });
    } else if (e.isFile()) {
      budget.left--;
      let size = 0;
      try { size = fs.statSync(abs).size; } catch { /* ignore */ }
      out.files.push({ type: 'file', name, rel, size, text: isTextName(name) });
    }
  }
  return out;
}

/** 工作区文件树（code 可写；materials 只读；paper 仅兼容展示） */
function listTree(workspaceRoot) {
  const groups = [];
  const budget = { left: MAX_TREE_ENTRIES };
  const codeAbs = path.join(workspaceRoot, 'code');
  if (fs.existsSync(codeAbs)) {
    const code = listDir(codeAbs, 'code', 1, budget);
    groups.push({ dir: 'code', label: '代码与文本', writable: true, dirs: code.dirs, files: code.files });
  }
  const matAbs = path.join(workspaceRoot, 'materials');
  if (fs.existsSync(matAbs)) {
    const mat = listDir(matAbs, 'materials', 1, budget);
    groups.push({ dir: 'materials', label: '材料（只读）', writable: false, dirs: mat.dirs, files: mat.files });
  }
  const paperAbs = path.join(workspaceRoot, 'paper');
  if (fs.existsSync(paperAbs)) {
    const files = [];
    try {
      for (const e of fs.readdirSync(paperAbs, { withFileTypes: true })) {
        if (!e.isFile() || e.name.startsWith('.')) continue;
        files.push({ type: 'file', name: e.name, rel: `paper/${e.name}`, size: fs.statSync(path.join(paperAbs, e.name)).size, text: isTextName(e.name) });
      }
    } catch { /* ignore */ }
    if (files.length) {
      files.sort((a, b) => a.name.localeCompare(b.name, 'zh-Hans-CN'));
      groups.push({ dir: 'paper', label: '旧论文文件（只读）', writable: false, dirs: [], files });
    }
  }
  return groups;
}

module.exports = {
  TEXT_EXTS,
  TEXT_NAMES,
  MAX_EDIT_BYTES,
  MAX_TREE_ENTRIES,
  isTextName,
  extOf,
  safeCodeRel,
  safeCodeDir,
  safeMaterialRel,
  safePaperRel,
  safePaperReadRel,
  safeMaterialReadRel,
  safeReadRel,
  templateFor,
  listTree,
};
