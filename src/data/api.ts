// THE DATA LAYER.
// Every screen gets its data from the functions in this file and nowhere else.
// They read and write the SACCO's Firestore database, the same one the admin
// portal and USSD use. firestore.rules let a member read only their own
// records and create only a pending loan request.
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  User,
  createUserWithEmailAndPassword,
  onAuthStateChanged,
  sendEmailVerification,
  sendPasswordResetEmail,
  signInWithEmailAndPassword,
  signOut as firebaseSignOut,
} from 'firebase/auth';
import {
  addDoc,
  collection,
  doc,
  getDoc,
  getDocs,
  limit,
  query,
  serverTimestamp,
  setDoc,
  where,
} from 'firebase/firestore';
import { auth, db } from './firebase';
import { calculateRisk } from './riskScore';
import { AppNotification, Channel, Deposit, Loan, LoanStatus, Member, MemberHistory, RiskResult, StatementData } from './types';
import { formatDate, formatMonthLabel, formatUGX } from '../utils/format';
import { loanTotals } from '../utils/loanMath';

export const MAX_LOAN_MULTIPLE = 3; // shown only when the SACCO has set no loan limit
export const INTEREST_RATE = 12; // percent a year; the SACCO's schedule is set on approval
export const TERM_OPTIONS = [6, 12, 18, 24];
export const EXAMPLE_REQUEST = 200000; // used to show an example score before a request is made

// Today on the phone, as YYYY-MM-DD.
function localDate(date: Date): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
export const TODAY = localDate(new Date());

type Data = Record<string, any>;

function toDateString(value: any): string {
  if (!value) return TODAY;
  const date = typeof value.toDate === 'function' ? value.toDate() : new Date(value);
  return Number.isNaN(date.getTime()) ? TODAY : localDate(date);
}

function friendlyError(error: unknown, fallback: string): Error {
  const code = (error as { code?: string })?.code ?? '';
  const messages: Record<string, string> = {
    'auth/invalid-credential': 'Wrong email or password.',
    'auth/wrong-password': 'Wrong email or password.',
    'auth/user-not-found': 'Wrong email or password.',
    'auth/invalid-email': 'Enter a valid email address.',
    'auth/weak-password': 'Choose a password with 8 or more characters.',
    'auth/too-many-requests': 'Too many attempts. Wait a few minutes and try again.',
    'auth/network-request-failed': 'No internet connection. Check your data or Wi-Fi.',
    'permission-denied': 'Your account is not allowed to do that. Contact your SACCO.',
    unavailable: 'No internet connection. Check your data or Wi-Fi.',
  };
  if (messages[code]) return new Error(messages[code]);
  return error instanceof Error && !code ? error : new Error(fallback);
}

// ---------- Accounts ----------
// The member record (kept by the SACCO in the admin portal) is the source of
// truth. A member activates the app with the email the SACCO registered,
// confirms it from the link Firebase emails, and is then linked to the
// record by users/{uid}.
let current: { member: Member; uid: string; memberNo: string } | null = null;
const pendingKey = (email: string) => `imara.pendingMemberNumber.${email.toLowerCase()}`;

function toMember(id: string, data: Data): Member {
  return {
    id,
    memberNumber: String(data.memberNo ?? ''),
    fullName: String(data.name ?? 'Member'),
    email: String(data.email ?? ''),
    phone: String(data.phone ?? ''),
    joinedDate: toDateString(data.createdAt),
    loanLimit: Number(data.loanLimit) || 0,
  };
}

async function requireVerified(user: User): Promise<void> {
  await user.reload();
  if (user.emailVerified) {
    // The rules read email_verified from the login token, which can predate
    // the click on the email link: fetch a fresh one.
    await user.getIdToken(true);
    return;
  }
  try {
    await sendEmailVerification(user);
  } catch {
    // Sent recently: Firebase limits how often; the earlier link still works.
  }
  await firebaseSignOut(auth);
  throw new Error(
    `Confirm your email first: open the link we sent to ${user.email} (check Spam too), then sign in.`,
  );
}

