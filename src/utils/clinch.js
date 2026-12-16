// src/utils/clinch.js
//
// Playoff clinch / elimination logic for the MNPS dashboard.
//
// How qualification works in the dashboard (see FantasyDashboard.js):
//   * Regular season = weeks 1-14.
//   * Each week a team's MNPS = points * multiplier (+ 5 if it was one of that week's
//     top 6 scorers in redraft, top 5 in dynasty). Multiplier is 0.0653 from 2024, 0.082 before.
//   * The top 5 (redraft) / top 4 (dynasty) teams by total MNPS after week 14 qualify.
//   * The dashboard has NO explicit tiebreaker (it uses a stable sort), so ties are
//     treated pessimistically here: a team is only "clinched" if it survives a tie, and
//     only "eliminated" if it would lose even a tie.
//
// The functions below are pure (no React, no network) so they can be unit tested.

export const CLINCH_DEFAULTS = {
    // ASSUMPTION: the most points any team can realistically score in one week.
    // 2025 league high was 171.2, so 200 leaves headroom. Raise it to be more conservative.
    MAX_POINTS_PER_WEEK: 200,
    // The weekly top-scorer bonus (awarded to the top 6 redraft / top 5 dynasty scorers).
    TOP_SCORER_BONUS: 5,
    // Regular season length (weeks 1-14); playoffs are weeks 15-17.
    REGULAR_SEASON_WEEKS: 14,
    // MNPS points multiplier (matches getMNPSMultiplier in FantasyDashboard.js).
    MULTIPLIER_2024_PLUS: 0.0653,
    MULTIPLIER_PRE_2024: 0.082,
    QUALIFIERS_REDRAFT: 5,
    QUALIFIERS_DYNASTY: 4
};

const EPS = 1e-9;

export const getQualifierCount = (leagueType) =>
    leagueType === 'dynasty' ? CLINCH_DEFAULTS.QUALIFIERS_DYNASTY : CLINCH_DEFAULTS.QUALIFIERS_REDRAFT;

export const getMNPSMultiplier = (season) =>
    parseInt(season, 10) >= 2024 ? CLINCH_DEFAULTS.MULTIPLIER_2024_PLUS : CLINCH_DEFAULTS.MULTIPLIER_PRE_2024;

/** Most MNPS one team can add in a single week (top-scorer bonus + max points). */
export const maxMNPSPerWeek = ({
    maxPointsPerWeek = CLINCH_DEFAULTS.MAX_POINTS_PER_WEEK,
    multiplier = CLINCH_DEFAULTS.MULTIPLIER_2024_PLUS,
    bonus = CLINCH_DEFAULTS.TOP_SCORER_BONUS
} = {}) => bonus + maxPointsPerWeek * multiplier;

/**
 * Regular-season weeks that can still change the standings.
 * `completedWeeks` = weeks that are final (the in-progress week is NOT completed).
 */
export const getWeeksRemaining = (completedWeeks, regularSeasonWeeks = CLINCH_DEFAULTS.REGULAR_SEASON_WEEKS) =>
    Math.max(0, regularSeasonWeeks - Math.max(0, completedWeeks));

/**
 * Regular-season weeks that are FINAL, so the lock badge appears the moment a team's spot is
 * mathematically secure instead of waiting for the next week's games to start.
 *
 * currentWeekNumber in the dashboard is the latest week with any points, so it stays on the
 * just-finished week until the next week's games begin (Thursday). Sleeper's NFL state
 * (https://api.sleeper.app/v1/state/nfl) advances the week on Tuesday, which tells us the
 * previous week is final. Without usable state data we fall back to "latest week with points is
 * still in progress" (never shows a lock early).
 *
 * @param {Object} opts
 * @param {{season?: string, season_type?: string, week?: number}|null} [opts.nflState]
 * @param {string|number} opts.season           Season being displayed.
 * @param {number} opts.currentWeekNumber       Latest week that has points in the data.
 */
