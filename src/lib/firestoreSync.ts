import {
  collection,
  doc,
  getDoc,
  setDoc,
  deleteDoc,
  onSnapshot,
  getDocs,
  writeBatch,
  query,
  where,
  runTransaction
} from 'firebase/firestore';
import { db, auth, isFirebaseAdminUser, FIREBASE_ADMIN_EMAIL } from './firebase';
import { UserProfile, Post, Comment, MarketplaceItem, VerificationRequest, Report, DirectMessage, HelpDeskInquiry, FollowRecord, ChatGroup } from '../types';
import { isDemoUser, isDemoPost, isDemoNickname, isDemoComment, isDemoVerificationRequest, isDemoMarketplaceItem, isDemoDirectMessage } from '../utils/postGenerator';
import { isModulaAccount, sanitizeModulaProfile, syncDeletedTombstones, isUserPermanentlyDeleted } from '../utils/userDbUtils';
import {
  mergeUsers,
  mergePosts,
  mergeComments,
  mergeMarketplaceItems,
  mergeVerificationRequests,
  mergeFollows,
  pushServerDbSync,
  isPostDeletedLocally,
  isCommentDeletedLocally,
} from '../utils/apiSync';

enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export { FIREBASE_ADMIN_EMAIL };

function hasFirebaseAuth(): boolean {
  return Boolean(auth?.currentUser);
}

function isFirebaseAdmin(): boolean {
  return isFirebaseAdminUser(auth?.currentUser);
}

function isPermissionDeniedError(err: any): boolean {
  return (
    err?.code === 'permission-denied' ||
    String(err?.message || '').toLowerCase().includes('missing or insufficient permissions')
  );
}

function logFirestoreError(error: unknown, operationType: OperationType, path: string | null): void {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  if (isPermissionDeniedError(error)) {
    console.warn('Firestore Error:', JSON.stringify(errInfo));
  } else {
    console.error('Firestore Error:', JSON.stringify(errInfo));
  }
}

function stripPasswordsForFirestore<T extends Record<string, any>>(data: T): T {
  if (!data || typeof data !== 'object') return data;
  const copy: any = { ...data };
  delete copy.password;
  delete copy.savedPassword;
  delete copy.passwordHash;
  return copy;
}

// Collection references
const USERS_COL = 'users';
const DELETED_USERS_COL = 'deleted_users';
const POSTS_COL = 'posts';
const COMMENTS_COL = 'comments';
const MARKETPLACE_APPROVED_COL = 'marketplace_approved';
const MARKETPLACE_PENDING_COL = 'marketplace_pending';
const VERIFICATIONS_COL = 'verification_requests';
const REPORTS_COL = 'reports';
const HELPDESK_COL = 'helpdesk_inquiries';
const VERIF_CANDIDATES_COL = 'verif_candidates';
const DIRECT_MESSAGES_COL = 'direct_messages';
const CHAT_GROUPS_COL = 'chat_groups';
const FOLLOWS_COL = 'follows';
const SETTINGS_COL = 'settings';
const VERIFICATION_SETTINGS_DOC = 'verification_settings';

/**
 * Subscribe to all users in Firestore in real-time
 */
