/**
 * MotoGP live data sync — client side.
 *
 * The results worker (Cloudflare) cannot reach the Pulselive API — it blocks
 * datacenter IPs with 403 — so MotoGP calendar + results ingestion happens
 * from the app itself, mirroring how F1DataProvider pulls live jolpica data
 * and writes it back to Supabase. Everything lands in the same `races` /
 * `race_results` tables, so server-side scoring fires the same way.
 *
 * Design mirrors results-worker/index.ts so both paths agree:
 *  - calendar: current + next season, `m01`-style legacy ids for the season
 *    that predates year-scoped ids, `motogp-<year>-rNN` afterwards;
 *  - results: classification/sprint per event, rider names mapped to the
 *    bundled rider ids (expo/constants/motogp-data.ts).
 */

import { supabase, isSupabaseConfigured } from './supabase';

const PULSE_BASE = 'https://api.motogp.pulselive.com/motogp/v1';

// Map real rider names to the app's rider ids (same table as the worker).
const MOTOGP_NAME_TO_ID: Record<string, string> = {
  'francesco bagnaia': 'MAR',
  'marc marquez': 'MMa',
  'alex marquez': 'MMa2',
  'jorge martin': 'MAR49',
  'marco bezzecchi': 'BAG',
  'pedro acosta': 'ACO',
  'brad binder': 'BAG2',
  'maverick vinales': 'ESP',
  'fabio quartararo': 'OLI',
  'alex rins': 'RIN',
  'joan mir': 'MIR',
  'luca marini': 'ZAR',
  'takaaki nakagami': 'NAK',
  'fabio di giannantonio': 'SAV',
  'fermin aldeguer': 'FER',
  'somkiat chantra': 'MOR',
  'miguel oliveira': 'ROO',
  'raul fernandez': 'AUG',
  'enea bastianini': 'GAR',
  'jack miller': 'NEU',
};

const ISO_COUNTRY: Record<string, string> = {
  th: 'Thailand', br: 'Brazil', us: 'USA', es: 'Spain', fr: 'France', hu: 'Hungary',
  it: 'Italy', cz: 'Czechia', nl: 'Netherlands', de: 'Germany', gb: 'United Kingdom',
  ar: 'Argentina', jp: 'Japan', id: 'Indonesia', au: 'Australia', my: 'Malaysia',
  qa: 'Qatar', pt: 'Portugal', mx: 'Mexico', in: 'India', at: 'Austria',
  sa: 'Saudi Arabia', ae: 'UAE', za: 'South Africa', kr: 'South Korea', nz: 'New Zealand',
};

function isoToFlag(iso: string): string {
  const code = iso.toUpperCase();
  if (!/^[A-Z]{2}$/.test(code)) return '🏁';
  return String.fromCodePoint(...[...code].map((c) => 0x1f1e6 + c.charCodeAt(0) - 65));
}

function normalizeName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .trim();
}

function seasonScopedId(season: number, round: number): string {
  return `motogp-${season}-r${String(round).padStart(2, '0')}`;
}

async function pulse(path: string): Promise<any | null> {
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 10000);
    const res = await fetch(`${PULSE_BASE}${path}`, {
      headers: { Accept: 'application/json' },
      signal: controller.signal,
    });
    clearTimeout(timeoutId);
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

interface CalendarRace {
  id: string;
  round: number;
  name: string;
  location: string;
  country: string;
  country_flag: string;
  race_date: string;
  race_time: string | null;
  has_sprint: boolean;
}

/**
 * Pull the season calendar (current + next season) from Pulselive and insert
 * any race rows Supabase doesn't have yet. Returns the number of rows added.
 */
export async function syncMotoGPCalendarFromLive(): Promise<number> {
  if (!isSupabaseConfigured) return 0;

  const now = new Date();
  const seasons = [now.getFullYear(), now.getFullYear() + 1];
  let added = 0;

  try {
    const existingRes = await supabase
      .from('races')
      .select('id, round, race_date')
      .eq('series_id', 'motogp');
    const existing = (existingRes.data ?? []) as any[];
    const byId = new Map<string, any[]>(existing.map((r) => [r.id, [r]]));
    const roundsBySeason = new Map<number, Set<number>>();
    for (const r of existing) {
      const season = Number((r.race_date ?? '').slice(0, 4));
      if (!roundsBySeason.has(season)) roundsBySeason.set(season, new Set());
      roundsBySeason.get(season)!.add(r.round);
    }

    for (const season of seasons) {
      const events = await pulse(`/events?seasonYear=${season}&test=false`);
      if (!Array.isArray(events)) continue;

      const gps = events
        .filter((e: any) => String(e.kind ?? '').toUpperCase() === 'GP')
        .sort((a: any, b: any) =>
          String(a.date_start ?? '').localeCompare(String(b.date_start ?? '')),
        );

      for (const [idx, e] of gps.entries()) {
        const round = idx + 1;
        const raceDate = String(e.date_end ?? '').slice(0, 10);
        if (!/^\d{4}-\d{2}-\d{2}$/.test(raceDate)) continue;

        const schedule = e.schedule as any;
        const options = (schedule?.options as any[] | undefined) ?? [];
        const lastDay = options.length > 0 ? options[options.length - 1] : null;
        const startTime = String(lastDay?.dateStart ?? '');
        let raceTime: string | null = null;
        if (startTime) {
          const d = new Date(startTime);
          if (!Number.isNaN(d.getTime())) raceTime = d.toISOString().slice(11, 16);
        }

        const iso = String(e.country ?? '').toUpperCase();
        const row: CalendarRace = {
          id: '',
          round,
          name: String(e.name ?? `Grand Prix ${round}`).trim(),
          location: String((e.circuit as any)?.name ?? e.place ?? ''),
          country: ISO_COUNTRY[iso] ?? iso,
          country_flag: isoToFlag(iso),
          race_date: raceDate,
          race_time: raceTime,
          has_sprint: true,
        };

        // Legacy id first (aligned with the bundled calendar ids), then a
        // year-scoped id for later seasons.
        const legacyId = `m${String(round).padStart(2, '0')}`;
        const legacyRows = byId.get(legacyId);
        if (legacyRows && legacyRows.length > 0) {
          // Taken: reusable only if it belongs to this season.
          if ((legacyRows[0].race_date ?? '').startsWith(String(season))) continue;
          row.id = seasonScopedId(season, round);
        } else if (roundsBySeason.get(season)?.has(round)) {
          continue; // round already covered this season (by any id)
        } else {
          row.id = legacyId;
        }

        if (!row.id) continue;

        const { error } = await supabase.from('races').upsert(
          { ...row, status: 'upcoming', winner: null, series_id: 'motogp' },
          { onConflict: 'id' },
        );
        if (!error) {
          added++;
          if (!byId.has(row.id)) byId.set(row.id, [row as any]);
          if (!roundsBySeason.has(season)) roundsBySeason.set(season, new Set());
          roundsBySeason.get(season)!.add(round);
        } else {
          console.log('[MotoGP sync] calendar upsert failed for', row.id, ':', error.message);
        }
      }
    }
  } catch (e) {
    console.log('[MotoGP sync] calendar sync error:', e);
  }

  if (added > 0) console.log('[MotoGP sync] calendar: added', added, 'race(s)');
  return added;
}

