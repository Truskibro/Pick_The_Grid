import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useQuery } from '@tanstack/react-query';
import createContextHook from '@nkzw/create-context-hook';
import { Team, Driver, Race, RaceResult } from '@/types';
import {
  MOTOGP_TEAMS,
  MOTOGP_RIDERS,
  MOTOGP_RACES,
  MOTOGP_RACE_RESULTS,
} from '@/constants/motogp-data';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import {
  syncMotoGPCalendarFromLive,
  syncMotoGPResultsFromLive,
} from '@/lib/motogp-api';
import {
  registerForPushNotifications,
  scheduleRaceReminders,
  maybeNotifyResultsPosted,
  DEFAULT_NOTIFICATION_SETTINGS,
} from '@/lib/notifications';
import { useUser } from '@/providers/UserProvider';

/**
 * Compute the live status of a MotoGP race based on its date.
 * Same logic as F1DataProvider.computeRaceStatus.
 */
function computeRaceStatus(race: Race): Race['status'] {
  if (race.status === 'cancelled') return 'cancelled';

  const now = new Date();
  const raceStart = new Date(`${race.raceDate}T${race.raceTime}:00Z`);
  const raceEnd = new Date(raceStart.getTime() + 2 * 60 * 60 * 1000);

  if (race.status === 'completed') return 'completed';
  if (now >= raceStart && now <= raceEnd) return 'live';
  if (now > raceEnd) return 'completed';
  return 'upcoming';
}

function updateRaceStatuses(races: Race[]): Race[] {
  return races.map(race => ({
    ...race,
    seriesId: 'motogp',
    status: computeRaceStatus(race),
  }));
}

const FALLBACK_UPDATED_RACES = updateRaceStatuses(MOTOGP_RACES);

/**
 * Races: Supabase is the primary source (the results worker ingests each
 * season's calendar automatically, so future seasons appear on their own);
 * the bundled calendar fills in anything Supabase doesn't cover yet. A
 * bundled race whose race date is already covered by a Supabase row is
 * dropped so the calendar never shows the same event twice.
 */
async function fetchMotoGPRaces(): Promise<Race[]> {
  if (!isSupabaseConfigured) return FALLBACK_UPDATED_RACES;
  try {
    const { data, error } = await supabase
      .from('races')
      .select('*')
      .eq('series_id', 'motogp')
      .order('race_date');

    if (error || !data || data.length === 0) {
      console.log('MotoGP races: using bundled calendar', error?.message);
      return FALLBACK_UPDATED_RACES;
    }

    const dbRaces: Race[] = (data as any[]).map((r) => {
      const fallback = MOTOGP_RACES.find((fr) => fr.raceDate === r.race_date);
      return {
        id: r.id,
        round: r.round || 0,
        name: r.name,
        location: r.location || '',
        country: r.country || '',
        countryFlag: r.country_flag || '🏁',
        raceDate: r.race_date,
        raceTime: r.race_time || '14:00',
        status: r.status || 'upcoming',
        hasSprint: r.has_sprint || false,
        // Prefer DB-stored sprint schedule; fall back to the bundled calendar.
        sprintDate: r.sprint_date || fallback?.sprintDate,
        sprintTime: r.sprint_time || fallback?.sprintTime,
        winner: r.winner || undefined,
        currentLap: r.current_lap || undefined,
        totalLaps: r.total_laps || undefined,
        seriesId: 'motogp',
      };
    });

    const dbDates = new Set(dbRaces.map((r) => r.raceDate));
    const bundledExtras = MOTOGP_RACES.filter((br) => !dbDates.has(br.raceDate));
    const merged = [...dbRaces, ...bundledExtras].sort((a, b) =>
      a.raceDate.localeCompare(b.raceDate),
    );

    console.log('MotoGP races: loaded', dbRaces.length, 'from Supabase +', bundledExtras.length, 'bundled');
    return updateRaceStatuses(merged);
  } catch (e) {
    console.log('MotoGP races fetch error, using bundled calendar:', e);
    return FALLBACK_UPDATED_RACES;
  }
}

