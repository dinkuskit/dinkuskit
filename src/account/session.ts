import type { MerchantAuth } from './auth.ts';
import type { MerchantAccountRow } from './store.ts';
import { loadMerchantAccountByUserId } from './store.ts';
import { listMemberships, selectOrganization } from './organizations.ts';
import { authorizeOrganization } from './organizations.ts';
import { canonicalAccountId } from './identity.ts';
import { ACCOUNT_ISSUER } from './config.ts';

export type ResolvedMerchant = {
  userId: string;
  email: string;
  subject: string;
  accountId: string;
  organizationId: string;
};

/** sessionId is the Better Auth sign-in session; Ship's sign-in is bound to it. */
export type AuthenticatedLogin = { userId: string; email: string; sessionId: string };

export async function resolveLogin(
  auth: MerchantAuth,
  db: D1Database,
  request: Request,
  forwardCookies?: (cookies: string[]) => void,
): Promise<AuthenticatedLogin | null> {
  // Verify the session and active merchant account before allowing Better Auth to refresh D1 or emit cookies.
  const initial = await auth.api.getSession({
    headers: request.headers,
    query: { disableRefresh: true },
  });
  if (!initial?.user?.id || !initial.session?.id) return null;
  const account = await loadMerchantAccountByUserId(db, initial.user.id);
  if (!account || account.disabled) return null;
  if (!forwardCookies) {
    return { userId: initial.user.id, email: initial.user.email, sessionId: initial.session.id };
  }
  const { headers, response: refreshed } = await auth.api.getSession({
    headers: request.headers,
    query: { disableRefresh: false },
    returnHeaders: true,
  });
  if (!refreshed?.user?.id || refreshed.user.id !== initial.user.id || !refreshed.session?.id) return null;
  forwardCookies(headers.getSetCookie());
  return { userId: refreshed.user.id, email: refreshed.user.email, sessionId: refreshed.session.id };
}

export async function resolveMerchant(auth: MerchantAuth, db: D1Database, request: Request): Promise<ResolvedMerchant | null> {
  return resolveMerchantForLogin(db, await resolveLogin(auth, db, request));
}

/** Login authenticates the person; selected current membership authorizes the business. */
export async function resolveMerchantForLogin(db: D1Database, login: AuthenticatedLogin | null): Promise<ResolvedMerchant | null> {
  if (!login) return null;
  const account = await loadCurrentMerchant(db, login.userId);
  return account ? { ...login, subject: account.subject, accountId: account.accountId, organizationId: account.organizationId } : null;
}

export async function loadCurrentMerchant(db: D1Database, userId: string): Promise<(MerchantAccountRow & { organizationId: string }) | null> {
  const account = await loadMerchantAccountByUserId(db, userId);
  if (!account || account.disabled) return null;
  const memberships = await listMemberships(db, userId);
  const selectedRow = await db.prepare(
    `SELECT o.organization_id, o.authority_subject
     FROM dinkuskit_user_selection s
     JOIN dinkuskit_organization o ON o.organization_id = s.organization_id
     WHERE s.user_id = ?`,
  ).bind(userId).first<{ organization_id: string; authority_subject: string }>();
  if (selectedRow) {
    const selected = await authorizeOrganization(db, userId, selectedRow.organization_id);
    if (!selected) return null;
    return {
      ...account,
      subject: selected.authoritySubject,
      accountId: canonicalAccountId(ACCOUNT_ISSUER, selected.authoritySubject),
      organizationId: selected.organizationId,
    };
  }
  const fallback = memberships.find(item => item.status === 'active' || item.status === 'pending_operator');
  if (!fallback) return null;
  const organizationId = fallback.organizationId;
  await selectOrganization(db, userId, organizationId);
  return {
    ...account,
    subject: fallback.authoritySubject,
    accountId: canonicalAccountId(ACCOUNT_ISSUER, fallback.authoritySubject),
    organizationId,
  };
}
