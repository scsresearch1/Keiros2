import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import './index.css'
import App from './App.tsx'
import { hardRefreshIfStale, watchBuild } from './buildRefresh'

void hardRefreshIfStale()
watchBuild(8_000)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