// Finds (or, on first sign-in, creates) the link from this login to the
// member record with the same email.
// Sign-in and the session listener both link on a first sign-in: share one
// attempt so they do not race to create the same users/{uid} document.
let linking: { uid: string; promise: Promise<Member> } | null = null;

function linkMember(user: User): Promise<Member> {
  if (linking?.uid !== user.uid) {
    const promise = linkMemberOnce(user);
    linking = { uid: user.uid, promise };
    promise.catch(() => {
      if (linking?.promise === promise) linking = null;
    });
  }
  return linking.promise;
}

async function linkMemberOnce(user: User): Promise<Member> {
  const email = String(user.email ?? '').toLowerCase();
  const link = await getDoc(doc(db, 'users', user.uid));
  let memberId: string;
  if (link.exists()) {
    memberId = String(link.data().memberId);
  } else {
    const found = await getDocs(query(collection(db, 'members'), where('email', '==', email), limit(2)));
    if (found.empty) {
      await firebaseSignOut(auth);
      throw new Error('No member record uses this email. Ask your SACCO to register it in the admin portal.');
    }
    if (found.size > 1) {
      await firebaseSignOut(auth);
      throw new Error('Two member records use this email. Ask your SACCO to fix it.');
    }
    const record = found.docs[0];
    const expected = await AsyncStorage.getItem(pendingKey(email));
    const normalize = (value: string) => value.replace(/\s+/g, '').toUpperCase();
    if (expected && normalize(expected) !== normalize(String(record.data().memberNo ?? ''))) {
      await firebaseSignOut(auth);
      throw new Error('That member number does not match the one registered for this email. Check with your SACCO.');
    }
    await setDoc(doc(db, 'users', user.uid), {
      memberId: record.id,
      memberNo: record.data().memberNo,
      name: record.data().name ?? '',
      email: user.email,
      phone: record.data().phone ?? '',
      createdAt: serverTimestamp(),
    });
    await AsyncStorage.removeItem(pendingKey(email));
    memberId = record.id;
  }
  const memberDoc = await getDoc(doc(db, 'members', memberId));
  if (!memberDoc.exists()) throw new Error('Member account not found. Contact your SACCO.');
  const member = toMember(memberDoc.id, memberDoc.data());
  current = { member, uid: user.uid, memberNo: member.memberNumber };
  return member;
}

export async function signIn(email: string, password: string): Promise<Member> {
  try {
    const { user } = await signInWithEmailAndPassword(auth, email.trim(), password);
    await requireVerified(user);
    return await linkMember(user);
  } catch (error) {
    throw friendlyError(error, 'Could not sign in. Please try again.');
  }
}

// Restores the member when the app opens and Firebase still has the login.
export function restoreSession(onMember: (member: Member | null) => void): () => void {
  return onAuthStateChanged(auth, (user) => {
    if (!user) {
      onMember(null);
      return;
    }
    // Signing in handles a login whose email is not yet confirmed.
    if (!user.emailVerified) return;
    linkMember(user).then(onMember, () => undefined);
  });
}

export async function signOut(): Promise<void> {
  current = null;
  linking = null;
  await firebaseSignOut(auth);
}

// Creates the login for a member the SACCO registered. Firebase emails a link
// to confirm the address; the account is linked on the first sign-in after.
export async function activateAccount(memberNumber: string, email: string, password: string): Promise<Member> {
  const address = email.trim().toLowerCase();
  if (!memberNumber.trim()) throw new Error('Enter your member number.');
  if (password.length < 8) throw new Error('Choose a password with 8 or more characters.');
  let user: User;
  try {
    user = (await createUserWithEmailAndPassword(auth, address, password)).user;
  } catch (error) {
    if ((error as { code?: string })?.code !== 'auth/email-already-in-use') {
      throw friendlyError(error, 'Could not create your account.');
    }
    try {
      user = (await signInWithEmailAndPassword(auth, address, password)).user;
    } catch {
      throw new Error('This email already has an account. Sign in, or use "Forgot password".');
    }
  }
  await AsyncStorage.setItem(pendingKey(address), memberNumber.trim());
  if (!user.emailVerified) await requireVerified(user);
  return linkMember(user);
}

