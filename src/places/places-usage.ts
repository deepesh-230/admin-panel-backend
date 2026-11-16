/** In-process daily Google Places usage counters (per Node instance). */

export type PlacesSku = 'autocomplete' | 'details' | 'geocode';

type DayBucket = {
  date: string;
  bySku: Record<PlacesSku, number>;
  byAction: Record<string, number>;
  cacheHits: number;
  googleCalls: number;
};

function todayKey() {
  return new Date().toISOString().slice(0, 10);
}

function emptyDay(date: string): DayBucket {
  return {
    date,
    bySku: { autocomplete: 0, details: 0, geocode: 0 },
    byAction: {},
    cacheHits: 0,
    googleCalls: 0,
  };
}

const days = new Map<string, DayBucket>();

function bucket(date = todayKey()) {
  let day = days.get(date);
  if (!day) {
    day = emptyDay(date);
    days.set(date, day);
    // Keep ~14 days in memory
    if (days.size > 14) {
      const oldest = [...days.keys()].sort()[0];
      if (oldest) days.delete(oldest);
    }
  }
  return day;
}

export function recordPlacesUsage(input: {
  sku: PlacesSku;
  action?: string;
  cacheHit: boolean;
}) {
  const day = bucket();
  if (input.cacheHit) {
    day.cacheHits += 1;
    return;
  }
  day.googleCalls += 1;
  day.bySku[input.sku] += 1;
  const action = (input.action || 'unknown').slice(0, 64);
  day.byAction[action] = (day.byAction[action] || 0) + 1;
}

export function getPlacesUsageSummary(daysBack = 7) {
  const keys: string[] = [];
  const now = new Date();
  for (let i = 0; i < daysBack; i += 1) {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - i);
    keys.push(d.toISOString().slice(0, 10));
  }

  const daily = keys.map((date) => {
    const day = days.get(date) || emptyDay(date);
    return {
      date: day.date,
      googleCalls: day.googleCalls,
      cacheHits: day.cacheHits,
      bySku: { ...day.bySku },
      byAction: { ...day.byAction },
    };
  });

  const totals = daily.reduce(
    (acc, day) => {
      acc.googleCalls += day.googleCalls;
      acc.cacheHits += day.cacheHits;
      acc.bySku.autocomplete += day.bySku.autocomplete;
      acc.bySku.details += day.bySku.details;
      acc.bySku.geocode += day.bySku.geocode;
      for (const [action, count] of Object.entries(day.byAction)) {
        acc.byAction[action] = (acc.byAction[action] || 0) + count;
      }
      return acc;
    },
    {
      googleCalls: 0,
      cacheHits: 0,
      bySku: { autocomplete: 0, details: 0, geocode: 0 } as Record<
        PlacesSku,
        number
      >,
      byAction: {} as Record<string, number>,
    },
  );

  return {
    today: daily[0],
    days: daily,
    totals,
    note: 'Counts are per API server instance since last restart; use Google Cloud Console for billable totals.',
  };
}
