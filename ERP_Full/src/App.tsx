import { useState } from 'react'
import { LoginPage } from './components/auth/LoginPage'
import { HomePage } from './components/home/HomePage'
import { AppShell } from './app/AppShell'
import { AppDataRoot } from './app/AppDataRoot'
import { LocationClockProvider } from './time/LocationClockProvider'
import { ThemeProvider } from './theme/ThemeProvider'
import './styles/tokens.css'
import './App.css'

type View = 'home' | 'login' | 'app'
type LoginNotice = 'session' | null

const ERP_USER_KEY = 'keiros-erp-email'

function readStoredEmail() {
  try {
    return localStorage.getItem(ERP_USER_KEY) ?? ''
  } catch {
    return ''
  }
}

function rememberEmail(email: string) {
  try {
    if (email) localStorage.setItem(ERP_USER_KEY, email)
    else localStorage.removeItem(ERP_USER_KEY)
  } catch {
    /* ignore */
  }
}

function App() {
  const [view, setView] = useState<View>(() => (readStoredEmail() ? 'app' : 'home'))
  const [userEmail, setUserEmail] = useState(readStoredEmail)
  const [loginNotice, setLoginNotice] = useState<LoginNotice>(null)

  if (view === 'login') {
    return (
      <LoginPage
        initialNotice={loginNotice}
        onBack={() => {
          setLoginNotice(null)
          setView('home')
        }}
        onSuccess={(email) => {
          rememberEmail(email)
          setUserEmail(email)
          setLoginNotice(null)
          setView('app')
        }}
      />
    )
  }

  if (view === 'app') {
    return (
      <AppDataRoot>
        <AppShell
          email={userEmail}
          onSignOut={() => {
            void (async () => {
              try {
                const { isFirebaseEnabled, firebaseSignOut } = await import('./firebase')
                if (isFirebaseEnabled()) await firebaseSignOut()
              } catch {
                /* ignore */
              }
              rememberEmail('')
              setUserEmail('')
              setLoginNotice(null)
              setView('home')
            })()
          }}
          onSessionExpired={() => {
            void (async () => {
              try {
                const { isFirebaseEnabled, firebaseSignOut } = await import('./firebase')
                if (isFirebaseEnabled()) await firebaseSignOut()
              } catch {
                /* ignore */
              }
              rememberEmail('')
              setUserEmail('')
              setLoginNotice('session')
              setView('login')
            })()
          }}
        />
      </AppDataRoot>
    )
  }

  return (
    <HomePage
      onEnter={() => {
        setLoginNotice(null)
        setView('login')
      }}
    />
  )
}

export default function AppRoot() {
  return (
    <LocationClockProvider>
      <ThemeProvider>
        <App />
      </ThemeProvider>
    </LocationClockProvider>
  )
}
