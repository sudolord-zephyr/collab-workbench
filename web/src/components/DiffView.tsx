/**
 * DiffView.tsx —— unified diff 行级渲染（specs/001-graphical-git T004）
 *
 * 输入服务端 `GitDiff.text`（git diff 输出，可能带 diff --git / index / --- +++ 头），
 * 输出两列行号 + 新增/删除/上下文行；二进制或超限时按契约提示不可预览。
 */
import React, { useMemo } from 'react';
import type { GitDiff } from '../lib/git';

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'hunk' | 'meta';

export interface DiffLine {
  kind: DiffLineKind;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

const META_HEAD = /^(diff --git |index |old mode |new mode |similarity index |dissimilarity index |rename from |rename to |new file mode |deleted file mode )/;
const FILE_HEAD = /^(--- |\+\+\+ )/;
const HUNK_HEAD = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/**
 * 宽容解析 unified diff：
 * - 忽略文件级头（diff --git / index / --- / +++ …）；
 * - `@@ -a,b +c,d @@` 重置两列行号；
 * - 容忍服务端只返回 hunk 正文（无 @@ 头）的情况，按 1 起始编号；
 * - `\ No newline at end of file` 作为注释行。
 */
export function parseUnifiedDiff(text: string): DiffLine[] {
  const src = String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (!src) return [];
  const raw = src.split('\n');
  // 末尾换行会多出一个空元素，去掉；hunk 内的空行由行首空格表达
  if (raw.length && raw[raw.length - 1] === '') raw.pop();

  const out: DiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  let inHunk = false;

  for (const line of raw) {
    const hm = HUNK_HEAD.exec(line);
    if (hm) {
      oldNo = Number(hm[1]) || 1;
      newNo = Number(hm[3]) || 1;
      inHunk = true;
      out.push({ kind: 'hunk', oldNo: null, newNo: null, text: line });
      continue;
    }

    if (!inHunk) {
      if (META_HEAD.test(line) || FILE_HEAD.test(line)) {
        out.push({ kind: 'meta', oldNo: null, newNo: null, text: line });
        continue;
      }
      if (line.startsWith('\\')) {
        out.push({ kind: 'meta', oldNo: null, newNo: null, text: line });
        continue;
      }
      if (!line) continue;
      // 没有 @@ 头但已经是正文：从 1 开始编号继续解析
      inHunk = true;
      oldNo = 1;
      newNo = 1;
    }

    const c = line[0];
    if (c === '+') {
      out.push({ kind: 'add', oldNo: null, newNo: newNo++, text: line.slice(1) });
    } else if (c === '-') {
      out.push({ kind: 'del', oldNo: oldNo++, newNo: null, text: line.slice(1) });
    } else if (c === '\\') {
      out.push({ kind: 'meta', oldNo: null, newNo: null, text: line });
    } else if (c === ' ') {
      out.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line.slice(1) });
    } else if (line === '') {
      out.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: '' });
    } else {
      // 容错：无前缀的正文按上下文行处理
      out.push({ kind: 'ctx', oldNo: oldNo++, newNo: newNo++, text: line });
    }
  }
  return out;
}

interface Props {
  /** 当前差异；null 表示尚未选择/未加载 */
  diff: GitDiff | null;
  loading?: boolean;
  error?: string;
  /** 未选择文件时的占位文案 */
  emptyText?: string;
  className?: string;
}

export default function DiffView({ diff, loading, error, emptyText, className }: Props) {
  const rows = useMemo<DiffLine[]>(
    () => (diff && !diff.binary ? parseUnifiedDiff(diff.text) : []),
    [diff],
  );

  const cls = `diff-host${className ? ` ${className}` : ''}`;

  if (loading) {
    return (
      <div className={cls} tabIndex={0} role="region" aria-label="差异内容">
        <div className="diff-empty">差异加载中…</div>
      </div>
    );
  }
  if (error) {
    return (
      <div className={cls} tabIndex={0} role="region" aria-label="差异内容">
        <div className="diff-empty err">{error}</div>
      </div>
    );
  }
  if (!diff) {
    return (
      <div className={cls} tabIndex={0} role="region" aria-label="差异内容">
        <div className="diff-empty">{emptyText || '在左侧选择一个文件查看差异'}</div>
      </div>
    );
  }
  if (diff.binary || (diff.truncated && !diff.text)) {
    return (
      <div className={cls} tabIndex={0} role="region" aria-label="差异内容">
        <div className="diff-empty">
          文件过大或为二进制文件，无法预览差异。恢复文件不受影响。
        </div>
      </div>
    );
  }
  if (!rows.length) {
    return (
      <div className={cls} tabIndex={0} role="region" aria-label="差异内容">
        <div className="diff-empty">没有可显示的文本差异（可能只是换行符或权限变化）。</div>
      </div>
    );
  }

  return (
    <div className={cls} tabIndex={0} role="region" aria-label="差异内容">
      <div className="diff-summary">
        <span className="diff-path" title={diff.path}>{diff.path}</span>
        <span className="diff-plus">+{diff.added}</span>
        <span className="diff-minus">-{diff.removed}</span>
        {diff.truncated && <span className="diff-trunc">差异过大，仅显示前部分</span>}
      </div>
      <div className="diff-body">
        {rows.map((r, i) => {
          if (r.kind === 'hunk') {
            return (
              <div key={i} className="diff-row hunk">
                <span className="diff-ln" />
                <span className="diff-ln" />
                <span className="diff-txt">{r.text}</span>
              </div>
            );
          }
          if (r.kind === 'meta') {
            return (
              <div key={i} className="diff-row meta">
                <span className="diff-ln" />
                <span className="diff-ln" />
                <span className="diff-txt">{r.text}</span>
              </div>
            );
          }
          return (
            <div key={i} className={`diff-row ${r.kind}`}>
              <span className="diff-ln">{r.oldNo ?? ''}</span>
              <span className="diff-ln">{r.newNo ?? ''}</span>
              <span className="diff-sign">{r.kind === 'add' ? '+' : r.kind === 'del' ? '-' : ' '}</span>
              <span className="diff-txt">{r.text}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}