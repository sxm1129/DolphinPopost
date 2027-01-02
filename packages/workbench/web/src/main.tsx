import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import './styles/workbench.css';
import { App } from './App.tsx';
import { ErrorBoundary } from './components/ErrorBoundary.tsx';

const rootEl = document.getElementById('root');
if (rootEl) {
  createRoot(rootEl).render(
    <StrictMode>
      <ErrorBoundary
        title="工作台界面出现异常"
        onResetHome={() => {
          window.location.assign('/');
        }}
      >
        <App />
      </ErrorBoundary>
    </StrictMode>,
  );
}