/**
 * Fetch race + sprint classifications for the given events from Pulselive
 * and write them into `race_results` (which triggers server-side scoring).
 * Tolerant of failures: an event with nothing published yet is skipped.
 */
export async function syncMotoGPResultsFromLive(
  racesNeedingResults: { id: string; round: number; raceDate: string; name: string }[],
): Promise<number> {
  if (!isSupabaseConfigured || racesNeedingResults.length === 0) return 0;

  let synced = 0;

  for (const race of racesNeedingResults) {
    const season = Number(race.raceDate.slice(0, 4));
    if (!season) continue;

    try {
      const events = await pulse(`/events?seasonYear=${season}&test=false`);
      if (!Array.isArray(events)) continue;

      // Match by race day first, then by location in the event name.
      const event =
        events.find((e: any) => String(e.date_end ?? '').slice(0, 10) === race.raceDate) ??
        events.find(
          (e: any) =>
            String(e.kind ?? '').toUpperCase() === 'GP' &&
            normalizeName(`${e.name ?? ''} ${e.additional_name ?? ''}`).includes(
              normalizeName(race.name),
            ),
        );
      if (!event) continue;

      const cats = await pulse(`/results/categories?eventUuid=${event.id}`);
      if (!Array.isArray(cats) || cats.length === 0) continue;

      const sessions = await pulse(
        `/results/sessions?eventUuid=${event.id}&categoryUuid=${cats[0].id}`,
      );
      if (!Array.isArray(sessions)) continue;
      const raceSession = sessions.find((s: any) => s.type === 'RAC');
      const sprintSession = sessions.find((s: any) => s.type === 'SPR');
      if (!raceSession) continue;

      const fetchClass = async (sessionId: string) => {
        const data = await pulse(`/results/session/${sessionId}/classification?test=false`);
        return (data?.classification as any[] | undefined) ?? null;
      };

      const toEntry = (x: any, idx: number) => {
        const name = String(x?.rider?.full_name ?? '');
        return {
          position: Number(x?.position) || idx + 1,
          driverId: MOTOGP_NAME_TO_ID[normalizeName(name)] ?? name,
          status: x?.status === 'FINISHED' || !x?.status ? 'finished' : String(x.status).toLowerCase(),
          time: String(x?.gap?.first ?? ''),
          gap: String(x?.gap?.first ?? ''),
          points: Number(x?.points) || 0,
        };
      };

      const cls = await fetchClass(raceSession.id);
      if (!cls || cls.length === 0) continue;
      const classification = cls.map(toEntry);
      const dnf = classification.filter((e) => e.status !== 'finished').map((e) => e.driverId);

      let sprintClassification: any[] | undefined;
      if (sprintSession) {
        const scls = await fetchClass(sprintSession.id);
        if (scls && scls.length > 0) sprintClassification = scls.map(toEntry);
      }

      const { error } = await supabase.from('race_results').upsert(
        {
          race_id: race.id,
          classification,
          sprint_classification: sprintClassification ?? null,
          fastest_lap_driver_id: null,
          dnf_driver_ids: dnf,
          dns_driver_ids: null,
        },
        { onConflict: 'race_id' },
      );

      if (!error) {
        synced++;
        await supabase
          .from('races')
          .update({
            status: 'completed',
            winner: classification.find((e) => e.position === 1)?.driverId ?? null,
          })
          .eq('id', race.id);
      } else {
        console.log('[MotoGP sync] results upsert failed for', race.id, ':', error.message);
      }
    } catch (e) {
      console.log('[MotoGP sync] results sync error for', race.id, ':', e);
    }
  }

  if (synced > 0) console.log('[MotoGP sync] results: synced', synced, 'race(s)');
  return synced;
}