export const getCompletedWeeks = ({
    nflState = null,
    season,
    currentWeekNumber = 0,
    regularSeasonWeeks = CLINCH_DEFAULTS.REGULAR_SEASON_WEEKS
} = {}) => {
    const fallback = Math.max(0, Math.min(regularSeasonWeeks, currentWeekNumber - 1));
    if (!nflState || String(nflState.season) !== String(season)) return fallback;

    let fromState = fallback;
    if (nflState.season_type === 'regular') {
        fromState = Math.max(0, (Number(nflState.week) || 0) - 1);
    } else if (nflState.season_type === 'post' || nflState.season_type === 'off') {
        fromState = regularSeasonWeeks;
    } else if (nflState.season_type === 'pre') {
        fromState = 0;
    }
    // Never count a week we have no data for.
    const dataBacked = Math.min(fromState, currentWeekNumber);
    return Math.max(0, Math.min(regularSeasonWeeks, Math.max(fallback, dataBacked)));
};

/**
 * Latest week of the season that is FINAL, across the whole season (regular season + playoffs,
 * weeks 1-17), for display decisions such as the champion badge and "live week" labels.
 *
 * Same rules as getCompletedWeeks, but not capped at week 14:
 *   - Sleeper state for this season, season_type "regular": weeks before state.week are final.
 *   - season_type "post" or "off": the whole fantasy season is over.
 *   - Sleeper has already moved on to a later season: the displayed season is over.
 *   - No usable state: the latest week that has points is treated as still in progress, so a
 *     champion or "final" marker is never shown early.
 */
export const getLastFinalWeek = ({
    nflState = null,
    season,
    currentWeekNumber = 0,
    lastWeek = 17
} = {}) => {
    const fallback = Math.max(0, Math.min(lastWeek, currentWeekNumber - 1));
    if (!nflState) return fallback;
    const stateSeason = parseInt(nflState.season, 10);
    const shownSeason = parseInt(season, 10);
    if (Number.isFinite(stateSeason) && Number.isFinite(shownSeason) && stateSeason > shownSeason) {
        return Math.max(fallback, Math.min(lastWeek, currentWeekNumber));
    }
    if (String(nflState.season) !== String(season)) return fallback;

    let fromState = fallback;
    if (nflState.season_type === 'regular') {
        fromState = Math.max(0, (Number(nflState.week) || 0) - 1);
    } else if (nflState.season_type === 'post' || nflState.season_type === 'off') {
        fromState = lastWeek;
    } else if (nflState.season_type === 'pre') {
        fromState = 0;
    }
    const dataBacked = Math.min(fromState, currentWeekNumber);
    return Math.max(0, Math.min(lastWeek, Math.max(fallback, dataBacked)));
};

/** True when the week has points but is not final yet (the live / provisional week). */
export const isWeekInProgress = (week, lastFinalWeek, currentWeekNumber) =>
    week > lastFinalWeek && week <= currentWeekNumber;

/**
 * Collapse dashboard seasonData ([{week, roster_id, points, mnps}]) into per-team totals
 * using only final weeks (week <= completedWeeks).
 * Optionally pass rosterIds so teams without data yet still appear with zeros.
 */
export const buildTeamTotals = (seasonData, completedWeeks, rosterIds = []) => {
    const totals = {};
    rosterIds.forEach((id) => {
        totals[String(id)] = { rosterId: String(id), totalMNPS: 0, totalPoints: 0 };
    });
    (seasonData || []).forEach((entry) => {
        if (entry.week > completedWeeks) return;
        const id = String(entry.roster_id);
        if (!totals[id]) totals[id] = { rosterId: id, totalMNPS: 0, totalPoints: 0 };
        totals[id].totalMNPS += entry.mnps;
        totals[id].totalPoints += entry.points;
    });
    return Object.values(totals);
};

// Does `a` finish strictly ahead of `b`? Ties: MNPS first, then (optionally) points.
// `tieResult` is what to return when everything is exactly equal.
const isAhead = (a, b, tiebreak, tieResult) => {
    if (a.mnps > b.mnps + EPS) return true;
    if (a.mnps < b.mnps - EPS) return false;
    if (tiebreak === 'points') {
        if (a.points > b.points + EPS) return true;
        if (a.points < b.points - EPS) return false;
    }
    return tieResult;
};

