import { useEffect, useCallback, useMemo, useState, useRef } from 'react';
import { AppState, AppStateStatus } from 'react-native';
import createContextHook from '@nkzw/create-context-hook';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { supabase, isSupabaseConfigured } from '@/lib/supabase';
import { Team, Driver, Race, RaceResult } from '@/types';
import {
  TEAMS as FALLBACK_TEAMS,
  DRIVERS as FALLBACK_DRIVERS,
  RACES as FALLBACK_RACES,
  MOCK_RACE_RESULTS as FALLBACK_RESULTS,
} from '@/constants/f1-data';
import { fetchLiveDriverStandings, fetchLiveRaceResults } from '@/lib/f1-api';
import {
  registerForPushNotifications,
  scheduleRaceReminders,
  maybeNotifyResultsPosted,
  DEFAULT_NOTIFICATION_SETTINGS,
} from '@/lib/notifications';
import { useUser } from '@/providers/UserProvider';

const POLL_INTERVAL = 60_000;
/** How often the background live-standings refresh may run (keeps championship points fresh without blocking startup). */
const LIVE_STANDINGS_REFRESH_MS = 30 * 60_000;

/** No cancelled races in the 2026 season. */
const CANCELLED_RACE_IDS = new Set<string>([]);

function computeRaceStatus(race: Race): Race['status'] {
  // Cancelled races stay cancelled — never override with date-based logic.
  if (race.status === 'cancelled' || CANCELLED_RACE_IDS.has(race.id)) return 'cancelled';

  const now = new Date();
  const raceStart = new Date(`${race.raceDate}T${race.raceTime}:00Z`);
  const raceEnd = new Date(raceStart.getTime() + 3 * 60 * 60 * 1000);

  if (race.status === 'completed') return 'completed';
  if (now >= raceStart && now <= raceEnd) return 'live';
  if (now > raceEnd) return 'completed';
  return 'upcoming';
}

function updateRaceStatuses(races: Race[]): Race[] {
  return races.map(race => ({
    ...race,
    status: computeRaceStatus(race),
  }));
}

async function fetchTeams(): Promise<Team[]> {
  if (!isSupabaseConfigured) {
    console.log('Teams: Supabase not configured, using fallback data');
    return FALLBACK_TEAMS;
  }
  try {
    const { data, error } = await supabase
      .from('teams')
      .select('*')
      .order('name');

    if (error || !data || data.length === 0) {
      console.log('Teams: using fallback data', error?.message);
      return FALLBACK_TEAMS;
    }

    console.log('Teams: loaded', data.length, 'from Supabase');
    return data.map((t: any) => ({
      id: t.id,
      name: t.name,
      color: t.color || '#666',
      shortName: t.short_name || t.name.substring(0, 3).toUpperCase(),
    }));
  } catch (e) {
    console.log('Teams fetch error, using fallback:', e);
    return FALLBACK_TEAMS;
  }
}

// Drivers load from Supabase first (fast, curated). The live standings API
// is slow and rate-limited, so it is never allowed to block startup: it is
// used only as a fallback when Supabase has no drivers, and as a throttled
// background refresh (see the effect in the provider below).
async function fetchDrivers(): Promise<Driver[]> {
  if (!isSupabaseConfigured) {
    console.log('Drivers: Supabase not configured, using fallback data');
    return FALLBACK_DRIVERS;
  }

  try {
    const { data, error } = await supabase
      .from('drivers')
      .select('*')
      .order('championship_points', { ascending: false });

    if (error || !data || data.length === 0) {
      console.log('Drivers: Supabase empty/error', error?.message, '— trying live standings API');
      return fetchDriversFromLiveApi();
    }

    console.log('Drivers: loaded', data.length, 'from Supabase');
    return data.map((d: any) => ({
      id: d.id,
      name: d.name,
      shortName: d.short_name || d.id,
      number: d.number || 0,
      teamId: d.team_id,
      championshipPoints: d.championship_points || 0,
    }));
  } catch (e) {
    console.log('Drivers fetch error, trying live standings API:', e);
    return fetchDriversFromLiveApi();
  }
}