/**
 * Results: Supabase first (written by the results worker, which triggers
 * server-side scoring), bundled results only for races Supabase doesn't
 * cover.
 */
async function fetchMotoGPRaceResults(): Promise<RaceResult[]> {
  const dbRaceIds = new Set<string>();
  if (isSupabaseConfigured) {
    try {
      const racesRes = await supabase
        .from('races')
        .select('id')
        .eq('series_id', 'motogp');
      for (const r of racesRes.data ?? []) {
        dbRaceIds.add((r as any).id);
      }
    } catch {
      // Fall through with an empty id set.
    }
  }

  const results: RaceResult[] = [];
  const covered = new Set<string>();

  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase.from('race_results').select('*');
      if (!error && data && data.length > 0) {
        for (const r of data as any[]) {
          if (!dbRaceIds.has(r.race_id)) continue; // another series' race
          results.push({
            raceId: r.race_id,
            classification: r.classification || [],
            fastestLapDriverId: r.fastest_lap_driver_id || null,
            dnfDriverIds: r.dnf_driver_ids || [],
            dnsDriverIds: r.dns_driver_ids || [],
            sprintClassification: r.sprint_classification || undefined,
          });
          covered.add(r.race_id);
        }
        console.log('MotoGP results: loaded', results.length, 'from Supabase');
      }
    } catch (e) {
      console.log('MotoGP results: Supabase fetch error:', e);
    }
  }

  // Bundled fallback for races Supabase doesn't cover (e.g. the 2026 races
  // before the worker first syncs them).
  for (const r of MOTOGP_RACE_RESULTS) {
    if (!covered.has(r.raceId)) {
      results.push(r);
      covered.add(r.raceId);
    }
  }

  return results;
}

/**
 * MotoGPDataProvider provides MotoGP-specific data (manufacturers, riders,
 * races, results). Races and results come from Supabase — kept current by
 * the results worker — with the bundled calendar/results as fallback.
 *
 * The interface mirrors F1DataProvider so screens can use either through
 * the unified `useSeriesData` hook.
 */
