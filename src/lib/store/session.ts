// What a family has typed so far, kept in this browser tab only (sessionStorage).
// Never put an email address or the photo of a hospital list in here.
import type { PlanAnswers } from '../plan/types';

type Rating = 1 | 2 | 3 | 4 | 5 | null; // null: don't know

export interface ShareDraft {
  facility: { slug: string; name: string; city: string; kind: 'snf' | 'rcfe'; capacity: number | null };
  relationship: 'resident' | 'family' | 'former_staff' | 'other';
  /** Works for the place or owns part of it, so the review can't be published. */
  insider: boolean;
  from_year: number;
  to_year: number | 'now';
  ratings: Partial<Record<'care' | 'staff' | 'communication' | 'cleanliness' | 'food' | 'safety', Rating>>;
  choose_again: 'yes' | 'not_sure' | 'no';
  /** null: skipped. Amounts are in dollars. */
  price: {
    /** The last two are for assisted living (kind 'rcfe') only. */
    stay?: 'long_term' | 'rehab' | 'assisted_living' | 'memory_care';
    rate?: { amount: number; per: 'day' | 'month' };
    extra_charges?: number;
    who_paid?: 'own_money' | 'medi_cal' | 'medicare' | 'insurance' | 'mix';
    last_increase?: { amount: number; unit: 'percent' | 'dollars' };
    /** YYYY-MM */
    bill_month?: string;
    bill_upload_id?: string;
  } | null;
  review_text: string;
  tip: string;
  show_as: 'anonymous' | 'named';
  /** Only with show_as 'named', as in "Maria, daughter". */
  first_name: string;
  relation: string;
  publish: 'when_checked' | 'after_move_out';
}

/** The photo of a bill, until the review is sent. Kept in the tab like the draft, so closing the tab deletes it. */
export interface BillPhoto {
  /** A JPEG data URL. The CSP blocks fetch() on it, so use atob to make a Blob. */
  jpeg: string;
  /** Price fields filled in from the photo. */
  read: ('rate' | 'bill_month')[];
}

export interface DischargeName {
  /** As read from the photo, or typed. */
  raw_name: string;
  address?: string;
  phone?: string;
  city?: string;
  /** The place the family confirmed. null until they do. */
  slug: string | null;
}

export interface DischargeList {
  names: DischargeName[];
  stay: 'rehab' | 'long_term';
}

function slot<T extends object>(name: string) {
  const key = `fcc:v1:${name}`;
  const get = (): Partial<T> => {
    try {
      return JSON.parse(sessionStorage.getItem(key) ?? '{}') as Partial<T>;
    } catch {
      return {};
    }
  };
  return {
    /** {} when nothing is saved. */
    get,
    /** Replaces the top-level fields given. false: the browser didn't save it, so tell the user. */
    update(fields: Partial<T>): boolean {
      try {
        sessionStorage.setItem(key, JSON.stringify({ ...get(), ...fields }));
        return true;
      } catch {
        return false;
      }
    },
    clear(): void {
      try {
        sessionStorage.removeItem(key);
      } catch {
        // Storage is blocked, so nothing was saved.
      }
    },
  };
}

export const plan = slot<PlanAnswers>('plan');
export const share = slot<ShareDraft>('share');
export const bill = slot<BillPhoto>('share-bill');
export const discharge = slot<DischargeList>('discharge');

/** Sends the share draft, then clears it and the bill photo. `send` must throw unless the server accepted it: a failed submit keeps the draft. */
export async function submitShare<R>(send: (draft: Partial<ShareDraft>) => Promise<R>): Promise<R> {
  const result = await send(share.get());
  share.clear();
  bill.clear();
  return result;
}