/**
 * Fallback only: when Supabase has no drivers at all, try the live
 * standings API (jolpica, then f1api.dev). This can take up to ~16s if the
 * APIs are slow, which is why it runs only when there is nothing to show.
 */
async function fetchDriversFromLiveApi(): Promise<Driver[]> {
  try {
    const liveStandings = await fetchLiveDriverStandings();
    if (liveStandings && liveStandings.length > 0) {
      console.log('Drivers: loaded live standings from F1 API');
      return liveStandings;
    }
    console.log('Drivers: live standings returned null/empty, using fallback');
  } catch (e: any) {
    console.log('Live standings fetch failed, using fallback:', e?.message || e);
  }
  return FALLBACK_DRIVERS;
}

async function fetchRaces(): Promise<Race[]> {
  if (!isSupabaseConfigured) {
    console.log('Races: Supabase not configured, using fallback data');
    return updateRaceStatuses(FALLBACK_RACES);
  }
  try {
    const { data, error } = await supabase
      .from('races')
      .select('*')
      .eq('series_id', 'f1')
      .order('race_date');

    if (error || !data || data.length === 0) {
      console.log('Races: using fallback data', error?.message);
      return updateRaceStatuses(FALLBACK_RACES);
    }

    console.log('Races: loaded', data.length, 'from Supabase');
    const races: Race[] = data.map((r: any) => {
      const fallback = FALLBACK_RACES.find((fr) => fr.id === r.id);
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
        // Prefer DB-stored sprint schedule; fall back to the curated calendar.
        sprintDate: r.sprint_date || fallback?.sprintDate,
        sprintTime: r.sprint_time || fallback?.sprintTime,
        winner: r.winner || undefined,
        currentLap: r.current_lap || undefined,
        totalLaps: r.total_laps || undefined,
        seriesId: r.series_id || 'f1',
      };
    });

    return updateRaceStatuses(races);
  } catch (e) {
    console.log('Races fetch error, using fallback:', e);
    return updateRaceStatuses(FALLBACK_RACES);
  }
}

/**
 * Build the payload for a race_results upsert from a RaceResult.
 * The scoring trigger fires on insert/update, so this is what kicks off
 * server-side scoring when live results are synced in.
 */
function buildRaceResultRow(result: RaceResult) {
  return {
    race_id: result.raceId,
    classification: result.classification.map((c) => ({
      driverId: c.driverId,
      position: c.position,
      status: c.status,
      points: c.points,
      gap: c.gap,
      time: c.time,
    })),
    fastest_lap_driver_id: result.fastestLapDriverId,
    dnf_driver_ids: result.dnfDriverIds || [],
    dns_driver_ids: result.dnsDriverIds || [],
    sprint_classification: result.sprintClassification || null,
  };
}

/**
 * Write live API results that aren't yet in Supabase into the race_results
 * table. The AFTER INSERT OR UPDATE trigger on race_results fires
 * score_predictions_for_race() automatically, so this is what makes the
 * server score predictions the moment results come in from the live API —
 * no manual intervention needed.
 */
async function syncLiveResultsToSupabase(liveResults: RaceResult[]): Promise<void> {
  if (!isSupabaseConfigured || liveResults.length === 0) return;

  for (const result of liveResults) {
    try {
      const row = buildRaceResultRow(result);
      const { error } = await supabase
        .from('race_results')
        .upsert(row, { onConflict: 'race_id' });

      if (error) {
        console.log('[syncLiveResults] upsert failed for', result.raceId, ':', error.message);
      } else {
        console.log('[syncLiveResults] synced', result.raceId, 'to Supabase — scoring trigger fired');
      }
    } catch (e: any) {
      console.log('[syncLiveResults] error for', result.raceId, ':', e?.message || e);
    }
  }
}