export const [MotoGPDataProvider, useMotoGPData] = createContextHook(() => {
  const { notifications } = useUser();

  const teams = useMemo<Team[]>(() => MOTOGP_TEAMS, []);
  const drivers = useMemo<Driver[]>(() => MOTOGP_RIDERS, []);

  const racesQuery = useQuery({
    queryKey: ['motogp-races'],
    queryFn: fetchMotoGPRaces,
    staleTime: 60_000,
    retry: 1,
  });

  const resultsQuery = useQuery({
    queryKey: ['motogp-results'],
    queryFn: fetchMotoGPRaceResults,
    staleTime: 60_000,
    retry: 1,
  });

  const races = useMemo<Race[]>(() => racesQuery.data ?? FALLBACK_UPDATED_RACES, [racesQuery.data]);
  const raceResults = useMemo<RaceResult[]>(() => resultsQuery.data ?? MOTOGP_RACE_RESULTS, [resultsQuery.data]);

  // Live ingestion — client side, because the Pulselive API blocks Cloudflare
  // Workers (403 on datacenter IPs), so the results worker can only cover F1.
  // Mirrors the F1 provider's live-results fallback: pull the season calendar
  // once per session, then fill in results for completed races that have none
  // in Supabase. Throttled so backgrounding/foregrounding doesn't hammer it.
  const liveSyncRef = useRef({ calendar: 0, results: 0, running: false });
  useEffect(() => {
    if (!isSupabaseConfigured || liveSyncRef.current.running) return;
    if (racesQuery.isLoading || resultsQuery.isLoading) return;

    const now = Date.now();
    const CALENDAR_THROTTLE_MS = 60 * 60 * 1000; // calendar changes rarely
    const RESULTS_THROTTLE_MS = 10 * 60 * 1000;

    // Completed races (past their 2h window) without a result yet.
    const coveredResults = new Set(raceResults.map((r) => r.raceId));
    const racesNeedingResults = races
      .filter((r) => {
        if (coveredResults.has(r.id)) return false;
        const raceEnd = new Date(`${r.raceDate}T${r.raceTime || '14:00'}:00Z`).getTime() + 2 * 60 * 60 * 1000;
        return now > raceEnd;
      })
      .map((r) => ({ id: r.id, round: r.round, raceDate: r.raceDate, name: r.name }));

    const wantCalendar = now - liveSyncRef.current.calendar > CALENDAR_THROTTLE_MS;
    const wantResults = racesNeedingResults.length > 0 && now - liveSyncRef.current.results > RESULTS_THROTTLE_MS;
    if (!wantCalendar && !wantResults) return;

    liveSyncRef.current.running = true;
    if (wantCalendar) liveSyncRef.current.calendar = now;
    if (wantResults) liveSyncRef.current.results = now;

    (async () => {
      try {
        const added = await syncMotoGPCalendarFromLive();
        if (added > 0) void racesQuery.refetch();
        if (racesNeedingResults.length > 0) {
          const synced = await syncMotoGPResultsFromLive(racesNeedingResults);
          if (synced > 0) void resultsQuery.refetch();
        }
      } finally {
        liveSyncRef.current.running = false;
      }
    })();
  }, [races, raceResults, racesQuery, resultsQuery]);

  // MotoGP race & sprint reminder notifications — scoped to 'motogp' so
  // they never touch F1's scheduled notifications (both data providers
  // are mounted at the same time and each manages its own series).
  useEffect(() => {
    if (races.length === 0) return;
    const settings = notifications ?? DEFAULT_NOTIFICATION_SETTINGS;
    void scheduleRaceReminders(races, settings, 'motogp');
  }, [races, notifications]);

  // "Results Posted" local notification for fresh MotoGP results.
  useEffect(() => {
    if (raceResults.length === 0) return;
    const settings = notifications ?? DEFAULT_NOTIFICATION_SETTINGS;
    void maybeNotifyResultsPosted(raceResults, races, settings, 'motogp');
  }, [raceResults, races, notifications]);

  const nextRace = useMemo(() => {
    const live = races.filter(r => r.status === 'live');
    if (live.length > 0) return live[0];
    const upcoming = races.filter(r => r.status === 'upcoming');
    if (upcoming.length > 0) return upcoming[0];
    return undefined;
  }, [races]);

  const getTeamById = useCallback((id: string): Team | undefined => {
    return teams.find(t => t.id === id);
  }, [teams]);

  const getDriverById = useCallback((id: string): Driver | undefined => {
    return drivers.find(d => d.id === id);
  }, [drivers]);

  const getRaceById = useCallback((id: string): Race | undefined => {
    return races.find(r => r.id === id);
  }, [races]);

  const getRaceResult = useCallback((raceId: string): RaceResult | undefined => {
    return raceResults.find(r => r.raceId === raceId);
  }, [raceResults]);

  const refreshAll = useCallback(() => {
    void racesQuery.refetch();
    void resultsQuery.refetch();
  }, [racesQuery, resultsQuery]);

  return useMemo(() => ({
    teams,
    drivers,
    races,
    raceResults,
    nextRace,
    isLoading: racesQuery.isLoading,
    isRefreshing: racesQuery.isFetching || resultsQuery.isFetching,
    isRaceDay: false,
    lastUpdated: new Date().toISOString(),
    getTeamById,
    getDriverById,
    getRaceById,
    getRaceResult,
    refreshAll,
  }), [teams, drivers, races, raceResults, nextRace, getTeamById, getDriverById, getRaceById, getRaceResult, refreshAll]);
});