export async function requestPasswordReset(email: string): Promise<void> {
  if (!email.trim()) throw new Error('Enter the email linked to your member account.');
  try {
    await sendPasswordResetEmail(auth, email.trim());
  } catch (error) {
    throw friendlyError(error, 'Could not send the reset email.');
  }
}

// ---------- Reading the member's records ----------
async function memberRecords(name: string, memberId: string): Promise<{ id: string; data: Data }[]> {
  const snapshot = await getDocs(query(collection(db, name), where('memberId', '==', memberId)));
  return snapshot.docs.map((item) => ({ id: item.id, data: item.data() }));
}

const CHANNELS: Record<string, Channel> = {
  'Mobile Money': 'Mobile money',
  Till: 'Till',
  'Bank transfer': 'Bank transfer',
  Cash: 'Cash',
};

// ---------- Deposits ----------
// Only deposits the SACCO has confirmed count as savings.
export async function getDeposits(memberId: string): Promise<Deposit[]> {
  const rows = await memberRecords('deposits', memberId);
  return rows
    .filter(({ data }) => data.status !== 'pending' && data.status !== 'rejected')
    .map(({ id, data }) => ({
      id,
      memberId,
      amount: Number(data.amount) || 0,
      channel: CHANNELS[String(data.method)] ?? 'Till',
      date: toDateString(data.receivedAt ?? data.createdAt),
      reference: String(data.reference || 'Recorded by SACCO'),
    }))
    .sort((a, b) => b.date.localeCompare(a.date));
}

export async function getTotalSavings(memberId: string): Promise<number> {
  const list = await getDeposits(memberId);
  return list.reduce((sum, d) => sum + d.amount, 0);
}

// ---------- Loans ----------
const STATUSES: Record<string, LoanStatus> = {
  pending: 'Pending',
  active: 'Approved',
  rejected: 'Rejected',
  repaid: 'Repaid',
};

function toLoan(id: string, data: Data): Loan {
  const total = Number(data.totalPayable ?? data.amount) || 0;
  const outstanding = Number(data.outstandingBalance ?? total) || 0;
  const schedule: Data[] = Array.isArray(data.schedule) ? data.schedule : [];
  const next = schedule.find((item) => (Number(item.paid) || 0) < (Number(item.payment) || 0));
  const status = STATUSES[String(data.status)] ?? 'Pending';
  return {
    id,
    memberId: String(data.memberId),
    type: data.source === 'USSD' ? 'Quick loan (USSD)' : 'Loan',
    amountRequested: Number(data.amount) || 0,
    interestRate: Number(data.annualRate) || 0,
    termMonths: Number(data.termMonths) || 0,
    purpose: String(data.purpose || 'Not stated'),
    status,
    appliedDate: toDateString(data.createdAt),
    decidedDate: data.approvedAt || data.reviewedAt ? toDateString(data.approvedAt ?? data.reviewedAt) : undefined,
    completedDate: status === 'Repaid' ? toDateString(data.lastRepaymentAt) : undefined,
    repaid: Math.max(0, total - outstanding),
    outstanding: status === 'Approved' ? outstanding : 0,
    totalPayable: total,
    nextDueDate: next ? String(next.dueDate) : undefined,
  };
}

export async function getLoans(memberId: string): Promise<Loan[]> {
  const rows = await memberRecords('loans', memberId);
  return rows
    .map(({ id, data }) => toLoan(id, data))
    .sort((a, b) => b.appliedDate.localeCompare(a.appliedDate) || b.id.localeCompare(a.id));
}