async function fetchRaceResults(): Promise<RaceResult[]> {
  // Supabase is the primary, curated source of truth for race results.
  // Live API and mock data are used only as fallbacks.
  let results: RaceResult[] = [];
  const coveredRaceIds = new Set<string>();

  // 1. Supabase — primary source of truth.
  if (isSupabaseConfigured) {
    try {
      const { data, error } = await supabase
        .from('race_results')
        .select('*');

      if (!error && data && data.length > 0) {
        const supabaseResults: RaceResult[] = data.map((r: any) => ({
          raceId: r.race_id,
          classification: r.classification || [],
          fastestLapDriverId: r.fastest_lap_driver_id || null,
          dnfDriverIds: r.dnf_driver_ids || [],
          dnsDriverIds: r.dns_driver_ids || [],
          sprintClassification: r.sprint_classification || undefined,
        }));
        for (const r of supabaseResults) {
          coveredRaceIds.add(r.raceId);
        }
        results.push(...supabaseResults);
        console.log('Race results: loaded', supabaseResults.length, 'from Supabase:', [...coveredRaceIds].join(', '));
      }
    } catch (e) {
      console.log('Race results: Supabase fetch error:', e);
    }
  }

  // 2. Live API — secondary source, fills any gaps — but only when there
  //    ARE gaps. Supabase normally covers every completed race, so skipping
  //    the slow, rate-limited live fetch on those launches removes seconds
  //    of startup latency. Any results fetched here that aren't in Supabase
  //    yet are written back so the server-side scoring trigger fires.
  const today = new Date().toISOString().split('T')[0];
  const expectedCompleted = FALLBACK_RACES.filter(
    (r) => r.raceDate <= today && r.status !== 'cancelled',
  );
  const missingExpected = expectedCompleted.filter((r) => !coveredRaceIds.has(r.id));

  if (missingExpected.length === 0) {
    console.log('Race results: Supabase covers all completed races — skipping live API');
  } else {
    console.log(
      'Race results: missing', missingExpected.length, 'completed race(s):',
      missingExpected.map((r) => r.id).join(', '), '— trying live API',
    );
  }

  if (missingExpected.length > 0) {
    try {
      const live = await fetchLiveRaceResults();
      if (live && live.length > 0) {
        const newLive = live.filter(r => !coveredRaceIds.has(r.raceId));
        if (newLive.length > 0) {
          for (const r of newLive) {
            coveredRaceIds.add(r.raceId);
          }
          results.push(...newLive);
          console.log('Race results: adding', newLive.length, 'from live API:', newLive.map(r => r.raceId).join(', '));

          // Write back to Supabase so the scoring trigger fires.
          void syncLiveResultsToSupabase(newLive);
        }
      }
    } catch (e) {
      console.log('Race results: live API failed:', e);
    }
  }

  // 3. Mock data — last resort fallback.
  const mockFallbacks = FALLBACK_RESULTS.filter(r => !coveredRaceIds.has(r.raceId));
  if (mockFallbacks.length > 0) {
    console.log('Race results: adding', mockFallbacks.length, 'mock fallbacks:', mockFallbacks.map(r => r.raceId).join(', '));
    results.push(...mockFallbacks);
  }

  console.log('Race results: returning', results.length, 'total');
  return results;
}

