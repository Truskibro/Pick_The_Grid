#!/usr/bin/env bash
# QA: replay the exact Supabase queries the Swift app's Leagues tab makes,
# as a signed-in user, using the same anon key the apps hardcode.
set -euo pipefail

PROJECT_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ANON=$(grep -o "REQUIRED_SUPABASE_ANON_KEY = '[^']*'" "$PROJECT_ROOT/expo/lib/supabase.ts" | grep -o "eyJ[^']*")
B=https://fxwgbpassouaddakgyus.supabase.co/rest/v1
EMAIL="${1:-qa.leagues.tester@pickthegrid.test}"
PASS="${2:-QaLeagues2026!}"

TOK=$(curl -s -X POST "https://fxwgbpassouaddakgyus.supabase.co/auth/v1/token?grant_type=password" \
  -H "apikey: $ANON" -H "Content-Type: application/json" \
  -d "{\"email\":\"$EMAIL\",\"password\":\"$PASS\"}" \
  | python3 -c 'import json,sys; print(json.load(sys.stdin)["access_token"])')

AUTH_CHECK=$(curl -s "$B/league_members?select=user_id&limit=1" -H "apikey: $ANON" -H "Authorization: Bearer $TOK")

echo "== auth ok: $AUTH_CHECK"

echo "== league_members (mine)"
curl -s "$B/league_members?select=league_id&user_id=eq.c65cbf1d-2655-4ba8-aa4a-7ab38c282faa" \
  -H "apikey: $ANON" -H "Authorization: Bearer $TOK"; echo

echo "== leagues or-filter"
curl -s "$B/leagues?or=(id.in.(%2209cad30b-0c0a-47a8-87ce-445d59fe841c%22),visibility.eq.public)&series_id=eq.f1&order=created_at.desc" \
  -H "apikey: $ANON" -H "Authorization: Bearer $TOK"; echo

echo "== members embed"
curl -s "$B/league_members?select=league_id,user_id,role,joined_at,profiles!league_members_user_id_fkey(username,display_name)&league_id=in.(%2209cad30b-0c0a-47a8-87ce-445d59fe841c%22)" \
  -H "apikey: $ANON" -H "Authorization: Bearer $TOK"; echo