export function subscribeUsers(onUpdate: (users: UserProfile[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(collection(db, USERS_COL), (snapshot) => {
    const list: UserProfile[] = [];
    snapshot.forEach((docSnap) => {
      const rawData = docSnap.data() as UserProfile;
      if (!isDemoUser(rawData) && !isDemoNickname(rawData.nickname)) {
        const u: UserProfile = {
          ...rawData,
          id: rawData.id || docSnap.id,
        };
        try {
          const raw = typeof localStorage !== 'undefined' ? localStorage.getItem('fuhsi_deleted_users_db') : null;
          if (raw) {
            const deleted = JSON.parse(raw);
            if (Array.isArray(deleted) && deleted.length > 0) {
              const uId = u.id ? String(u.id).trim() : '';
              const uNick = u.nickname ? String(u.nickname).trim().toLowerCase().replace(/^@/, '') : '';
              const uEmail = u.studentEmail ? String(u.studentEmail).trim().toLowerCase() : '';
              if (uId !== 'usr_admin_modula' && uNick !== 'modula') {
                const isDel = deleted.some((d: any) => {
                  if (uId && d.id && String(d.id).trim() === uId) return true;
                  if (uNick && d.nickname && String(d.nickname).trim().toLowerCase().replace(/^@/, '') === uNick) return true;
                  if (uEmail && d.studentEmail && String(d.studentEmail).trim().toLowerCase() === uEmail) return true;
                  return false;
                });
                if (isDel) return;
              }
            }
          }
        } catch {}
        const finalUser = isModulaAccount(u) ? sanitizeModulaProfile(u) : u;
        list.push(finalUser);
      }
    });
    const deduplicated = mergeUsers([], list);
    onUpdate(deduplicated);
  }, (err) => {
    console.warn('Firestore users subscription fallback/warning:', err?.message || err);
  });
}

/**
 * Real-time listener for permanently deleted users across all devices
 */
export function subscribeDeletedUsers(onUpdate: (deletedList: { id?: string; nickname?: string; studentEmail?: string }[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(collection(db, DELETED_USERS_COL), (snapshot) => {
    const list: any[] = [];
    snapshot.forEach((docSnap) => {
      const data = docSnap.data();
      if (data) {
        list.push({
          id: data.userId || docSnap.id,
          nickname: data.nickname,
          studentEmail: data.studentEmail,
        });
      }
    });
    onUpdate(list);
  }, (err) => {
    console.warn('Firestore deleted_users subscription warning:', err?.message || err);
  });
}

/**
 * Clean objects for Firestore (Firestore throws error if field value is undefined)
 */
function sanitizeForFirestore<T>(data: T): T {
  if (!data) return data;
  return JSON.parse(JSON.stringify(data));
}

/**
 * Permanently purge any stale department/level on the @modula document in Firestore
 */
export async function cleanupModulaFirestoreDoc(): Promise<void> {
  if (!isFirebaseAdmin()) return;
  try {
    const cleanAdminData = {
      department: '',
      level: '',
      accountType: 'Admin',
      matricNumber: '',
      isAdmin: true,
    };
    await setDoc(doc(db, USERS_COL, 'usr_admin_modula'), cleanAdminData, { merge: true });
    await setDoc(doc(db, USERS_COL, 'modula'), cleanAdminData, { merge: true });
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, `${USERS_COL}/usr_admin_modula`);
  }
}

/**
 * Save single user to Firestore
 */
export async function saveUserToFirestore(user: UserProfile, oldNickname?: string): Promise<void> {
  if (!hasFirebaseAuth()) return;
  if (!user || (!user.id && !user.nickname) || isDemoUser(user) || isDemoNickname(user.nickname)) return;
  const isMod = isModulaAccount(user);
  const targetUser = isMod ? sanitizeModulaProfile(user) : user;
  const docId = targetUser.id || targetUser.nickname.toLowerCase().replace(/[^a-z0-9_]/g, '');
  const cleanUser = stripPasswordsForFirestore(
    sanitizeForFirestore({
      ...targetUser,
      id: targetUser.id || docId,
      updatedAt: targetUser.updatedAt || new Date().toISOString(),
    })
  );
  try {
    await setDoc(doc(db, USERS_COL, docId), cleanUser, { merge: true });
    // Clean up any stale duplicate nickname-named document if distinct to avoid duplicate records
    const nickDocId = (targetUser.nickname || '').toLowerCase().replace(/[^a-z0-9_]/g, '');
    if (nickDocId && nickDocId !== docId) {
      await deleteDoc(doc(db, USERS_COL, nickDocId)).catch(() => {});
    }
    if (oldNickname) {
      const oldNickDocId = oldNickname.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (oldNickDocId && oldNickDocId !== docId) {
        await deleteDoc(doc(db, USERS_COL, oldNickDocId)).catch(() => {});
      }
    }
    if (isMod && isFirebaseAdmin()) {
      await cleanupModulaFirestoreDoc().catch(() => {});
    }
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, `${USERS_COL}/${docId}`);
  }
}

/**
 * Save multiple users to Firestore
 */
export async function saveUsersBatchToFirestore(users: UserProfile[]): Promise<void> {
  if (!hasFirebaseAuth()) return;
  const nonDemoUsers = (users || []).filter((u) => !isDemoUser(u) && !isDemoNickname(u.nickname));
  if (!nonDemoUsers || nonDemoUsers.length === 0) return;
  try {
    const batch = writeBatch(db);
    const nowIso = new Date().toISOString();
    nonDemoUsers.forEach((rawUser) => {
      const user = isModulaAccount(rawUser) ? sanitizeModulaProfile(rawUser) : rawUser;
      const docId = user.id || user.nickname.toLowerCase().replace(/[^a-z0-9_]/g, '');
      const cleanUser = stripPasswordsForFirestore(
        sanitizeForFirestore({
          ...user,
          id: user.id || docId,
          updatedAt: user.updatedAt || nowIso,
        })
      );
      batch.set(doc(db, USERS_COL, docId), cleanUser, { merge: true });
    });
    await batch.commit();
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, USERS_COL);
  }
}

/**
 * Fetch all registered users from Firestore database
 */
export async function fetchUsersFromFirestore(): Promise<UserProfile[]> {
  if (!hasFirebaseAuth()) return [];
  try {
    const [snap, delSnap] = await Promise.all([
      getDocs(collection(db, USERS_COL)),
      getDocs(collection(db, DELETED_USERS_COL)).catch(() => ({ forEach: () => {} } as any)),
    ]);

    const deletedIds = new Set<string>();
    const deletedNicks = new Set<string>();
    const deletedEmails = new Set<string>();

    delSnap.forEach((docSnap: any) => {
      const data = docSnap.data();
      if (data) {
        if (data.userId) deletedIds.add(String(data.userId).trim());
        if (docSnap.id && docSnap.id.startsWith('usr_')) deletedIds.add(String(docSnap.id).trim());
        if (data.nickname) deletedNicks.add(String(data.nickname).toLowerCase().replace(/^@/, '').trim());
        if (data.studentEmail) deletedEmails.add(String(data.studentEmail).toLowerCase().trim());
      }
    });

    const list: UserProfile[] = [];
    snap.forEach((docSnap) => {
      const u = docSnap.data() as UserProfile;
      if (u && (u.id || u.nickname) && !isDemoUser(u) && !isDemoNickname(u.nickname)) {
        const uId = String(u.id || docSnap.id).trim();
        const uNick = String(u.nickname || '').toLowerCase().replace(/^@/, '').trim();
        const uEmail = String(u.studentEmail || '').toLowerCase().trim();

        if (deletedIds.has(uId) || deletedNicks.has(uNick) || (uEmail && deletedEmails.has(uEmail))) {
          return;
        }

        const userObj = { ...u, id: u.id || docSnap.id };
        list.push(isModulaAccount(userObj) ? sanitizeModulaProfile(userObj) : userObj);
      }
    });
    return mergeUsers([], list);
  } catch (err) {
    console.error('Error fetching users from Firestore:', err);
    return [];
  }
}

/**
 * Fetch a single user by id, nickname, or email from Firestore
 */
export async function fetchUserFromFirestore(searchKey: string): Promise<UserProfile | null> {
  if (!searchKey || !searchKey.trim()) return null;
  try {
    const cleanKey = searchKey.trim().toLowerCase().replace(/^@/, '');
    const users = await fetchUsersFromFirestore();
    const found = users.find((u) => {
      const uId = String(u.id || '').toLowerCase();
      const uNick = (u.nickname || '').toLowerCase().replace(/^@/, '');
      const uEmail = (u.studentEmail || '').toLowerCase().trim();
      return uId === cleanKey || uNick === cleanKey || uEmail === cleanKey;
    });
    return found || null;
  } catch (err) {
    console.error('Error fetching single user from Firestore:', err);
    return null;
  }
}

/**
 * Delete single user completely from Firestore
 */
export async function deleteUserFromFirestore(userId: string, nickname?: string, studentEmail?: string): Promise<void> {
  if (!hasFirebaseAuth()) return;
  try {
    const cleanNick = nickname ? nickname.toLowerCase().replace(/^@/, '') : '';
    const cleanEmail = studentEmail ? studentEmail.toLowerCase().trim() : '';

    const tombstoneData = {
      userId: userId || null,
      nickname: cleanNick || null,
      studentEmail: cleanEmail || null,
      deletedAt: new Date().toISOString(),
    };

    // 0. Record central tombstone in Firestore IMMEDIATELY under both ID and nickname so all devices detect it at once
    const tombstonePromises: Promise<any>[] = [];
    if (userId) {
      tombstonePromises.push(setDoc(doc(db, DELETED_USERS_COL, userId), tombstoneData).catch(() => {}));
    }
    if (cleanNick) {
      tombstonePromises.push(setDoc(doc(db, DELETED_USERS_COL, cleanNick), tombstoneData).catch(() => {}));
    }
    if (cleanEmail) {
      tombstonePromises.push(setDoc(doc(db, DELETED_USERS_COL, cleanEmail.replace(/[^a-z0-9]/g, '_')), tombstoneData).catch(() => {}));
    }
    await Promise.all(tombstonePromises);

    // 1. Immediately delete direct user documents from USERS_COL
    const directDeletePromises: Promise<any>[] = [];
    if (userId) {
      directDeletePromises.push(deleteDoc(doc(db, USERS_COL, userId)).catch(() => {}));
    }
    if (nickname) {
      const docId = nickname.toLowerCase().replace(/[^a-z0-9_]/g, '');
      if (docId) {
        directDeletePromises.push(deleteDoc(doc(db, USERS_COL, docId)).catch(() => {}));
      }
    }
    await Promise.all(directDeletePromises);

    // 2. Query and delete any matching user docs in USERS_COL
    const snap = await getDocs(collection(db, USERS_COL));
    const promises: Promise<any>[] = [];
    snap.forEach((docSnap) => {
      const data = docSnap.data() as UserProfile;
      const dNick = (data.nickname || '').toLowerCase().replace(/^@/, '');
      const dEmail = (data.studentEmail || '').toLowerCase().trim();
      const dId = data.id || docSnap.id;
      if (
        (userId && (dId === userId || docSnap.id === userId)) ||
        (cleanNick && dNick === cleanNick) ||
        (cleanEmail && dEmail && dEmail === cleanEmail)
      ) {
        promises.push(deleteDoc(docSnap.ref).catch(() => {}));
      }
    });

    // 3. Purge verification requests
    const verifSnap = await getDocs(collection(db, VERIFICATIONS_COL));
    verifSnap.forEach((vDoc) => {
      const vData = vDoc.data() as any;
      const vNick = (vData.applicantNickname || '').toLowerCase().replace(/^@/, '');
      if (cleanNick && vNick === cleanNick) {
        promises.push(deleteDoc(vDoc.ref).catch(() => {}));
      }
    });

    // 2. Purge user posts and track deleted post IDs
    const deletedPostDocIds: string[] = [];
    const postSnap = await getDocs(collection(db, POSTS_COL));
    postSnap.forEach((pDoc) => {
      const pData = pDoc.data() as any;
      const pNick = (pData.authorNickname || '').toLowerCase().replace(/^@/, '');
      const pId = pData.authorId || '';
      if ((cleanNick && pNick === cleanNick) || (userId && pId === userId) || (userId && pDoc.id === userId)) {
        deletedPostDocIds.push(pDoc.id);
        promises.push(deleteDoc(pDoc.ref).catch(() => {}));
      }
    });

    // 2b. Purge any reposts of those deleted posts
    postSnap.forEach((pDoc) => {
      const pData = pDoc.data() as any;
      if (pData.repostedPostId && deletedPostDocIds.includes(pData.repostedPostId)) {
        promises.push(deleteDoc(pDoc.ref).catch(() => {}));
      }
    });

    // 2c. Remove deleted user's likes on remaining posts and recalculate like counts
    postSnap.forEach((pDoc) => {
      if (deletedPostDocIds.includes(pDoc.id)) return;
      const pData = pDoc.data() as any;
      if (pData.likedBy && Array.isArray(pData.likedBy)) {
        const hadLike = pData.likedBy.some(
          (l: string) => (cleanNick && l.toLowerCase().replace(/^@/, '') === cleanNick) || (userId && l === userId)
        );
        if (hadLike) {
          const nextLikedBy = pData.likedBy.filter(
            (l: string) => (cleanNick && l.toLowerCase().replace(/^@/, '') !== cleanNick) && (!userId || l !== userId)
          );
          const newLikes = Math.max(0, nextLikedBy.length);
          promises.push(
            setDoc(pDoc.ref, { likedBy: nextLikedBy, likes: newLikes, likesCount: newLikes }, { merge: true }).catch(() => {})
          );
        }
      }
    });

    // 3. Purge user comments and recalculate commentCount on affected posts
    const affectedPostIds = new Set<string>();
    const commentSnap = await getDocs(collection(db, COMMENTS_COL));
    commentSnap.forEach((cDoc) => {
      const cData = cDoc.data() as any;
      const cNick = (cData.authorNickname || '').toLowerCase().replace(/^@/, '');
      const cId = cData.authorId || '';
      if ((cleanNick && cNick === cleanNick) || (userId && cId === userId) || (cData.postId && deletedPostDocIds.includes(cData.postId))) {
        if (cData.postId && !deletedPostDocIds.includes(cData.postId)) {
          affectedPostIds.add(cData.postId);
        }
        promises.push(deleteDoc(cDoc.ref).catch(() => {}));
      }
    });

    // Reconcile comment counts on affected active posts
    affectedPostIds.forEach((postId) => {
      let remainingCount = 0;
      commentSnap.forEach((cDoc) => {
        const cData = cDoc.data() as any;
        const cNick = (cData.authorNickname || '').toLowerCase().replace(/^@/, '');
        const cId = cData.authorId || '';
        const isDeleted = (cleanNick && cNick === cleanNick) || (userId && cId === userId);
        if (cData.postId === postId && !isDeleted) {
          remainingCount += 1;
        }
      });
      promises.push(
        setDoc(doc(db, POSTS_COL, postId), { commentCount: remainingCount, commentsCount: remainingCount }, { merge: true }).catch(() => {})
      );
    });

    // 4. Purge marketplace listings
    const mPendingSnap = await getDocs(collection(db, MARKETPLACE_PENDING_COL));
    mPendingSnap.forEach((mDoc) => {
      const mData = mDoc.data() as any;
      const mNick = (mData.sellerNickname || '').toLowerCase().replace(/^@/, '');
      const mId = mData.sellerId || '';
      if ((cleanNick && mNick === cleanNick) || (userId && mId === userId)) {
        promises.push(deleteDoc(mDoc.ref).catch(() => {}));
      }
    });

    const mApprovedSnap = await getDocs(collection(db, MARKETPLACE_APPROVED_COL));
    mApprovedSnap.forEach((mDoc) => {
      const mData = mDoc.data() as any;
      const mNick = (mData.sellerNickname || '').toLowerCase().replace(/^@/, '');
      const mId = mData.sellerId || '';
      if ((cleanNick && mNick === cleanNick) || (userId && mId === userId)) {
        promises.push(deleteDoc(mDoc.ref).catch(() => {}));
      }
    });

    // 5. Purge user direct messages (both sent and received)
    const dmsSnap = await getDocs(collection(db, DIRECT_MESSAGES_COL));
    dmsSnap.forEach((dDoc) => {
      const dData = dDoc.data() as any;
      const sNick = (dData.senderNickname || '').toLowerCase().replace(/^@/, '');
      const rNick = (dData.receiverNickname || '').toLowerCase().replace(/^@/, '');
      const sId = dData.senderId || '';
      const rId = dData.receiverId || '';
      if (
        (cleanNick && (sNick === cleanNick || rNick === cleanNick)) ||
        (userId && (sId === userId || rId === userId))
      ) {
        promises.push(deleteDoc(dDoc.ref).catch(() => {}));
      }
    });

    // 6. Purge user helpdesk inquiries
    const helpdeskSnap = await getDocs(collection(db, HELPDESK_COL));
    helpdeskSnap.forEach((hDoc) => {
      const hData = hDoc.data() as any;
      const hNick = (hData.userNickname || '').toLowerCase().replace(/^@/, '');
      if (cleanNick && hNick === cleanNick) {
        promises.push(deleteDoc(hDoc.ref).catch(() => {}));
      }
    });

    // 7. Purge user follows
    const followsSnap = await getDocs(collection(db, FOLLOWS_COL));
    followsSnap.forEach((fDoc) => {
      const fData = fDoc.data() as any;
      const fFollower = (fData.followerNickname || '').toLowerCase().replace(/^@/, '');
      const fFollowing = (fData.followingNickname || '').toLowerCase().replace(/^@/, '');
      if ((cleanNick && fFollower === cleanNick) || (cleanNick && fFollowing === cleanNick)) {
        promises.push(deleteDoc(fDoc.ref).catch(() => {}));
      }
    });

    if (promises.length > 0) {
      await Promise.all(promises);
    }

    // Notify server to ensure central database and disk storage are also pruned synchronously
    try {
      await fetch('/api/user/delete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, nickname: cleanNick, studentEmail: cleanEmail }),
      });
    } catch {}
  } catch (err) {
    console.error('Error deleting user from Firestore:', err);
  }
}