/**
 * Work out clinch / elimination status for every team.
 *
 * @param {Array<{rosterId: string, totalMNPS: number, totalPoints?: number}>} teams
 *        Totals through the last FINAL week.
 * @param {Object} opts
 * @param {number} opts.weeksRemaining       Regular-season weeks still to be played.
 * @param {number} [opts.qualifiers=5]       Playoff spots (5 redraft / 4 dynasty).
 * @param {number} [opts.maxPointsPerWeek]   Assumed per-week scoring ceiling (configurable).
 * @param {number} [opts.multiplier]         MNPS multiplier (0.0653 for 2024+).
 * @param {number} [opts.bonus=5]            Weekly top-scorer bonus.
 * @param {'points'|'none'} [opts.tiebreak='points']
 *        'points' = tied MNPS is broken by total points (the usual fantasy tiebreak).
 *        'none'   = the dashboard's current behavior; any exact tie is unresolved.
 *        Unresolved ties go against the team being tested (clinch) / for it (elimination).
 *
 * Rules (k = weeksRemaining, M = maxMNPSPerWeek):
 *   CLINCHED   - Worst case for team T: it adds 0 MNPS / 0 points for the rest of the season
 *                while every other team adds the maximum (M and maxPointsPerWeek per week).
 *                T is clinched if fewer than `qualifiers` other teams can then finish ahead of
 *                (or tied with) T, i.e. T is guaranteed a top-`qualifiers` finish.
 *   ELIMINATED - Best case for T: it adds M every week while every other team adds 0.
 *                T is eliminated if at least `qualifiers` other teams would still finish
 *                strictly ahead of it.
 *   IN_HUNT    - anything else.
 *
 * Both checks are conservative (they ignore that only 6 teams can earn the weekly bonus and
 * that teams play each other), so a team may show "in hunt" a little after it is mathematically
 * safe, but never shows "clinched" or "eliminated" too early.
 *
 * @returns {Object<string, {status: 'clinched'|'eliminated'|'in-hunt', teamsThatCanPass: number, teamsAlreadyAhead: number}>}
 */
export const computeClinchStatus = (teams, opts = {}) => {
    const {
        weeksRemaining = 0,
        qualifiers = CLINCH_DEFAULTS.QUALIFIERS_REDRAFT,
        maxPointsPerWeek = CLINCH_DEFAULTS.MAX_POINTS_PER_WEEK,
        multiplier = CLINCH_DEFAULTS.MULTIPLIER_2024_PLUS,
        bonus = CLINCH_DEFAULTS.TOP_SCORER_BONUS,
        tiebreak = 'points'
    } = opts;

    const k = Math.max(0, weeksRemaining);
    const gainMNPS = k * maxMNPSPerWeek({ maxPointsPerWeek, multiplier, bonus });
    const gainPoints = k * maxPointsPerWeek;

    const norm = (t) => ({ id: String(t.rosterId), mnps: t.totalMNPS || 0, points: t.totalPoints || 0 });
    const list = (teams || []).map(norm);

    const result = {};
    list.forEach((t) => {
        const worst = { mnps: t.mnps, points: t.points };                          // T scores nothing
        const best = { mnps: t.mnps + gainMNPS, points: t.points + gainPoints };   // T maxes out

        let teamsThatCanPass = 0;   // others whose best case beats/ties T's worst case
        let teamsAlreadyAhead = 0;  // others whose worst case beats T's best case
        list.forEach((o) => {
            if (o.id === t.id) return;
            const oBest = { mnps: o.mnps + gainMNPS, points: o.points + gainPoints };
            const oWorst = { mnps: o.mnps, points: o.points };
            if (isAhead(oBest, worst, tiebreak, true)) teamsThatCanPass += 1;
            if (isAhead(oWorst, best, tiebreak, false)) teamsAlreadyAhead += 1;
        });

        let status = 'in-hunt';
        if (teamsThatCanPass < qualifiers) status = 'clinched';
        else if (teamsAlreadyAhead >= qualifiers) status = 'eliminated';
        result[t.id] = { status, teamsThatCanPass, teamsAlreadyAhead };
    });
    return result;
};
