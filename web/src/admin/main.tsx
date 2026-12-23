import React from 'react';
import ReactDOM from 'react-dom/client';
import App from './App';
import './style.css';
import { mountFlux } from '../lib/flux';

mountFlux();

ReactDOM.createRoot(document.getElementById('admin-root')!).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>,
);