/**
 * Delete comment from Firestore
 */
export async function deleteCommentFromFirestore(commentId: string): Promise<void> {
  if (!hasFirebaseAuth() || !commentId) return;
  try {
    await deleteDoc(doc(db, COMMENTS_COL, commentId));
  } catch (err) {
    logFirestoreError(err, OperationType.DELETE, `${COMMENTS_COL}/${commentId}`);
  }
}

/**
 * Delete direct message from Firestore
 */
export async function deleteDirectMessageFromFirestore(messageId: string): Promise<void> {
  if (!hasFirebaseAuth() || !messageId) return;
  try {
    await deleteDoc(doc(db, DIRECT_MESSAGES_COL, messageId));
  } catch (err) {
    logFirestoreError(err, OperationType.DELETE, `${DIRECT_MESSAGES_COL}/${messageId}`);
  }
}

/**
 * Delete report from Firestore
 */
export async function deleteReportFromFirestore(reportId: string): Promise<void> {
  if (!hasFirebaseAuth() || !reportId) return;
  try {
    await deleteDoc(doc(db, REPORTS_COL, reportId));
  } catch (err) {
    logFirestoreError(err, OperationType.DELETE, `${REPORTS_COL}/${reportId}`);
  }
}

/**
 * Subscribe to Posts in Firestore in real-time
 */