export const [F1DataProvider, useF1Data] = createContextHook(() => {
  const queryClient = useQueryClient();
  const { notifications } = useUser();

  // ---- polling gate -------------------------------------------------------
  // Recompute the time-based polling gates every minute so they flip on
  // automatically once the race start + 1h / + 2h thresholds pass, even if
  // the app was opened before the race. Without this ticking state the
  // gates would be evaluated once at provider init and never re-checked.
  // -------------------------------------------------------------------------
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const interval = setInterval(() => setTick((t) => t + 1), 60_000);
    return () => clearInterval(interval);
  }, []);

  const now = new Date();
  const today = now.toISOString().split('T')[0];

  const todaysRace = FALLBACK_RACES.find(
    (r) => r.raceDate === today && r.status !== 'cancelled',
  );

  const isRaceDay = !!todaysRace;

  let shouldPoll = false;
  if (todaysRace) {
    const raceStart = new Date(`${todaysRace.raceDate}T${todaysRace.raceTime}:00Z`);
    const oneHourAfterStart = raceStart.getTime() + 60 * 60 * 1000;
    shouldPoll = now.getTime() >= oneHourAfterStart;
  }

  // Results polling gate: start checking 2 hours after the race start.
  // If no results have arrived yet, retry every 5 minutes until they do.
  // Once results for today's race are present, polling stops automatically.
  const RESULTS_POLL_INTERVAL = 5 * 60_000; // 5 minutes
  const resultsPollStartMs = todaysRace
    ? new Date(`${todaysRace.raceDate}T${todaysRace.raceTime}:00Z`).getTime() + 2 * 60 * 60 * 1000
    : 0;
  const pastTwoHoursAfterStart = now.getTime() >= resultsPollStartMs;
  // tick is referenced to silence the unused-var lint and to document that
  // this block re-runs every minute due to the ticking state above.
  void tick;

  const teamsQuery = useQuery({
    queryKey: ['f1-teams'],
    queryFn: fetchTeams,
    staleTime: 5 * 60_000,
    refetchInterval: shouldPoll ? POLL_INTERVAL * 5 : false,
    retry: 1,
  });

  const driversQuery = useQuery({
    queryKey: ['f1-drivers'],
    queryFn: fetchDrivers,
    staleTime: 60_000,
    refetchInterval: shouldPoll ? POLL_INTERVAL * 2 : false,
    retry: 1,
  });

  const racesQuery = useQuery({
    queryKey: ['f1-races'],
    queryFn: fetchRaces,
    staleTime: 30_000,
    refetchInterval: shouldPoll ? POLL_INTERVAL : false,
    retry: 1,
  });

  const resultsQuery = useQuery({
    queryKey: ['f1-results'],
    queryFn: fetchRaceResults,
    staleTime: 60_000,
    // Start checking 2 hours after the race start. If today's race has no
    // results yet, retry every 5 minutes. Stop polling once results arrive.
    refetchInterval: (query) => {
      if (!pastTwoHoursAfterStart || !todaysRace) return false;
      const data = query.state.data as RaceResult[] | undefined;
      if (data) {
        const todaysResult = data.find((r) => r.raceId === todaysRace.id);
        if (
          todaysResult &&
          todaysResult.classification &&
          todaysResult.classification.length > 0
        ) {
          return false; // results arrived — stop polling
        }
      }
      return RESULTS_POLL_INTERVAL; // no results yet — check again in 5 min
    },
    retry: 1,
  });

  const teams = useMemo(() => teamsQuery.data ?? FALLBACK_TEAMS, [teamsQuery.data]);
  const drivers = useMemo(() => driversQuery.data ?? FALLBACK_DRIVERS, [driversQuery.data]);
  const races = useMemo(() => racesQuery.data ?? updateRaceStatuses(FALLBACK_RACES), [racesQuery.data]);
  const raceResults = useMemo(() => resultsQuery.data ?? FALLBACK_RESULTS, [resultsQuery.data]);

  // Background standings refresh: drivers now load instantly from Supabase,
  // so keep the championship points (used for pick-list ordering) fresh by
  // refetching the live standings out-of-band and updating the cache when
  // they arrive. Never blocks the UI; throttled so remounts stay cheap.
  const lastLiveStandingsFetchRef = useRef(0);
  useEffect(() => {
    if (!isSupabaseConfigured) return;
    const nowMs = Date.now();
    if (nowMs - lastLiveStandingsFetchRef.current < LIVE_STANDINGS_REFRESH_MS) return;
    lastLiveStandingsFetchRef.current = nowMs;
    let cancelled = false;
    void fetchLiveDriverStandings().then((live) => {
      if (cancelled || !live || live.length === 0) return;
      queryClient.setQueryData<Driver[]>(['f1-drivers'], live);
      console.log('Drivers: background live standings refresh applied');
    });
    return () => {
      cancelled = true;
    };
  }, [queryClient]);

  // Register for push notifications on first load.
  useEffect(() => {
    void registerForPushNotifications();
  }, []);

  // Schedule race & sprint reminder notifications whenever race data
  // or the user's notification settings change. Each event type is
  // gated by its own toggle and scheduled independently. Scoped to 'f1'
  // so it never touches MotoGP's scheduled notifications.
  useEffect(() => {
    if (races.length === 0) return;
    const settings = notifications ?? DEFAULT_NOTIFICATION_SETTINGS;
    void scheduleRaceReminders(races, settings, 'f1');
  }, [races, notifications]);

  // Fire the "Results Posted" local notification when fresh results
  // appear (race ended within the last few hours), at most once per race.
  useEffect(() => {
    if (raceResults.length === 0) return;
    const settings = notifications ?? DEFAULT_NOTIFICATION_SETTINGS;
    void maybeNotifyResultsPosted(raceResults, races, settings, 'f1');
  }, [raceResults, races, notifications]);

  const nextRace = useMemo(() => {
    const live = races.filter(r => r.status === 'live');
    if (live.length > 0) return live[0];
    const upcoming = races.filter(r => r.status === 'upcoming');
    if (upcoming.length > 0) return upcoming[0];
    return undefined;
  }, [races]);

  // Status-update interval only runs when polling is active.
  useEffect(() => {
    if (!shouldPoll) return;

    const statusInterval = setInterval(() => {
      if (racesQuery.data) {
        const updated = updateRaceStatuses(racesQuery.data);
        const hasChanged = updated.some((r, i) => r.status !== racesQuery.data![i]?.status);
        if (hasChanged) {
          console.log('[F1Data] Race statuses updated based on current time');
          queryClient.setQueryData(['f1-races'], updated);
        }
      }
    }, 30_000);

    return () => clearInterval(statusInterval);
  }, [shouldPoll, racesQuery.data, queryClient]);

  useEffect(() => {
    const handleAppState = (state: AppStateStatus) => {
      if (state === 'active') {
        console.log('App foregrounded, refreshing F1 data');
        void queryClient.invalidateQueries({ queryKey: ['f1-races'] });
        void queryClient.invalidateQueries({ queryKey: ['f1-drivers'] });
        void queryClient.invalidateQueries({ queryKey: ['f1-results'] });
      }
    };

    const sub = AppState.addEventListener('change', handleAppState);
    return () => sub.remove();
  }, [queryClient]);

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
    console.log('Manual refresh of all F1 data');
    void queryClient.invalidateQueries({ queryKey: ['f1-teams'] });
    void queryClient.invalidateQueries({ queryKey: ['f1-drivers'] });
    void queryClient.invalidateQueries({ queryKey: ['f1-races'] });
    void queryClient.invalidateQueries({ queryKey: ['f1-results'] });
    void queryClient.invalidateQueries({ queryKey: ['f1-live-standings'] });
  }, [queryClient]);

  const isLoading = teamsQuery.isLoading || driversQuery.isLoading || racesQuery.isLoading;
  const isRefreshing = teamsQuery.isFetching || driversQuery.isFetching || racesQuery.isFetching;
  const lastUpdated = new Date().toISOString();

  return useMemo(() => ({
    teams,
    drivers,
    races,
    raceResults,
    nextRace,
    isLoading,
    isRefreshing,
    isRaceDay,
    lastUpdated,
    getTeamById,
    getDriverById,
    getRaceById,
    getRaceResult,
    refreshAll,
  }), [teams, drivers, races, raceResults, nextRace, isLoading, isRefreshing, isRaceDay, lastUpdated, getTeamById, getDriverById, getRaceById, getRaceResult, refreshAll]);
});
