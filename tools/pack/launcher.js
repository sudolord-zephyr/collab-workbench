#!/usr/bin/env node
/**
 * 工作台 · 单文件入口
 *
 * 两种角色：
 *   1) 普通启动（双击 exe）→ 管家进程（管理页：创建工作台/启动/停止/归档）
 *   2) --internal-server（由管家派生的子进程）→ 直接运行单个工作台服务
 *
 * 参数见 `工作台.exe --help`。
 */
'use strict';

if (process.argv.includes('--internal-server') || process.env.MW_ROLE === 'child') {
  // 子进程：环境变量已由管家注入（MW_WORKSPACE / MATHWORK_SHARE / MW_RUNTIME_DIR / MW_CODE / PORT ...）
  require('../../server/index.js');
} else {
  // 管家进程
  require('../../server/control/supervisor.js');
}