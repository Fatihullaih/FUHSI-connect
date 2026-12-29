import { initializeApp, getApps, getApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut } from 'firebase/auth';
import { initializeFirestore, getFirestore, setLogLevel, doc, getDocFromServer } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

export const FIREBASE_ADMIN_EMAIL = 'adepojufatih33@gmail.com';

// Suppress benign internal network retry warnings from Firestore WebChannel in preview environments
try {
  setLogLevel('silent');
} catch {
  // Ignore if not supported
}

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: 'select_account' });

export function getFirebaseAuthErrorMessage(error: unknown): string {
  const code = String((error as any)?.code || '').toLowerCase();
  if (code === 'auth/popup-closed-by-user' || code === 'auth/cancelled-popup-request') {
    return 'Google sign-in popup was closed before completing.';
  }
  if (code === 'auth/popup-blocked') {
    return 'Sign-in popup was blocked by your browser. Please allow popups for this site and try again.';
  }
  if (code === 'auth/unauthorized-domain') {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
    return `Domain "${host}" is not yet authorized in Firebase Console → Authentication → Settings → Authorized domains.`;
  }
  if (code === 'auth/operation-not-allowed') {
    return 'Google Sign-In is not enabled in Firebase Console → Authentication → Sign-in method.';
  }
  if (code === 'auth/network-request-failed') {
    return 'Network error contacting Google authentication. Please check your internet connection.';
  }
  return error instanceof Error ? error.message : 'Unable to complete Google sign-in. Please try again.';
}

export async function signInWithGooglePopup() {
  return signInWithPopup(auth, googleAuthProvider);
}

export async function signOutFirebase() {
  return signOut(auth);
}

const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';

// Initialize Firestore with auto-detected long-polling to work reliably in both standard browsers and sandboxed previews
let firestoreInstance;
try {
  firestoreInstance = initializeFirestore(
    app,
    {
      experimentalAutoDetectLongPolling: true,
      ignoreUndefinedProperties: true,
    },
    databaseId
  );
} catch {
  // If already initialized, fallback to getFirestore
  firestoreInstance = getFirestore(app, databaseId);
}

export const db = firestoreInstance;

async function testConnection(retriesLeft = 1): Promise<void> {
  if (typeof navigator !== 'undefined' && navigator.onLine === false) {
    return;
  }
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error: any) {
    const code = String(error?.code || '').toLowerCase();
    const message = error instanceof Error ? error.message : String(error || '');
    // Reaching Firestore and receiving permission-denied confirms configuration and connectivity are valid
    if (code === 'permission-denied' || message.toLowerCase().includes('missing or insufficient permissions')) {
      return;
    }
    if (message.includes('the client is offline')) {
      if (retriesLeft > 0) {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        return testConnection(retriesLeft - 1);
      }
      console.error('Please check your Firebase configuration.', { code: error?.code, message });
    }
  }
}
testConnection();
