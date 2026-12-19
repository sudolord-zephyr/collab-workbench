/**
 * monacoSetup.ts —— Monaco 运行环境（worker / 基础语言 / MATLAB 高亮）
 *
 * 从 main.tsx 迁出：只有真正用到编辑器的模块（Editor，经 React.lazy 动态加载）
 * 才会引入本文件，从而让 Monaco 从首屏 entry chunk 中剥离，落在可长期缓存的独立 chunk。
 */
import 'monaco-editor/esm/vs/basic-languages/python/python.contribution';
import 'monaco-editor/esm/vs/basic-languages/markdown/markdown.contribution';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';
import { registerMatlab } from '../matlab';

let ready = false;

/** 幂等初始化：设置 worker 工厂并注册 MATLAB 语言 */
export function ensureMonacoEnv(): void {
  if (ready) return;
  ready = true;
  // 全部语言由单一 editor worker 支撑（python/matlab/md/tex 均为轻量高亮）
  (self as any).MonacoEnvironment = {
    getWorker: () => new editorWorker(),
  };
  registerMatlab();
}