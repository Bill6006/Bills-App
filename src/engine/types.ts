import type { MerchantKind } from './bank/merchant';
import type { IsoDate, MonthKey } from './dates';

/** How a bill, budget, extra income or withdrawal repeats (same rule types as v117). */
export type RuleType = 'monthly_dom' | 'weekly_dow' | 'annual_md' | 'one_time' | 'biweekly' | 'perpay';

export interface Rule {
  type: RuleType;
  /** Day of month 1–31 (monthly_dom); short months clamp to their last day. */
  dom?: number;
  /** Day of week 0–6, Sunday = 0 (weekly_dow). */
  dow?: number;
  /** YYYY-MM-DD (annual_md uses its month/day, one_time its date, biweekly steps 14 days from it). */
  anchor?: IsoDate;
}

/** Bills, spending budgets ("extras"), extra incomes and savings withdrawals all share this shape. */
export interface RecurringItem {
  id: string;
  name: string;
  amount: number;
  rule: Rule;
  /** Legacy v117 field: per-pay rules don't apply to months before this one. */
  _extraMonth?: MonthKey;
  /** Bills only: how the bill gets paid. Left out until you pick one. A label only; the plan never reads it. */
  payMethod?: PayMethod;
  /** Bills only: the id of the payment account (Prefs.payAccounts) it's paid from. Optional; a label only. */
  payAccount?: string;
  /** Bills only: 'variable' for a bill whose amount changes (electric, water). Left out means fixed. */
  amountType?: 'fixed' | 'variable';
  /**
   * Variable bills only: the amount of single due dates you updated, by date. `amount` stays the default for the
   * rest. Used by every calculation through the bill's occurrences.
   */
  overrides?: Record<IsoDate, number>;
  /** Bills only: a due-date change you confirmed, so the plan keeps the old day until the switch and the new day after. */
  dateChange?: DateChange;
  /** Bills only: whether Bill Optimization may suggest another due day, and which days the company allows. */
  dueFlex?: DueFlex;
  /** Bills only: times without payments (a paused subscription), oldest first. See pause.ts. */
  pauses?: BillPause[];
  /** Earlier amounts, when a change started on a date instead of always having been so. See amounts.ts. */
  was?: PastAmount[];
}

/** An earlier amount: used for dates (or months, for savings) before `before`. `made`: the day you changed it. */
export interface PastAmount { amount: number; before: IsoDate | MonthKey; made?: IsoDate }

/**
 * What each payday of a month moved to Bills, kept because an amount changed after the month's first payday. The change
 * is made up on the 1st of the next month, so what you really moved stays and both paydays still move the same.
 */
export interface PastMove {
  month: MonthKey;
  bills: number;
  /** Extra the month started with, when paychecks couldn't cover it (MonthPlan.extraFunding). */
  extra?: number;
  /** Paydays the month had; with another number of paydays the kept move no longer applies. */
  paydays: number;
}

/** No payments from `from` up to (not including) `until`; without `until`, until it's turned back on. */
export interface BillPause { from: IsoDate; until?: IsoDate }

/**
 * A confirmed due-date change: payments due before `from` follow `was`; the payment due on `from` is made on `to`
 * instead; from `to` on, the item's own rule applies. Nothing is paid twice and nothing is skipped.
 */
export interface DateChange { was: Rule; from: IsoDate; to: IsoDate }

/** A loan's confirmed due-date change: due dates before `from` were on `wasDay`; the one due `from` moved to `to`. */
export interface DueChange { wasDay: number; from: IsoDate; to: IsoDate }

/**
 * Bill Optimization limits for one bill or loan. `fixed`: its due date can't change. `from`–`to`: the days of the month
 * the company allows (inclusive; wraps past the month end when `from` is after `to`). Left out: any day from 1 to 28.
 */
export interface DueFlex { fixed?: boolean; from?: number; to?: number }

