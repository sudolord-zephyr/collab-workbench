import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './style.css';
import { mountFlux } from './lib/flux';

mountFlux();

// Monaco 及其 worker/语言包由 Editor 动态加载时初始化（见 lib/monacoSetup.ts），
// 首屏只加载应用壳，编辑器 chunk 后续按需（或登录后空闲时预取）。
ReactDOM.createRoot(document.getElementById('root')!).render(<App />);