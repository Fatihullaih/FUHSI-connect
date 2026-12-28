import { initializeApp, getApps, getApp } from 'firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut,
  sendSignInLinkToEmail,
  isSignInWithEmailLink,
  signInWithEmailLink,
  type User as FirebaseUser,
} from 'firebase/auth';
import { initializeFirestore, getFirestore, setLogLevel, doc, getDocFromServer } from 'firebase/firestore';
import firebaseConfig from '../../firebase-applet-config.json';

// Suppress benign internal network retry warnings from Firestore WebChannel in preview environments
try {
  setLogLevel('silent');
} catch {
  // Ignore if not supported
}

export const FIREBASE_ADMIN_EMAIL = 'adepojufatih33@gmail.com';
export const ADMIN_EMAIL_LINK_STORAGE_KEY = 'fuhsi_admin_email_for_signin';

const app = !getApps().length ? initializeApp(firebaseConfig) : getApp();
export const auth = getAuth(app);
export const googleAuthProvider = new GoogleAuthProvider();
googleAuthProvider.setCustomParameters({ prompt: 'select_account' });

export function isFirebaseAdminUser(user?: FirebaseUser | null): boolean {
  return Boolean(
    user &&
      user.emailVerified &&
      (user.email || '').toLowerCase() === FIREBASE_ADMIN_EMAIL.toLowerCase()
  );
}

export async function signInAdminWithGoogle(): Promise<FirebaseUser> {
  const result = await signInWithPopup(auth, googleAuthProvider);
  const user = result.user;
  if (!isFirebaseAdminUser(user)) {
    const signedEmail = user?.email || 'this account';
    await signOut(auth).catch(() => {});
    throw new Error(
      `Access denied for ${signedEmail}. Please sign in with the authorized admin Google account (${FIREBASE_ADMIN_EMAIL}).`
    );
  }
  return user;
}

export function isAdminEmailLinkCallback(): boolean {
  if (typeof window === 'undefined') return false;
  return isSignInWithEmailLink(auth, window.location.href);
}

function clearEmailLinkParamsFromUrl(): void {
  if (typeof window === 'undefined') return;
  try {
    const url = new URL(window.location.href);
    ['apiKey', 'oobCode', 'mode', 'lang', 'continueUrl', 'tenantId'].forEach((param) => {
      url.searchParams.delete(param);
    });
    const nextUrl = `${url.pathname}${url.search}${url.hash}`;
    window.history.replaceState({}, document.title, nextUrl);
  } catch {
    // Ignore URL cleanup errors
  }
}

export async function sendAdminSignInEmailLink(emailInput?: string): Promise<string> {
  const targetEmail = (emailInput || FIREBASE_ADMIN_EMAIL).trim().toLowerCase();
  if (targetEmail !== FIREBASE_ADMIN_EMAIL.toLowerCase()) {
    throw new Error(`Email link sign-in is restricted to the authorized admin email (${FIREBASE_ADMIN_EMAIL}).`);
  }
  const redirectUrl =
    typeof window !== 'undefined'
      ? `${window.location.origin}${window.location.pathname}`
      : 'https://ais-pre-lpr4dj7dq3rpaoyhqyhdxz-349294618924.europe-west2.run.app/';

  const actionCodeSettings = {
    url: redirectUrl,
    handleCodeInApp: true,
  };

  await sendSignInLinkToEmail(auth, targetEmail, actionCodeSettings);
  try {
    window.localStorage.setItem(ADMIN_EMAIL_LINK_STORAGE_KEY, targetEmail);
  } catch {
    // Ignore storage errors
  }
  return targetEmail;
}

export function formatAdminEmailLinkError(err: any): string {
  const code = err?.code || '';
  if (code === 'auth/operation-not-allowed') {
    return 'Email link sign-in is not enabled yet. In Firebase Console, go to Authentication → Sign-in method → Email/Password and enable "Email link (passwordless sign-in)".';
  }
  if (code === 'auth/unauthorized-continue-uri' || code === 'auth/invalid-continue-uri') {
    const host = typeof window !== 'undefined' ? window.location.hostname : 'this domain';
    return `Domain "${host}" is not authorized in Firebase Auth. Add it under Authentication → Settings → Authorized domains in Firebase Console.`;
  }
  if (code === 'auth/invalid-action-code' || code === 'auth/expired-action-code') {
    return 'This sign-in link is invalid or has expired. Please request a new link.';
  }
  if (code === 'auth/too-many-requests') {
    return 'Too many link requests. Please wait a moment and try again.';
  }
  return err?.message || 'Unable to complete admin Email Link sign-in.';
}

export async function completeAdminEmailLinkSignIn(emailOverride?: string): Promise<FirebaseUser> {
  if (typeof window === 'undefined' || !isSignInWithEmailLink(auth, window.location.href)) {
    throw new Error('No active sign-in email link was found.');
  }
  let storedEmail = '';
  try {
    storedEmail = window.localStorage.getItem(ADMIN_EMAIL_LINK_STORAGE_KEY) || '';
  } catch {
    storedEmail = '';
  }
  const cleanEmail = (emailOverride || storedEmail).trim().toLowerCase();
  if (!cleanEmail) {
    const err = new Error(`Please confirm your admin email (${FIREBASE_ADMIN_EMAIL}) to finish signing in.`) as Error & { code?: string };
    err.code = 'auth/email-required';
    throw err;
  }
  if (cleanEmail !== FIREBASE_ADMIN_EMAIL.toLowerCase()) {
    const err = new Error(`Access denied for ${cleanEmail}. Only ${FIREBASE_ADMIN_EMAIL} is allowed.`) as Error & { code?: string };
    err.code = 'auth/unauthorized-admin-email';
    throw err;
  }

  const result = await signInWithEmailLink(auth, cleanEmail, window.location.href);
  clearEmailLinkParamsFromUrl();
  try {
    window.localStorage.removeItem(ADMIN_EMAIL_LINK_STORAGE_KEY);
  } catch {
    // Ignore storage errors
  }

  if (!isFirebaseAdminUser(result.user)) {
    const signedEmail = result.user?.email || 'this account';
    await signOut(auth).catch(() => {});
    throw new Error(
      `Access denied for ${signedEmail}. Please use the verified admin email (${FIREBASE_ADMIN_EMAIL}).`
    );
  }
  return result.user;
}

export async function firebaseSignOut(): Promise<void> {
  await signOut(auth);
}

const databaseId = firebaseConfig.firestoreDatabaseId || '(default)';

// Initialize Firestore with forced long-polling transport to prevent connection stalls in web previews
let firestoreInstance;
try {
  firestoreInstance = initializeFirestore(
    app,
    {
      experimentalForceLongPolling: true,
      ignoreUndefinedProperties: true,
    },
    databaseId
  );
} catch {
  // If already initialized, fallback to getFirestore
  firestoreInstance = getFirestore(app, databaseId);
}

export const db = firestoreInstance;

async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (error instanceof Error && error.message.includes('the client is offline')) {
      console.error('Please check your Firebase configuration.');
    }
  }
}
testConnection();