export function subscribePosts(onUpdate: (posts: Post[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(collection(db, POSTS_COL), (snapshot) => {
    const list: Post[] = [];
    snapshot.forEach((docSnap) => {
      const raw = docSnap.data() as Post;
      const p: Post = { ...raw, id: raw?.id || docSnap.id };
      if (!isDemoPost(p) && !isPostDeletedLocally(p.id)) {
        // Strip any legacy global personal flags from previous sessions
        delete p.isBookmarked;
        delete p.isBookmarkedByMe;
        delete p.isLikedByMe;
        delete p.isRepostedByMe;
        if (Array.isArray(p.likedBy)) {
          p.likes = p.likedBy.length;
          p.likesCount = p.likedBy.length;
        }
        list.push(p);
      }
    });
    // Sort descending by createdAt / timestamp
    list.sort((a, b) => new Date(b.createdAt || b.timestamp || 0).getTime() - new Date(a.createdAt || a.timestamp || 0).getTime());
    onUpdate(list);
  }, (err) => {
    console.warn('Firestore posts subscription fallback/warning:', err?.message || err);
  });
}

/**
 * Fetch single post from Firestore by ID (deep-linking & sharing)
 */
export async function getPostFromFirestore(postId: string): Promise<Post | null> {
  if (!hasFirebaseAuth() || !postId || isPostDeletedLocally(postId)) return null;
  try {
    const snap = await getDoc(doc(db, POSTS_COL, postId));
    if (snap.exists()) {
      const raw = snap.data() as Post;
      const p: Post = { ...raw, id: raw?.id || snap.id };
      if (!isDemoPost(p) && !isPostDeletedLocally(p.id)) {
        delete p.isBookmarked;
        delete p.isBookmarkedByMe;
        delete p.isLikedByMe;
        delete p.isRepostedByMe;
        return p;
      }
    }
  } catch (err) {
    logFirestoreError(err, OperationType.GET, `${POSTS_COL}/${postId}`);
  }
  return null;
}

/**
 * Save single post to Firestore
 */
export async function savePostToFirestore(post: Post): Promise<boolean> {
  if (!hasFirebaseAuth() || !post || !post.id || isDemoPost(post) || isPostDeletedLocally(post.id)) return false;
  try {
    const cleanPost: any = sanitizeForFirestore(post);
    // CRITICAL: Personal per-user flags must never be persisted to Firestore on shared documents
    delete cleanPost.isBookmarkedByMe;
    delete cleanPost.isBookmarked;
    delete cleanPost.isLikedByMe;
    delete cleanPost.isRepostedByMe;
    // Strip oversized base64 authorAvatarUrl to stay well within Firestore 1MB doc limit
    if (cleanPost.authorAvatarUrl && String(cleanPost.authorAvatarUrl).length > 150000) {
      delete cleanPost.authorAvatarUrl;
    }
    if (!cleanPost.updatedAt) {
      cleanPost.updatedAt = cleanPost.timestamp || cleanPost.createdAt || new Date().toISOString();
    }
    await setDoc(doc(db, POSTS_COL, post.id), cleanPost, { merge: true });
    return true;
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, `${POSTS_COL}/${post.id}`);
    return false;
  }
}

/**
 * Update only a post's commentsCount in Firestore without overwriting concurrent likes/reposts
 */
export async function updatePostCommentsCountInFirestore(postId: string, commentsCount: number): Promise<void> {
  if (!hasFirebaseAuth() || !postId || isPostDeletedLocally(postId)) return;
  try {
    const safeCount = Math.max(0, Number(commentsCount) || 0);
    await setDoc(
      doc(db, POSTS_COL, postId),
      { commentsCount: safeCount, commentCount: safeCount },
      { merge: true }
    );
  } catch (err) {
    console.error('Error updating post commentsCount in Firestore:', err);
  }
}

/**
 * Normalize a user like key (matches reactionUtils.normalizeUserKey)
 */
function normalizeLikeKey(value: string | null | undefined): string {
  if (!value || typeof value !== 'string') return '';
  return value.toLowerCase().replace(/^@/, '').trim();
}

/**
 * Atomically toggle a user's like on a Post document in Firestore using a transaction
 * so concurrent likes from different devices/accounts never overwrite each other.
 */
export async function togglePostLikeInFirestore(
  postId: string,
  userKey: string,
  userAliases: string[] = [],
  fallbackLikedBy?: string[]
): Promise<{ likedBy: string[]; likesCount: number; updatedAt: string } | null> {
  const cleanKey = normalizeLikeKey(userKey);
  if (!hasFirebaseAuth() || !postId || !cleanKey || isPostDeletedLocally(postId)) return null;

  const aliasSet = new Set<string>([cleanKey]);
  userAliases.forEach((a) => {
    const norm = normalizeLikeKey(a);
    if (norm) aliasSet.add(norm);
  });

  try {
    const postRef = doc(db, POSTS_COL, postId);
    const nowIso = new Date().toISOString();
    const result = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(postRef);
      const data = snap.exists() ? (snap.data() as any) : null;
      const rawLikedBy: string[] = Array.isArray(data?.likedBy)
        ? data.likedBy
        : Array.isArray(fallbackLikedBy)
        ? fallbackLikedBy
        : [];

      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const item of rawLikedBy) {
        const norm = normalizeLikeKey(item);
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          deduped.push(norm);
        }
      }

      const alreadyLiked = deduped.some((k) => aliasSet.has(k));
      const nextLikedBy = alreadyLiked
        ? deduped.filter((k) => !aliasSet.has(k))
        : [...deduped, cleanKey];
      const nextCount = nextLikedBy.length;

      transaction.set(
        postRef,
        {
          likedBy: nextLikedBy,
          likesCount: nextCount,
          likes: nextCount,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      return { likedBy: nextLikedBy, likesCount: nextCount, updatedAt: nowIso };
    });
    return result;
  } catch (err) {
    console.error('Error toggling post like in Firestore transaction:', err);
    return null;
  }
}

/**
 * Atomically toggle a user's like on a Comment document in Firestore using a transaction
 */
export async function toggleCommentLikeInFirestore(
  commentId: string,
  userKey: string,
  userAliases: string[] = [],
  fallbackLikedBy?: string[]
): Promise<{ likedBy: string[]; likesCount: number; updatedAt: string } | null> {
  const cleanKey = normalizeLikeKey(userKey);
  if (!hasFirebaseAuth() || !commentId || !cleanKey || isCommentDeletedLocally(commentId)) return null;

  const aliasSet = new Set<string>([cleanKey]);
  userAliases.forEach((a) => {
    const norm = normalizeLikeKey(a);
    if (norm) aliasSet.add(norm);
  });

  try {
    const commentRef = doc(db, COMMENTS_COL, commentId);
    const nowIso = new Date().toISOString();
    const result = await runTransaction(db, async (transaction) => {
      const snap = await transaction.get(commentRef);
      const data = snap.exists() ? (snap.data() as any) : null;
      const rawLikedBy: string[] = Array.isArray(data?.likedBy)
        ? data.likedBy
        : Array.isArray(fallbackLikedBy)
        ? fallbackLikedBy
        : [];

      const deduped: string[] = [];
      const seen = new Set<string>();
      for (const item of rawLikedBy) {
        const norm = normalizeLikeKey(item);
        if (norm && !seen.has(norm)) {
          seen.add(norm);
          deduped.push(norm);
        }
      }

      const alreadyLiked = deduped.some((k) => aliasSet.has(k));
      const nextLikedBy = alreadyLiked
        ? deduped.filter((k) => !aliasSet.has(k))
        : [...deduped, cleanKey];
      const nextCount = nextLikedBy.length;

      transaction.set(
        commentRef,
        {
          likedBy: nextLikedBy,
          likesCount: nextCount,
          likes: nextCount,
          updatedAt: nowIso,
        },
        { merge: true }
      );

      return { likedBy: nextLikedBy, likesCount: nextCount, updatedAt: nowIso };
    });
    return result;
  } catch (err) {
    console.error('Error toggling comment like in Firestore transaction:', err);
    return null;
  }
}

/**
 * Fetch all posts from Firestore (one-shot fallback/hydration)
 */
