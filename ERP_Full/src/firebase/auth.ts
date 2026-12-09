import {
  onAuthStateChanged,
  signInWithEmailAndPassword,
  signOut,
  type User,
} from 'firebase/auth'
import { getFirebaseAuth } from './app'

export async function firebaseSignIn(email: string, password: string): Promise<User> {
  const cred = await signInWithEmailAndPassword(getFirebaseAuth(), email.trim().toLowerCase(), password)
  return cred.user
}

export async function firebaseSignOut(): Promise<void> {
  await signOut(getFirebaseAuth())
}

/** Wait until Auth restores the persisted user (new tabs start logged-out for a tick). */
export function waitForFirebaseAuth(timeoutMs = 8000): Promise<User | null> {
  const auth = getFirebaseAuth()
  if (auth.currentUser) return Promise.resolve(auth.currentUser)
  return new Promise((resolve) => {
    const timer = window.setTimeout(() => {
      unsub()
      resolve(auth.currentUser)
    }, timeoutMs)
    const unsub = onAuthStateChanged(auth, (user) => {
      window.clearTimeout(timer)
      unsub()
      resolve(user)
    })
  })
}
