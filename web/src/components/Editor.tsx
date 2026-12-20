import React, { useEffect, useRef, useState } from 'react';
import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import { MonacoBinding } from 'y-monaco';
import { ensureMonacoEnv } from '../lib/monacoSetup';
import { CollabConn, type CollabStatus } from '../lib/yroom';
import { biz } from '../lib/ws';
import { langOf } from '../lib/util';
import { apiOr } from '../lib/session';
import type { UserLite } from '../App';

// Monaco worker / 语言包在编辑器 chunk 载入时初始化（不再进首屏）
ensureMonacoEnv();

interface Props {
  rel: string;
  user: UserLite;
  onGoRun: () => void;
  readOnly?: boolean;
  /** 只读文本文件（materials/paper）：直接按只读文件加载，不接协同房间 */
  plainReadOnly?: boolean;
}

function syncView(st: CollabStatus): { cls: string; text: string; title: string } {
  switch (st) {
    case 'open':
      return { cls: 'ok', text: '已同步', title: '协同编辑已连接，改动实时同步给队友' };
    case 'syncing':
      return { cls: 'busy', text: '同步中…', title: '正在获取最新内容' };
    case 'connecting':
      return { cls: 'busy', text: '连接中…', title: '正在连接协同服务' };
    case 'offline':
      return { cls: 'warn', text: '断线重连中', title: '网络中断：编辑内容暂存本地，恢复后自动同步' };
    case 'error':
      return { cls: 'err', text: '同步已停止', title: '登录失效或鉴权失败，请重新登录' };
    default:
      return { cls: '', text: '已断开', title: '协同连接已关闭' };
  }
}

/** 协同代码/论文编辑器（Monaco + Yjs 房间） */
export default function Editor({ rel, user, onGoRun, readOnly, plainReadOnly }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null);
  const connRef = useRef<CollabConn | null>(null);
  const bindingRef = useRef<any>(null);
  const modelRef = useRef<monaco.editor.ITextModel | null>(null);
  const [sync, setSync] = useState<CollabStatus>('connecting');
  const [loadErr, setLoadErr] = useState('');
  const [, force] = React.useReducer((x) => x + 1, 0);

  // 只关心连接状态与运行策略：run:out 输出风暴不再驱动编辑器重渲染
  useEffect(() => biz.subscribe(() => force(), ['conn', 'me']), []);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let alive = true;
    setSync('connecting');
    setLoadErr('');

    const editor = monaco.editor.create(host, {
      language: langOf(rel),
      theme: 'vs-dark',
      automaticLayout: true,
      fontSize: 14,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      wordWrap: 'on',
      tabSize: 4,
      renderWhitespace: 'selection',
      bracketPairColorization: { enabled: true },
      readOnly: !!readOnly || !!plainReadOnly,
    });
    editorRef.current = editor;

    const uri = monaco.Uri.parse(`file:///mw/${rel}`);
    const model = monaco.editor.createModel('', langOf(rel), uri);
    editor.setModel(model);
    modelRef.current = model;

    let conn: CollabConn | null = null;
    if (plainReadOnly) {
      // 只读目录（materials/paper）文本：直接读取内容，不参与协同写
      setSync('open');
      void (async () => {
        const r = await apiOr<{ ok: boolean; content?: string; msg?: string }>(
          '/api/file?rel=' + encodeURIComponent(rel), { timeoutMs: 15000 },
        );
        if (!alive) return;
        if (r.ok && r.data && r.data.ok) model.setValue(String(r.data.content == null ? '' : r.data.content));
        else setLoadErr(r.ok ? '读取失败' : (r.msg || '读取失败'));
      })();
    } else {
      conn = new CollabConn(rel, user);
      connRef.current = conn;
      // 同步状态：不阻塞编辑，断线时继续本地可编辑，重连后自动合并
      conn.onStatus = (st) => { if (alive) setSync(st); };
      conn.onSynced = () => { if (alive) setSync('open'); };
      try {
        bindingRef.current = new MonacoBinding(conn.ydoc.getText('code'), model, new Set([editor]), conn.awareness);
      } catch (e) {
        console.error('[editor] binding create fail', e);
      }
      conn.connect();
    }

    return () => {
      alive = false;
      if (conn) {
        conn.onStatus = undefined;
        conn.onSynced = undefined;
        try { bindingRef.current?.destroy(); } catch { /* noop */ }
        conn.destroy();
      }
      model.dispose();
      editor.dispose();
      editorRef.current = null;
      modelRef.current = null;
    };
  }, [rel, user, readOnly, plainReadOnly]);

  const canRun = /^code\/.+\.(py|m)$/.test(rel);
  const sv = syncView(sync);
  const s = biz.state;
  // P0：公网模式默认仅队长可运行；服务端未下发 runPolicy 时按 all 处理（保持旧行为）
  const isOwner = s.me?.role === 'owner';
  const policyBlocked = s.runPolicy === 'owner' && !isOwner;
  const blockedTip = '公网模式下仅队长可运行';

  const run = () => {
    if (policyBlocked) return;
    // 契约 §11.3：客户端生成 id，服务端在 run:start/run:end 中回传同一个 id
    const id = `run-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    biz.send('run:exec', { id, rel });
    onGoRun();
  };

  return (
    <div className="ed-wrap">
      <div className="ed-bar">
        <span className="ed-name">{rel}</span>
        <span className="dim small">{langOf(rel)}</span>
        {plainReadOnly ? (
          <span className="sync-tag" title="只读文件（来自只读目录），不会保存修改">
            <span className="dot" />只读
          </span>
        ) : (
          <span className={`sync-tag ${sv.cls}`} title={sv.title}>
            <span className={`dot ${sync === 'open' ? 'ok' : sync === 'offline' ? 'pending' : ''}`} />
            {sv.text}
          </span>
        )}
        <div className="spacer" />
        {readOnly && (
          <span className="run-lock" title={plainReadOnly ? '只读目录文件' : '访客只读'}>
            {plainReadOnly ? '🔒 只读文件' : '👁 访客只读'}
          </span>
        )}
        {!readOnly && canRun && policyBlocked && (
          <span className="run-lock" title={blockedTip}>🔒 {blockedTip}</span>
        )}
        {!readOnly && canRun && (
          <button
            className="small-btn"
            onClick={run}
            disabled={policyBlocked}
            title={policyBlocked ? blockedTip : '运行当前脚本（全队可见输出）'}
          >▶ 运行</button>
        )}
        <span
          className={`dot ${biz.state.connected ? 'ok' : biz.state.connecting ? 'pending' : ''}`}
          title={biz.state.connected ? `消息通道已连接${biz.state.rtt ? `（${biz.state.rtt}ms）` : ''}` : '消息通道连接中'}
        />
      </div>
      {loadErr && (
        <div className="mw-banner err inline" role="alert">
          <span className="banner-text">读取文件失败：{loadErr}</span>
        </div>
      )}
      <div ref={hostRef} className="ed-host" />
    </div>
  );
}
