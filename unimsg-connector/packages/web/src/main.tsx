import React from 'react';
import ReactDOM from 'react-dom/client';
import { BrowserRouter, HashRouter } from 'react-router-dom';
import dayjs from 'dayjs';
import 'dayjs/locale/zh-cn';
import { App } from './app/App';
import { ThemeProvider } from './app/ThemeProvider';
import './styles/app.css';

dayjs.locale('zh-cn');
// 分享码保留在原始 URL 中，静态托管无需服务器路由重写。
const Router = import.meta.env.VITE_WORKBUDDY_MAIN === 'true' ? HashRouter : BrowserRouter;

ReactDOM.createRoot(document.getElementById('root')!).render(
  <React.StrictMode>
    <ThemeProvider>
      <Router future={{ v7_startTransition: true, v7_relativeSplatPath: true }}>
        <App />
      </Router>
    </ThemeProvider>
  </React.StrictMode>,
);