/** Where a bill is paid from, set up in Settings. Shown as its short form (e.g. "CC") on bills; the plan never reads it. */
export interface PayAccount { id: string; name: string; short: string }
/** Longest short form a payment account can have ("CC", "BA", "RC"). */
export const PAY_ACCOUNT_SHORT_MAX = 4;
/** The account a bill is labeled with, if it still exists. */
export const payAccountOf = (bill: RecurringItem, accounts: PayAccount[]): PayAccount | undefined =>
  bill.payAccount ? accounts.find((a) => a.id === bill.payAccount && isNamed(a)) : undefined;
/** An account with a name or a short form (one cleared while editing in Settings isn't shown anywhere). */
export const isNamed = (a: PayAccount): boolean => !!(a.name.trim() || a.short.trim());
/** What a bill shows for an account: its short form, else the name's initials. */
export const payAccountShort = (a: PayAccount): string =>
  a.short.trim() || a.name.trim().split(/\s+/).map((w) => w[0] || '').join('').slice(0, PAY_ACCOUNT_SHORT_MAX).toUpperCase();

export type PayMethod = 'autopay' | 'manual';
export const isPayMethod = (v: unknown): v is PayMethod => v === 'autopay' || v === 'manual';

export type PayFrequency = 'weekly' | 'biweekly' | 'semimonthly' | 'monthly' | 'custom';

export interface PaySchedule {
  frequency: PayFrequency;
  /** Take-home amount per payday (v117 "paycheck cap"). */
  paycheckCap: number;
  /** Any payday in the series (weekly / every-two-weeks); also the monthly fallback day. */
  anchorNextPayday: IsoDate;
  semimonthlyDom1: number;
  semimonthlyDom2: number;
  monthlyDom: number;
  customDates: IsoDate[];
  /** Paydays that came on a different day just once (paid early or late); the usual schedule stays. */
  moved?: PaydayMove[];
  /** Paychecks that came in a different amount just once, by their usual date; paycheckCap stays the usual amount. */
  amounts?: PaydayAmount[];
  /** Earlier usual paychecks, by usual payday. */
  was?: PastAmount[];
}

/** One payday moved: the usual date and the day the money actually came. */
export interface PaydayMove { from: IsoDate; to: IsoDate }

/** One paycheck that came in a different amount: its usual date (before any move) and what actually came. */
export interface PaydayAmount { date: IsoDate; amount: number }

export interface TransferSplit {
  pay2BillsPct: number;
  pay2SavingsPct: number;
  otherBillsPct: number;
  otherSavingsPct: number;
}

export interface Settings {
  /** Month whose start the Bills balance below refers to (v117 "Base month"). */
  baseMonth: MonthKey;
  baseBillsBalance: number;
  /** Savings balance at the start of trueSavingsMonth. */
  baseSavingsBalance: number;
  trueSavingsMonth: MonthKey;
  cushion: number;
  pocket: { minimumSurvival: number; thresholdMode: 'net' | 'base' };
  pay: PaySchedule;
  pay2: PaySchedule | null;
  otherIncomes: RecurringItem[];
  transferSplit: TransferSplit;
  /** was: earlier monthly amounts, by month. */
  savings: { monthlyGoal: number; timelineMonths: number; was?: PastAmount[] };
  /**
   * Smoothing reserve: extra kept in the Bills account from month `from` on. Bills due before the paycheck that
   * covers them are paid from it and it refills by month end, so the Bills move stays even. Left out: none.
   */
  reserve?: { amount: number; from: MonthKey };
  /** Months whose Bills move is kept as it was. See pastMoves.ts. */
  pastMoves?: PastMove[];
}

export interface DebtPayment {
  id: string;
  date: IsoDate;
  amount: number;
  principal: number;
  interest: number;
  balanceBefore: number;
  balanceAfter: number;
  note: string;
  createdAt: string;
  interestDays?: number | null;
  /** Applied automatically on the due date (the app assumed the scheduled payment was made). */
  auto?: boolean;
  /** A payment you logged instead of the scheduled one due on this date. */
  replacesDue?: IsoDate;
  /** Logged as an extra payment on top of the plan. */
  extra?: boolean;
}