export async function getLoan(loanId: string): Promise<Loan | undefined> {
  const snapshot = await getDoc(doc(db, 'loans', loanId));
  return snapshot.exists() ? toLoan(snapshot.id, snapshot.data()) : undefined;
}

// A pending request the SACCO approves or rejects in the admin portal.
export async function applyForLoan(
  memberId: string,
  amount: number,
  termMonths: number,
  purpose: string,
): Promise<Loan> {
  if (!current || current.member.id !== memberId) throw new Error('Please sign in again.');
  if (!Number.isSafeInteger(amount) || amount <= 0) throw new Error('Enter the amount you want to borrow.');
  const loans = await getLoans(memberId);
  if (loans.some((l) => l.status === 'Pending')) {
    throw new Error('You already have a pending application. Please wait for a decision.');
  }
  const memberDoc = await getDoc(doc(db, 'members', memberId));
  const loanLimit = Number(memberDoc.data()?.loanLimit) || 0;
  if (amount > loanLimit) {
    throw new Error(loanLimit > 0
      ? `Your loan limit is ${formatUGX(loanLimit)}. Enter a smaller amount.`
      : 'Your SACCO has not set a loan limit for you yet. Contact your SACCO.');
  }
  try {
    const ref = await addDoc(collection(db, 'loans'), {
      userId: current.uid,
      memberId,
      memberName: current.member.fullName,
      memberNo: current.memberNo,
      amount,
      annualRate: INTEREST_RATE,
      termMonths,
      purpose: purpose.trim() || 'Not stated',
      guarantorName: '',
      guarantorPhone: '',
      status: 'pending',
      createdAt: serverTimestamp(),
      createdBy: current.uid,
    });
    return {
      id: ref.id,
      memberId,
      type: 'Loan',
      amountRequested: amount,
      interestRate: INTEREST_RATE,
      termMonths,
      purpose: purpose.trim() || 'Not stated',
      status: 'Pending',
      appliedDate: TODAY,
      repaid: 0,
    };
  } catch (error) {
    throw friendlyError(error, 'Could not send your application. Please try again.');
  }
}

export function loanOutstanding(loan: Loan): number {
  if (loan.status !== 'Approved') return 0;
  if (loan.outstanding !== undefined) return loan.outstanding;
  const { total } = loanTotals(loan.amountRequested, loan.interestRate, loan.termMonths);
  return Math.max(0, total - loan.repaid);
}

export function nextInstalmentDate(loan: Loan): string {
  return loan.nextDueDate ?? loan.decidedDate ?? TODAY;
}

// ---------- Risk score ----------
// Worked out from the member's own records: months in the SACCO, months with
// a confirmed deposit (last 12), and loan instalments paid so far.
export async function getRisk(memberId: string, requested: number = EXAMPLE_REQUEST): Promise<RiskResult> {
  const [deposits, loanRows] = await Promise.all([getDeposits(memberId), memberRecords('loans', memberId)]);
  const savings = deposits.reduce((sum, d) => sum + d.amount, 0);
  const joined = current?.member.id === memberId ? current.member.joinedDate : TODAY;
  const [jy, jm] = joined.split('-').map(Number);
  const [ty, tm] = TODAY.split('-').map(Number);
  const monthsInGroup = Math.max(0, (ty - jy) * 12 + (tm - jm));
  const expected = Math.min(12, monthsInGroup);
  const depositMonths = new Set(deposits.map((d) => d.date.slice(0, 7)));
  let onTime = 0;
  for (let i = 1; i <= expected; i += 1) {
    const month = new Date(ty, tm - 1 - i, 1);
    if (depositMonths.has(localDate(month).slice(0, 7))) onTime += 1;
  }
  const due = loanRows.flatMap(({ data }) => (Array.isArray(data.schedule) ? data.schedule : []))
    .filter((item: Data) => String(item.dueDate) < TODAY);
  const history: MemberHistory = {
    monthsInGroup,
    expectedContributions: expected,
    onTimeContributions: onTime,
    instalmentsDue: due.length,
    instalmentsOnTime: due.filter((item: Data) => (Number(item.paid) || 0) >= (Number(item.payment) || 0)).length,
  };
  return calculateRisk(history, requested, savings);
}