export async function fetchPostsFromFirestore(): Promise<Post[]> {
  if (!hasFirebaseAuth()) return [];
  try {
    const snap = await getDocs(collection(db, POSTS_COL));
    const list: Post[] = [];
    snap.forEach((docSnap) => {
      const raw = docSnap.data() as Post;
      const p: Post = { ...raw, id: raw?.id || docSnap.id };
      if (!isDemoPost(p) && !isPostDeletedLocally(p.id)) {
        delete p.isBookmarked;
        delete p.isBookmarkedByMe;
        delete p.isLikedByMe;
        delete p.isRepostedByMe;
        list.push(p);
      }
    });
    return list;
  } catch (err) {
    console.error('Error fetching posts from Firestore:', err);
    return [];
  }
}

/**
 * Fetch all comments from Firestore (one-shot fallback/hydration)
 */
export async function fetchCommentsFromFirestore(): Promise<Comment[]> {
  if (!hasFirebaseAuth()) return [];
  try {
    const snap = await getDocs(collection(db, COMMENTS_COL));
    const list: Comment[] = [];
    snap.forEach((docSnap) => {
      const raw = docSnap.data() as Comment;
      const c: Comment = { ...raw, id: raw?.id || docSnap.id };
      if (!isDemoComment(c) && !isCommentDeletedLocally(c.id)) {
        delete c.isLikedByMe;
        list.push(c);
      }
    });
    return list;
  } catch (err) {
    console.error('Error fetching comments from Firestore:', err);
    return [];
  }
}

/**
 * Delete post from Firestore
 */
export async function deletePostFromFirestore(postId: string): Promise<void> {
  if (!hasFirebaseAuth() || !postId) return;
  try {
    await deleteDoc(doc(db, POSTS_COL, postId));
    // Also delete any comments associated with this post in Firestore
    const commentSnap = await getDocs(query(collection(db, COMMENTS_COL), where('postId', '==', postId)));
    if (!commentSnap.empty) {
      const batch = writeBatch(db);
      commentSnap.forEach((cDoc) => {
        batch.delete(cDoc.ref);
      });
      await batch.commit().catch(() => {});
    }
  } catch (err) {
    console.error('Error deleting post from Firestore:', err);
  }
}

/**
 * Subscribe to Comments in Firestore
 */