export interface Debt {
  id: string;
  name: string;
  /** Current balance. */
  balance: number;
  /** Starting balance, for "% paid". */
  originalBalance: number;
  apr: number;
  minPayment: number;
  extraPayment: number;
  dueDay: number;
  priority: number;
  /** Non-empty switches interest to daily (APR ÷ 365 × days since the last payment). */
  interestStartDate: IsoDate | '';
  payments: DebtPayment[];
  /** Apply the scheduled payment automatically on each due date. */
  autoPay: boolean;
  /** Due dates up to and including this date have already been considered for auto-pay. */
  autoPaidThrough: IsoDate;
  /** When you last confirmed the balance yourself (e.g. typed it in from your lender). */
  balanceAsOf?: IsoDate;
  /** A due-date change you confirmed with the lender (dueDay is the new day). */
  dueChange?: DueChange;
  /** Bill Optimization limits for this loan's due date. */
  dueFlex?: DueFlex;
}

export const MISC_ID = '__misc__';
export const MISC_NAME = 'Misc';

export interface SpendEntry {
  id: string;
  /** Budget id ("extra" id), or MISC_ID for Unassigned. */
  extraId: string;
  /** Budget name when logged. */
  extraName: string;
  /** Signed: spends are positive, refunds negative. */
  amount: number;
  entryType: 'spend' | 'refund';
  date: IsoDate;
  note: string;
  createdAt: string;
  /** Store name, when known (imported from the bank or matched to an import). Used to learn budgets. */
  merchant?: string;
  /** Normalized store key used for matching, e.g. "walmart". */
  merchantKey?: string;
  /** The bank transaction this log came from. */
  bankTxnId?: string;
}

export interface SpendTransfer {
  id: string;
  fromExtraId: string;
  fromExtraName: string;
  toExtraId: string;
  toExtraName: string;
  amount: number;
  date: IsoDate;
  note: string;
  createdAt: string;
}

/** A planned savings withdrawal (v117 "Event"): grouped by event name, e.g. "Travel" › "Hotel". */
export interface SavingsEvent {
  id: string;
  event: string;
  item: string;
  amount: number;
  rule: Rule;
  /** Derived display name, kept for compatibility with v117 data. */
  name: string;
}

/** One line from a bank statement file, kept so later imports skip it and so it can be reviewed. */
export interface BankTxn {
  id: string;
  date: IsoDate;
  /** Signed like the bank's money flow: negative is money out. */
  amount: number;
  description: string;
  merchant: string;
  merchantKey: string;
  /** Gas station, restaurant, ATM, transfer, … when known. */
  kind?: MerchantKind;
  bankCategory?: string;
  account?: string;
  status: 'logged' | 'review' | 'skipped';
  /** Why: auto, you, rule, matched (already logged), transfer, paycheck, bill, card payment, money in. */
  how: string;
  entryIds: string[];
  importedAt: string;
  /** Best guesses when it needs a look: budget ids with likelihoods. */
  suggest?: Array<{ extraId: string; p: number }>;
  /** A log you entered yourself that might be this same purchase. */
  maybeSameAs?: string;
  /** The bill this was (when skipped as a bill). */
  billId?: string;
  /** One of your bills this looks like, though the amount is far from the plan's. */
  billGuess?: { id: string; name: string; amount: number };
  /** It really is that bill: you said so, or it paid one of the bill's due dates when it was imported. */
  billOk?: boolean;
}

/** Bank text you said is one of your bills ("streambox"), so the next charge is recognized. */
export interface BillLink { billId: string; text: string; amount: number }

/** Your own rule for a store: always file it in a budget, always ask, or always skip it. */
export interface MerchantRule { key: string; name: string; action: 'budget' | 'ask' | 'skip'; extraId?: string }

/** Kinds of store an amount rule can cover: every gas station, restaurant, grocery store or ATM. */
export type AmountRuleKind = 'gas' | 'restaurant' | 'grocery' | 'atm';