// ---------- Notifications ----------
// Made from the member's records: confirmed deposits and loan decisions.
export async function getNotifications(memberId: string): Promise<AppNotification[]> {
  const [deposits, loans] = await Promise.all([getDeposits(memberId), getLoans(memberId)]);
  const items: AppNotification[] = [
    ...deposits.slice(0, 20).map((d) => ({
      id: `d-${d.id}`,
      memberId,
      kind: 'deposit' as const,
      heading: 'Deposit recorded',
      title: `${formatUGX(d.amount)} added to your savings.`,
      body: `Your ${d.channel.toLowerCase()} deposit (${d.reference}) was confirmed by your SACCO.`,
      date: d.date,
      linkLabel: 'View deposits',
      linkId: d.id,
    })),
    ...loans.filter((l) => l.decidedDate && l.status !== 'Pending').map((l) => ({
      id: `l-${l.id}`,
      memberId,
      kind: 'loan' as const,
      heading: l.status === 'Rejected' ? 'Loan not approved' : 'Loan approved',
      title: l.status === 'Rejected' ? 'Your loan request was not approved.' : 'Your next chapter starts here.',
      body: l.status === 'Rejected'
        ? `Your request for ${formatUGX(l.amountRequested)} was not approved. Contact your SACCO for details.`
        : `Your request for ${formatUGX(l.amountRequested)} has been approved.`,
      date: l.decidedDate as string,
      linkLabel: 'View loan details',
      linkId: l.id,
    })),
  ];
  return items.sort((a, b) => b.date.localeCompare(a.date));
}

// ---------- Statements ----------
export async function getStatementMonths(memberId: string): Promise<string[]> {
  const list = await getDeposits(memberId);
  const keys = new Set<string>([TODAY.slice(0, 7)]);
  list.forEach((d) => keys.add(d.date.slice(0, 7)));
  return Array.from(keys).sort().reverse();
}

export async function getStatement(memberId: string, monthKey: string = TODAY.slice(0, 7)): Promise<StatementData> {
  if (!current || current.member.id !== memberId) throw new Error('Please sign in again.');
  const member = current.member;
  const [all, memberLoans, repaymentRows] = await Promise.all([
    getDeposits(memberId),
    getLoans(memberId),
    memberRecords('repayments', memberId),
  ]);
  const start = `${monthKey}-01`;
  const [year, month] = monthKey.split('-').map(Number);
  const lastDay = new Date(year, month, 0).getDate();
  const isCurrent = monthKey === TODAY.slice(0, 7);
  const endDay = isCurrent ? Number(TODAY.slice(8, 10)) : lastDay;
  const end = `${monthKey}-${String(endDay).padStart(2, '0')}`;
  const opening = all.filter((d) => d.date < start).reduce((s, d) => s + d.amount, 0);
  const inPeriod = all.filter((d) => d.date >= start && d.date <= end).reduce((s, d) => s + d.amount, 0);
  const approved = memberLoans
    .filter((l) => l.decidedDate && l.decidedDate >= start && l.decidedDate <= end && (l.status === 'Approved' || l.status === 'Repaid'))
    .reduce((s, l) => s + l.amountRequested, 0);
  const repayments = repaymentRows
    .map(({ data }) => ({ date: toDateString(data.createdAt), amount: Number(data.amount) || 0 }))
    .filter((r) => r.date >= start && r.date <= end)
    .reduce((s, r) => s + r.amount, 0);
  return {
    member,
    monthKey,
    monthLabel: formatMonthLabel(monthKey),
    rangeLabel: `${formatDate(start).slice(0, 2)} – ${formatDate(end)}`,
    opening,
    depositsInPeriod: inPeriod,
    closing: opening + inPeriod,
    loansApproved: approved,
    repayments,
    updatedOn: TODAY,
  };
}