export function subscribeComments(onUpdate: (comments: Comment[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(collection(db, COMMENTS_COL), (snapshot) => {
    const list: Comment[] = [];
    snapshot.forEach((docSnap) => {
      const raw = docSnap.data() as Comment;
      const c: Comment = { ...raw, id: raw?.id || docSnap.id };
      if (!isDemoComment(c) && !isCommentDeletedLocally(c.id)) {
        delete c.isLikedByMe;
        if (Array.isArray(c.likedBy)) {
          c.likes = c.likedBy.length;
          c.likesCount = c.likedBy.length;
        }
        list.push(c);
      }
    });
    list.sort((a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime());
    onUpdate(list);
  }, (err) => {
    console.warn('Firestore comments subscription fallback/warning:', err?.message || err);
  });
}

/**
 * Save comment to Firestore
 */
export async function saveCommentToFirestore(comment: Comment): Promise<boolean> {
  if (!hasFirebaseAuth() || !comment || !comment.id || isDemoComment(comment) || isCommentDeletedLocally(comment.id)) return false;
  try {
    const cleanComment: any = sanitizeForFirestore(comment);
    delete cleanComment.isLikedByMe;
    if (!cleanComment.authorNickname) {
      cleanComment.authorNickname = '@FUHSI_Student';
    }
    if (!cleanComment.updatedAt) {
      cleanComment.updatedAt = cleanComment.timestamp || new Date().toISOString();
    }
    // Strip oversized base64 authorAvatarUrl so comment docs stay well under Firestore 1MB limit
    if (cleanComment.authorAvatarUrl && String(cleanComment.authorAvatarUrl).length > 150000) {
      delete cleanComment.authorAvatarUrl;
    }
    await setDoc(doc(db, COMMENTS_COL, comment.id), cleanComment, { merge: true });
    return true;
  } catch (err) {
    console.error('Error saving comment to Firestore:', err);
    return false;
  }
}

/**
 * Subscribe to Marketplace Approved Items
 */
export function subscribeMarketplaceApproved(onUpdate: (items: MarketplaceItem[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(
    collection(db, MARKETPLACE_APPROVED_COL),
    (snapshot) => {
      const list: MarketplaceItem[] = [];
      snapshot.forEach((docSnap) => {
        const item = docSnap.data() as MarketplaceItem;
        if (!isDemoMarketplaceItem(item)) {
          list.push(item);
        }
      });
      onUpdate(list);
    },
    (err) => {
      console.warn('Firestore marketplace subscription fallback/warning:', err?.message || err);
    }
  );
}

export async function saveMarketplaceApprovedToFirestore(item: MarketplaceItem): Promise<void> {
  if (!hasFirebaseAuth() || !item || !item.id || isDemoMarketplaceItem(item)) return;
  try {
    await setDoc(doc(db, MARKETPLACE_APPROVED_COL, item.id), sanitizeForFirestore(item), { merge: true });
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, `${MARKETPLACE_APPROVED_COL}/${item.id}`);
  }
}

export async function deleteMarketplaceApprovedFromFirestore(itemId: string): Promise<void> {
  if (!hasFirebaseAuth() || !itemId) return;
  try {
    await deleteDoc(doc(db, MARKETPLACE_APPROVED_COL, itemId));
    await deleteDoc(doc(db, MARKETPLACE_PENDING_COL, itemId));
  } catch (err) {
    logFirestoreError(err, OperationType.DELETE, `${MARKETPLACE_APPROVED_COL}/${itemId}`);
  }
}

/**
 * Subscribe to Verification Requests
 */
export function subscribeVerificationRequests(onUpdate: (reqs: VerificationRequest[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(
    collection(db, VERIFICATIONS_COL),
    (snapshot) => {
      const list: VerificationRequest[] = [];
      snapshot.forEach((docSnap) => {
        const r = docSnap.data() as VerificationRequest;
        if (!isDemoVerificationRequest(r)) {
          list.push(r);
        }
      });
      // Sort descending by timestamp / creation time
      list.sort((a, b) => {
        const timeA = new Date(a.timestamp || 0).getTime() || 0;
        const timeB = new Date(b.timestamp || 0).getTime() || 0;
        return timeB - timeA;
      });
      onUpdate(list);
    },
    (err) => {
      console.warn('Firestore verifications subscription fallback/warning:', err?.message || err);
    }
  );
}

export async function saveVerificationRequestToFirestore(req: VerificationRequest): Promise<void> {
  if (!hasFirebaseAuth() || !req || !req.id) return;
  try {
    await setDoc(doc(db, VERIFICATIONS_COL, req.id), sanitizeForFirestore(req), { merge: true });
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, `${VERIFICATIONS_COL}/${req.id}`);
  }
}

export async function saveVerificationRequestsBatchToFirestore(reqs: VerificationRequest[]): Promise<void> {
  if (!hasFirebaseAuth() || !reqs || reqs.length === 0) return;
  try {
    const batch = writeBatch(db);
    reqs.forEach((r) => {
      if (r && r.id) {
        batch.set(doc(db, VERIFICATIONS_COL, r.id), sanitizeForFirestore(r), { merge: true });
      }
    });
    await batch.commit();
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, VERIFICATIONS_COL);
  }
}

export async function deleteVerificationRequestFromFirestore(requestId: string): Promise<void> {
  if (!hasFirebaseAuth() || !requestId) return;
  try {
    await deleteDoc(doc(db, VERIFICATIONS_COL, requestId));
  } catch (err) {
    logFirestoreError(err, OperationType.DELETE, `${VERIFICATIONS_COL}/${requestId}`);
  }
}

export async function fetchPostByIdFromFirestore(postId: string): Promise<Post | null> {
  if (!hasFirebaseAuth() || !postId) return null;
  try {
    const postRef = doc(db, POSTS_COL, postId);
    const snap = await getDoc(postRef);
    if (snap.exists()) {
      const data = snap.data();
      if (data && !isDemoPost(data) && (!data.status || data.status !== 'DELETED')) {
        return data as Post;
      }
    }
  } catch (err) {
    logFirestoreError(err, OperationType.GET, `${POSTS_COL}/${postId}`);
  }
  return null;
}

/**
 * Initial seed check: if Firestore is empty, seed initial users & posts into Firestore
 */
export async function seedFirestoreInitialDataIfNeeded(initialUsers: UserProfile[], initialPosts: Post[]) {
  if (!isFirebaseAdmin()) return;
  try {
    const validUsers = (initialUsers || []).filter((u) => !isDemoUser(u) && !isDemoNickname(u.nickname));
    const usersSnap = await getDocs(collection(db, USERS_COL));
    if (usersSnap.empty && validUsers.length > 0) {
      console.log('Seeding initial non-demo users to Firestore...');
      await saveUsersBatchToFirestore(validUsers);
    }

    const validPosts = (initialPosts || []).filter((p) => !isDemoPost(p));
    const postsSnap = await getDocs(collection(db, POSTS_COL));
    if (postsSnap.empty && validPosts.length > 0) {
      console.log('Seeding initial non-demo posts to Firestore...');
      for (const p of validPosts) {
        await savePostToFirestore(p);
      }
    }
  } catch (err) {
    logFirestoreError(err, OperationType.WRITE, USERS_COL);
  }
}

/**
 * Purge all non-admin users and all posts/content from Firestore
 */
export async function purgeAllExceptAdminFromFirestore(): Promise<void> {
  if (!isFirebaseAdmin()) return;
  try {
    const usersSnap = await getDocs(collection(db, USERS_COL));
    usersSnap.forEach((docSnap) => {
      const data = docSnap.data() as UserProfile;
      if (!data.isAdmin && data.nickname !== '@modula') {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const postsSnap = await getDocs(collection(db, POSTS_COL));
    postsSnap.forEach((docSnap) => deleteDoc(docSnap.ref).catch((err) => console.error(err)));

    const commentsSnap = await getDocs(collection(db, COMMENTS_COL));
    commentsSnap.forEach((docSnap) => deleteDoc(docSnap.ref).catch((err) => console.error(err)));

    const mpApprovedSnap = await getDocs(collection(db, MARKETPLACE_APPROVED_COL));
    mpApprovedSnap.forEach((docSnap) => deleteDoc(docSnap.ref).catch((err) => console.error(err)));

    const mpPendingSnap = await getDocs(collection(db, MARKETPLACE_PENDING_COL));
    mpPendingSnap.forEach((docSnap) => deleteDoc(docSnap.ref).catch((err) => console.error(err)));

    const verifsSnap = await getDocs(collection(db, VERIFICATIONS_COL));
    verifsSnap.forEach((docSnap) => deleteDoc(docSnap.ref).catch((err) => console.error(err)));

    const reportsSnap = await getDocs(collection(db, REPORTS_COL));
    reportsSnap.forEach((docSnap) => deleteDoc(docSnap.ref).catch((err) => console.error(err)));

    console.log('Successfully purged all non-admin data and posts from Firestore.');
  } catch (err) {
    console.error('Error purging Firestore database:', err);
  }
}

/**
 * Purge all demo accounts and demo content from Firestore
 */
export async function purgeDemoAccountsFromFirestore(): Promise<void> {
  if (!isFirebaseAdmin()) return;
  try {
    const usersSnap = await getDocs(collection(db, USERS_COL));
    usersSnap.forEach((docSnap) => {
      const data = docSnap.data() as UserProfile;
      if (isDemoUser(data) || isDemoNickname(data.nickname) || isDemoNickname(data.realName)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const postsSnap = await getDocs(collection(db, POSTS_COL));
    postsSnap.forEach((docSnap) => {
      const data = docSnap.data() as Post;
      if (isDemoPost(data) || isDemoNickname(data.authorNickname) || isDemoNickname(data.nickname)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const commentsSnap = await getDocs(collection(db, COMMENTS_COL));
    commentsSnap.forEach((docSnap) => {
      const data = docSnap.data() as Comment;
      if (isDemoComment(data) || isDemoNickname(data.authorNickname) || isDemoNickname(data.replyToNickname)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const mpApprovedSnap = await getDocs(collection(db, MARKETPLACE_APPROVED_COL));
    mpApprovedSnap.forEach((docSnap) => {
      const data = docSnap.data() as MarketplaceItem;
      if (isDemoMarketplaceItem(data) || isDemoNickname(data.sellerNickname)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const mpPendingSnap = await getDocs(collection(db, MARKETPLACE_PENDING_COL));
    mpPendingSnap.forEach((docSnap) => {
      const data = docSnap.data() as MarketplaceItem;
      if (isDemoMarketplaceItem(data) || isDemoNickname(data.sellerNickname)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const verifsSnap = await getDocs(collection(db, VERIFICATIONS_COL));
    verifsSnap.forEach((docSnap) => {
      const data = docSnap.data() as VerificationRequest;
      if (isDemoVerificationRequest(data) || isDemoNickname(data.applicantNickname)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    const dmsSnap = await getDocs(collection(db, DIRECT_MESSAGES_COL));
    dmsSnap.forEach((docSnap) => {
      const data = docSnap.data() as DirectMessage;
      if (isDemoDirectMessage(data) || isDemoNickname(data.senderNickname) || isDemoNickname(data.receiverNickname)) {
        deleteDoc(docSnap.ref).catch((err) => console.error(err));
      }
    });

    console.log('Successfully completed Firestore cleanup of demo accounts and content.');
  } catch (err) {
    console.error('Error cleaning demo accounts from Firestore:', err);
  }
}

/**
 * Subscribe to Direct Messages filtered by conversation ID in Firestore
 */
export function subscribeDirectMessagesByConversation(
  conversationId: string,
  onUpdate: (messages: DirectMessage[]) => void,
  onError?: (err: any) => void
) {
  if (!hasFirebaseAuth() || !conversationId) {
    onUpdate([]);
    return () => {};
  }

  try {
    const q = query(
      collection(db, DIRECT_MESSAGES_COL),
      where('conversationId', '==', conversationId)
    );

    return onSnapshot(
      q,
      (snapshot) => {
        const list: DirectMessage[] = [];
        snapshot.forEach((docSnap) => {
          const msg = docSnap.data() as DirectMessage;
          if (!isDemoDirectMessage(msg)) {
            list.push(msg);
          }
        });
        // Sort chronologically by timestamp, falling back to ID
        list.sort((a, b) => {
          const tA = new Date(a.timestamp || 0).getTime() || 0;
          const tB = new Date(b.timestamp || 0).getTime() || 0;
          if (tA !== tB) return tA - tB;
          return (a.id || '').localeCompare(b.id || '');
        });
        onUpdate(list);
      },
      (err) => {
        console.error(`Firestore error subscribing to direct messages for ${conversationId}:`, err);
        if (onError) onError(err);
      }
    );
  } catch (err) {
    console.error('Failed to create direct messages subscription:', err);
    if (onError) onError(err);
    return () => {};
  }
}

/**
 * Save single direct message to Firestore
 */
export async function saveDirectMessageToFirestore(msg: DirectMessage): Promise<void> {
  if (!hasFirebaseAuth() || !msg || !msg.id || isDemoDirectMessage(msg)) return;
  try {
    await setDoc(doc(db, DIRECT_MESSAGES_COL, msg.id), sanitizeForFirestore(msg), { merge: true });
  } catch (err) {
    console.error('Error saving direct message to Firestore:', err);
  }
}

/**
 * Subscribe to Verification Fee from Firestore
 */
export function subscribeVerificationFee(onUpdate: (fee: number) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(
    doc(db, SETTINGS_COL, VERIFICATION_SETTINGS_DOC),
    (docSnap) => {
      if (docSnap.exists()) {
        const data = docSnap.data();
        if (typeof data?.verificationFee === 'number' && !isNaN(data.verificationFee)) {
          onUpdate(data.verificationFee);
        }
      }
    },
    (err) => {
      console.warn('Firestore verification fee subscription warning:', err?.message || err);
    }
  );
}

/**
 * Save Verification Fee to Firestore
 */
export async function saveVerificationFeeToFirestore(fee: number): Promise<void> {
  if (!isFirebaseAdmin() || typeof fee !== 'number' || isNaN(fee)) return;
  try {
    await setDoc(
      doc(db, SETTINGS_COL, VERIFICATION_SETTINGS_DOC),
      { verificationFee: fee, updatedAt: new Date().toISOString() },
      { merge: true }
    );
  } catch (err) {
    console.error('Error saving verification fee to Firestore:', err);
  }
}

/**
 * Subscribe to all direct messages
 */
export function subscribeAllDirectMessages(onUpdate: (messages: DirectMessage[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(
    collection(db, DIRECT_MESSAGES_COL),
    (snapshot) => {
      const list: DirectMessage[] = [];
      snapshot.forEach((docSnap) => {
        const msg = docSnap.data() as DirectMessage;
        if (!isDemoDirectMessage(msg)) {
          list.push(msg);
        }
      });
      onUpdate(list);
    },
    (err) => {
      console.warn('Firestore all direct messages subscription fallback/warning:', err?.message || err);
    }
  );
}

/**
 * Subscribe to Help Desk Inquiries & Appeals from Firestore
 */
export function subscribeHelpDeskInquiries(onUpdate: (inquiries: HelpDeskInquiry[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(
    collection(db, HELPDESK_COL),
    (snapshot) => {
      const list: HelpDeskInquiry[] = [];
      snapshot.forEach((docSnap) => {
        const inq = docSnap.data() as HelpDeskInquiry;
        if (inq && inq.id) {
          list.push(inq);
        }
      });
      // Sort descending by createdAt
      list.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      onUpdate(list);
    },
    (err) => {
      console.warn('Firestore help desk inquiries subscription fallback/warning:', err?.message || err);
    }
  );
}

/**
 * Save Help Desk inquiry or appeal to Firestore
 */
export async function saveHelpDeskInquiryToFirestore(inquiry: HelpDeskInquiry): Promise<void> {
  if (!hasFirebaseAuth() || !inquiry || !inquiry.id) return;
  try {
    await setDoc(doc(db, HELPDESK_COL, inquiry.id), sanitizeForFirestore(inquiry), { merge: true });
  } catch (err) {
    console.error('Error saving Help Desk inquiry to Firestore:', err);
  }
}

/**
 * Update Help Desk inquiry status in Firestore
 */
export async function updateHelpDeskInquiryStatus(inquiryId: string, status: 'PENDING' | 'RESOLVED' | 'UNDER_REVIEW', adminNotes?: string): Promise<void> {
  if (!isFirebaseAdmin() || !inquiryId) return;
  try {
    await setDoc(
      doc(db, HELPDESK_COL, inquiryId),
      sanitizeForFirestore({
        status,
        ...(adminNotes ? { adminNotes } : {}),
        resolvedAt: status === 'RESOLVED' ? new Date().toISOString() : undefined,
      }),
      { merge: true }
    );
  } catch (err) {
    console.error('Error updating Help Desk inquiry status:', err);
  }
}

/**
 * Subscribe to all follow relationships in real-time
 */
export function subscribeFollows(onUpdate: (follows: FollowRecord[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  return onSnapshot(
    collection(db, FOLLOWS_COL),
    (snapshot) => {
      const list: FollowRecord[] = [];
      snapshot.forEach((docSnap) => {
        const item = docSnap.data() as FollowRecord;
        if (
          item &&
          item.followerNickname &&
          item.followingNickname &&
          !isDemoNickname(item.followerNickname) &&
          !isDemoNickname(item.followingNickname)
        ) {
          list.push(item);
        }
      });
      onUpdate(list);
    },
    (err) => {
      console.warn('Firestore follows subscription fallback/warning:', err?.message || err);
    }
  );
}

/**
 * Save single follow relationship to Firestore
 */
export async function saveFollowToFirestore(follow: FollowRecord): Promise<void> {
  if (!hasFirebaseAuth() || !follow || !follow.id || !follow.followerNickname || !follow.followingNickname) return;
  if (isDemoNickname(follow.followerNickname) || isDemoNickname(follow.followingNickname)) return;
  try {
    await setDoc(doc(db, FOLLOWS_COL, follow.id), sanitizeForFirestore(follow), { merge: true });
  } catch (err) {
    console.error('Error saving follow relationship to Firestore:', err);
  }
}

/**
 * Delete a follow relationship from Firestore
 */
export async function deleteFollowFromFirestore(docId: string): Promise<void> {
  if (!hasFirebaseAuth() || !docId) return;
  try {
    await deleteDoc(doc(db, FOLLOWS_COL, docId));
  } catch (err) {
    console.error('Error deleting follow relationship from Firestore:', err);
  }
}

/**
 * Subscribe to all chat groups from Firestore in real-time
 */
export function subscribeChatGroups(onUpdate: (groups: ChatGroup[]) => void) {
  if (!hasFirebaseAuth()) return () => {};
  try {
    return onSnapshot(
      collection(db, CHAT_GROUPS_COL),
      (snapshot) => {
        const list: ChatGroup[] = [];
        snapshot.forEach((docSnap) => {
          const group = docSnap.data() as ChatGroup;
          if (group && group.id && !group.isDeleted) {
            list.push(group);
          }
        });
        onUpdate(list);
      },
      (err) => {
        console.warn('Firestore chat groups subscription warning:', err?.message || err);
      }
    );
  } catch (err) {
    console.error('Failed to subscribe to chat groups:', err);
    return () => {};
  }
}

/**
 * Save single chat group to Firestore
 */
export async function saveChatGroupToFirestore(group: ChatGroup): Promise<void> {
  if (!hasFirebaseAuth() || !group || !group.id) return;
  try {
    await setDoc(doc(db, CHAT_GROUPS_COL, group.id), sanitizeForFirestore(group), { merge: true });
  } catch (err) {
    console.error('Error saving chat group to Firestore:', err);
  }
}

/**
 * Delete chat group from Firestore
 */
export async function deleteChatGroupFromFirestore(groupId: string): Promise<void> {
  if (!hasFirebaseAuth() || !groupId) return;
  try {
    await deleteDoc(doc(db, CHAT_GROUPS_COL, groupId));
  } catch (err) {
    console.error('Error deleting chat group from Firestore:', err);
  }
}

export interface FirestoreSyncSummary {
  totalUsers: number;
  newUsersAdded: number;
  totalPosts: number;
  totalComments: number;
  totalMarketplace: number;
  totalVerifications: number;
  totalFollows: number;
  syncedAt: string;
}

/**
 * Safely pull records from Firestore (read-only against Firestore) while authenticated
 * as the verified admin, merge them with localStorage & central server DB, and emit UI refresh events.
 */
export async function syncAllFromFirestoreToLocalAndServer(): Promise<FirestoreSyncSummary> {
  if (!isFirebaseAdmin()) {
    throw new Error(`Please sign in with the authorized admin Google account (${FIREBASE_ADMIN_EMAIL}) first.`);
  }

  const [usersSnap, deletedSnap, postsSnap, commentsSnap, mpSnap, verifSnap, followsSnap] = await Promise.all([
    getDocs(collection(db, USERS_COL)),
    getDocs(collection(db, DELETED_USERS_COL)).catch((err) => {
      logFirestoreError(err, OperationType.LIST, DELETED_USERS_COL);
      return null;
    }),
    getDocs(collection(db, POSTS_COL)).catch((err) => {
      logFirestoreError(err, OperationType.LIST, POSTS_COL);
      return null;
    }),
    getDocs(collection(db, COMMENTS_COL)).catch((err) => {
      logFirestoreError(err, OperationType.LIST, COMMENTS_COL);
      return null;
    }),
    getDocs(collection(db, MARKETPLACE_APPROVED_COL)).catch((err) => {
      logFirestoreError(err, OperationType.LIST, MARKETPLACE_APPROVED_COL);
      return null;
    }),
    getDocs(collection(db, VERIFICATIONS_COL)).catch((err) => {
      logFirestoreError(err, OperationType.LIST, VERIFICATIONS_COL);
      return null;
    }),
    getDocs(collection(db, FOLLOWS_COL)).catch((err) => {
      logFirestoreError(err, OperationType.LIST, FOLLOWS_COL);
      return null;
    }),
  ]);

  // 1. Collect deleted tombstones from Firestore
  const delIds: string[] = [];
  const delNicks: string[] = [];
  const delIdSet = new Set<string>();
  const delNickSet = new Set<string>();
  if (deletedSnap) {
    deletedSnap.forEach((docSnap) => {
      const data = docSnap.data();
      if (!data) return;
      if (data.userId) {
        const cleanId = String(data.userId).trim();
        delIds.push(cleanId);
        delIdSet.add(cleanId);
      } else if (docSnap.id && docSnap.id.startsWith('usr_')) {
        delIds.push(docSnap.id);
        delIdSet.add(docSnap.id);
      }
      if (data.nickname) {
        const cleanNick = String(data.nickname).toLowerCase().replace(/^@/, '').trim();
        delNicks.push(cleanNick);
        delNickSet.add(cleanNick);
      }
    });
  }
  if (delIds.length > 0 || delNicks.length > 0) {
    syncDeletedTombstones(delIds, delNicks);
  }

  // 2. Collect users
  const fsUsers: UserProfile[] = [];
  usersSnap.forEach((docSnap) => {
    const raw = docSnap.data() as UserProfile;
    if (!raw || (!raw.id && !raw.nickname)) return;
    if (isDemoUser(raw) || isDemoNickname(raw.nickname)) return;
    const uId = String(raw.id || docSnap.id).trim();
    const uNick = String(raw.nickname || '').toLowerCase().replace(/^@/, '').trim();
    if (uId !== 'usr_admin_modula' && uNick !== 'modula' && (delIdSet.has(uId) || delNickSet.has(uNick))) {
      return;
    }
    const normalized: UserProfile = { ...raw, id: uId };
    fsUsers.push(isModulaAccount(normalized) ? sanitizeModulaProfile(normalized) : normalized);
  });

  // 3. Collect posts
  const fsPosts: Post[] = [];
  if (postsSnap) {
    postsSnap.forEach((docSnap) => {
      const raw = docSnap.data() as Post;
      if (!raw) return;
      const pId = String(raw.id || docSnap.id);
      if (isDemoPost(raw) || isPostDeletedLocally(pId)) return;
      fsPosts.push({ ...raw, id: pId });
    });
  }

  // 4. Collect comments
  const fsComments: Comment[] = [];
  if (commentsSnap) {
    commentsSnap.forEach((docSnap) => {
      const raw = docSnap.data() as Comment;
      if (!raw) return;
      const cId = String(raw.id || docSnap.id);
      if (isDemoComment(raw) || isCommentDeletedLocally(cId) || isPostDeletedLocally(raw.postId)) return;
      fsComments.push({ ...raw, id: cId });
    });
  }

  // 5. Collect marketplace items
  const fsMarketplace: MarketplaceItem[] = [];
  if (mpSnap) {
    mpSnap.forEach((docSnap) => {
      const raw = docSnap.data() as MarketplaceItem;
      if (!raw || isDemoMarketplaceItem(raw)) return;
      fsMarketplace.push({ ...raw, id: raw.id || docSnap.id });
    });
  }

  // 6. Collect verification requests
  const fsVerifs: VerificationRequest[] = [];
  if (verifSnap) {
    verifSnap.forEach((docSnap) => {
      const raw = docSnap.data() as VerificationRequest;
      if (!raw || isDemoVerificationRequest(raw)) return;
      fsVerifs.push({ ...raw, id: raw.id || docSnap.id });
    });
  }

  // 7. Collect follows
  const fsFollows: FollowRecord[] = [];
  if (followsSnap) {
    followsSnap.forEach((docSnap) => {
      const raw = docSnap.data() as FollowRecord;
      if (!raw || !raw.followerNickname || !raw.followingNickname) return;
      fsFollows.push({ ...raw, id: raw.id || docSnap.id });
    });
  }

  // Merge cleanly into localStorage so no existing non-deleted snapshot record is lost
  const readLocal = <T>(key: string): T[] => {
    try {
      const raw = localStorage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  };

  const localUsers = readLocal<UserProfile>('fuhsi_users_db');
  const existingUserIds = new Set(localUsers.map((u) => String(u.id || '').trim()).filter(Boolean));
  const mergedUsers = mergeUsers(localUsers, fsUsers).filter((u) => !isUserPermanentlyDeleted(u));
  const newUsersAdded = mergedUsers.filter((u) => u.id && !existingUserIds.has(String(u.id).trim())).length;

  const mergedPosts = mergePosts(readLocal<Post>('fuhsi_posts_db'), fsPosts);
  const mergedComments = mergeComments(readLocal<Comment>('fuhsi_comments_db'), fsComments);
  const mergedMarketplace = mergeMarketplaceItems(readLocal<MarketplaceItem>('fuhsi_marketplace_approved_db'), fsMarketplace);
  const mergedVerifs = mergeVerificationRequests(readLocal<VerificationRequest>('fuhsi_verifications_db'), fsVerifs);
  const mergedFollows = mergeFollows(readLocal<FollowRecord>('fuhsi_user_follows_v1'), fsFollows);

  try {
    localStorage.setItem('fuhsi_users_db', JSON.stringify(mergedUsers));
    if (mergedPosts.length > 0) localStorage.setItem('fuhsi_posts_db', JSON.stringify(mergedPosts));
    if (mergedComments.length > 0) localStorage.setItem('fuhsi_comments_db', JSON.stringify(mergedComments));
    if (mergedMarketplace.length > 0) localStorage.setItem('fuhsi_marketplace_approved_db', JSON.stringify(mergedMarketplace));
    if (mergedVerifs.length > 0) localStorage.setItem('fuhsi_verifications_db', JSON.stringify(mergedVerifs));
    if (mergedFollows.length > 0) localStorage.setItem('fuhsi_user_follows_v1', JSON.stringify(mergedFollows));
  } catch (err) {
    console.warn('Local cache quota warning during Firestore sync:', err);
  }

  // Persist merged records back to the central server DB so they survive reloads and devices
  await pushServerDbSync({
    users: mergedUsers,
    posts: mergedPosts,
    comments: mergedComments,
    marketplaceItems: mergedMarketplace,
    verificationRequests: mergedVerifs,
    follows: mergedFollows,
    deletedUserIds: delIds,
    deletedUserNicknames: delNicks,
  } as any).catch((err) => console.warn('Server DB sync warning after Firestore pull:', err));

  if (typeof window !== 'undefined') {
    window.dispatchEvent(new CustomEvent('fuhsi_users_updated'));
    window.dispatchEvent(new CustomEvent('fuhsi_posts_updated'));
    window.dispatchEvent(new CustomEvent('fuhsi_comments_updated'));
    window.dispatchEvent(new CustomEvent('fuhsi_marketplace_updated'));
  }

  return {
    totalUsers: mergedUsers.length,
    newUsersAdded,
    totalPosts: mergedPosts.length,
    totalComments: mergedComments.length,
    totalMarketplace: mergedMarketplace.length,
    totalVerifications: mergedVerifs.length,
    totalFollows: mergedFollows.length,
    syncedAt: new Date().toISOString(),
  };
}