/**
 * Files imported purchases by amount, for one store (`key`) or every store of a kind: under `threshold` into
 * `under`, that much or more into `over`. A side left out is decided the usual way. Only new imports use it.
 */
export interface AmountRule { id: string; key?: string; kind?: AmountRuleKind; name: string; threshold: number; under?: string; over?: string }

/** How to read one bank's CSV layout, remembered after you confirm it once. */
export interface CsvProfile {
  signature: string;
  date: number;
  description: number;
  memo: number | null;
  amount: number | null;
  debit: number | null;
  credit: number | null;
  category: number | null;
  status: number | null;
  /** A column saying "Debit"/"Credit" when amounts are all positive. */
  indicator: number | null;
  /** True when money out is shown as a negative number. */
  outNegative: boolean;
  dateOrder: 'mdy' | 'dmy' | 'ymd';
}

export interface BankData {
  txns: BankTxn[];
  rules: MerchantRule[];
  profiles: CsvProfile[];
  billLinks?: BillLink[];
  /** Your amount rules (Plan › Bank import). */
  amountRules?: AmountRule[];
  lastImportAt?: string;
  /** Latest transaction date seen in an import. */
  lastTxnDate?: IsoDate;
  /** Bills charged more than planned where you kept your amount: the charge you saw, by bill id. */
  priceOk?: Record<string, number>;
}

export type ThemePref = 'system' | 'dark' | 'light';
export type BillsSort = 'custom' | 'alpha' | 'date' | 'amountAsc' | 'amountDesc';
export type DebtStrategy = 'avalanche' | 'snowball' | 'custom';

export interface Prefs {
  theme: ThemePref;
  /** "America/New_York" (v117 behaviour) or "device". */
  timeZone: string;
  billsSort: BillsSort;
  debtStrategy: DebtStrategy;
  timelineGroup: 'period' | 'month';
  timelineDensity: 'activity' | 'all';
  spendingScope: 'period' | 'month';
  graphRange: 'month' | 'last7' | 'custom';
  graphCustomSource: 'month' | 'last7';
  graphHiddenIds: string[];
  /** Payday checklist ticks keyed by payday date. */
  paydayChecks: Record<IsoDate, { bills?: boolean; savings?: boolean }>;
  lastSpendCategory: string;
  /** Payment accounts a bill can be labeled with (Settings › Payment accounts). */
  payAccounts: PayAccount[];
  /** Bill Optimization: how many months to simulate. */
  billOptMonths?: 12 | 24;
}

export interface AppData {
  version: 1;
  settings: Settings;
  bills: RecurringItem[];
  /** Spending budgets (v117 "Extra costs (pocket only)"). */
  extras: RecurringItem[];
  debts: Debt[];
  spendEntries: SpendEntry[];
  spendTransfers: SpendTransfer[];
  events: SavingsEvent[];
  /** Bank statement imports and what the app learned from them. */
  bank: BankData;
  order: { bills: string[]; extras: string[] };
  prefs: Prefs;
  meta: {
    createdAt: string;
    updatedAt: string;
    importedFrom?: { app: 'v117'; at: string; fileName?: string };
    lastBackupAt?: string;
    /** Loaded from the built-in sample, not the user's own data. */
    sample?: boolean;
  };
}

/** Deliberate fixes to v117 behaviour. All false reproduces v117 exactly (used by parity tests). */
export interface Fixes {
  /** Stop scheduling a loan's payment after its payoff month and cap the last payment. */
  loanPayoffStop: boolean;
  /** Give the last payday the leftover cent so each month's savings equals the goal. */
  savingsCents: boolean;
  /** Count recurring withdrawals the same way in savings projections as in the ledger. */
  consistentEvents: boolean;
}

export const ALL_FIXES: Fixes = { loanPayoffStop: true, savingsCents: true, consistentEvents: true };
export const NO_FIXES: Fixes = { loanPayoffStop: false, savingsCents: false, consistentEvents: false };

export interface EngineOptions {
  today: IsoDate;
  fixes: Fixes;
}
