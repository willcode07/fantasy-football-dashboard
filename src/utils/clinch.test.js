import {
    computeClinchStatus,
    buildTeamTotals,
    maxMNPSPerWeek,
    getWeeksRemaining,
    getQualifierCount,
    getCompletedWeeks,
    getLastFinalWeek,
    isWeekInProgress,
    getMNPSMultiplier,
    CLINCH_DEFAULTS
} from './clinch';

// Use easy numbers: multiplier 0.1, bonus 5, ceiling 100 pts => max 15 MNPS per remaining week.
const base = { multiplier: 0.1, bonus: 5, maxPointsPerWeek: 100 };
const mk = (...totals) => totals.map((m, i) => ({ rosterId: String(i + 1), totalMNPS: m, totalPoints: m * 10 }));

describe('clinch constants and helpers', () => {
    test('max MNPS per week = bonus + ceiling * multiplier', () => {
        expect(maxMNPSPerWeek(base)).toBeCloseTo(15);
        expect(maxMNPSPerWeek()).toBeCloseTo(5 + 200 * 0.0653);
    });
    test('qualifier counts and multiplier match the dashboard', () => {
        expect(getQualifierCount('redraft')).toBe(5);
        expect(getQualifierCount('dynasty')).toBe(4);
        expect(getMNPSMultiplier('2025')).toBe(0.0653);
        expect(getMNPSMultiplier('2023')).toBe(0.082);
        expect(CLINCH_DEFAULTS.MAX_POINTS_PER_WEEK).toBeGreaterThan(171.2);
    });
    test('weeks remaining never goes below zero', () => {
        expect(getWeeksRemaining(10)).toBe(4);
        expect(getWeeksRemaining(14)).toBe(0);
        expect(getWeeksRemaining(20)).toBe(0);
    });
    test('buildTeamTotals ignores non-final weeks and keeps empty teams', () => {
        const data = [
            { week: 1, roster_id: 1, points: 100, mnps: 11 },
            { week: 2, roster_id: 1, points: 90, mnps: 6 },
            { week: 2, roster_id: '2', points: 80, mnps: 5 },
            { week: 3, roster_id: 1, points: 999, mnps: 999 }
        ];
        const t = buildTeamTotals(data, 2, [1, 2, 3]);
        expect(t.find((x) => x.rosterId === '1')).toMatchObject({ totalMNPS: 17, totalPoints: 190 });
        expect(t.find((x) => x.rosterId === '3')).toMatchObject({ totalMNPS: 0, totalPoints: 0 });
    });
});

describe('computeClinchStatus', () => {
    test('clinched: big lead with one week left (12 teams, 5 spots)', () => {
        // 1 week left => a chaser can add at most 15.
        // Leader 100; 6th place is at 80 and can reach 95 < 100, so only teams 2-5 (4 teams) can pass.
        const teams = mk(100, 99, 98, 97, 96, 80, 70, 60, 50, 40, 30, 20);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 1, qualifiers: 5 });
        expect(r['1'].status).toBe('clinched');
        // Team 5 (96): teams 1-4 can pass, team 6 can reach 95 < 96 => 4 < 5 => clinched
        expect(r['5'].status).toBe('clinched');
    });

    test('in-hunt: bubble team is not safe', () => {
        const teams = mk(100, 99, 98, 97, 96, 95, 90, 60, 50, 40, 30, 20);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 1, qualifiers: 5 });
        expect(r['5'].status).toBe('in-hunt');
        expect(r['6'].status).toBe('in-hunt');
        expect(r['1'].status).toBe('in-hunt'); // 6 teams (95, 90...) can reach 105+ > 100
    });

    test('eliminated: cannot catch the cutoff even in the best case', () => {
        // Team 12 best case = 20 + 15 = 35; five teams are already above that.
        const teams = mk(100, 99, 98, 97, 96, 80, 70, 60, 50, 40, 30, 20);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 1, qualifiers: 5 });
        expect(r['12'].status).toBe('eliminated');
        expect(r['7'].status).toBe('eliminated'); // 70+15=85 < five teams at 96+
        expect(r['6'].status).toBe('eliminated'); // 80+15=95 < 96: five teams already ahead
    });

    test('everything is decided with zero weeks remaining', () => {
        const teams = mk(100, 90, 80, 70, 60, 50, 40);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 0, qualifiers: 5 });
        ['1', '2', '3', '4', '5'].forEach((id) => expect(r[id].status).toBe('clinched'));
        ['6', '7'].forEach((id) => expect(r[id].status).toBe('eliminated'));
    });

    test('dynasty: only 4 spots', () => {
        const teams = mk(100, 90, 80, 70, 60, 50, 40);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 0, qualifiers: 4 });
        expect(r['4'].status).toBe('clinched');
        expect(r['5'].status).toBe('eliminated');
    });

    test('fewer teams than spots: everyone is clinched', () => {
        const r = computeClinchStatus(mk(10, 5, 1), { ...base, weeksRemaining: 5, qualifiers: 5 });
        expect(Object.values(r).every((x) => x.status === 'clinched')).toBe(true);
    });

    test('exact boundary: chaser who can only tie counts against a clinch (no tiebreak)', () => {
        // Team 1 = 100, chasers 2..6 at 85 can reach exactly 100 with one week left.
        // Five tying chasers => not safe without a tiebreak.
        const teams = mk(100, 85, 85, 85, 85, 85, 10);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 1, qualifiers: 5, tiebreak: 'none' });
        expect(r['1'].status).toBe('in-hunt');
    });

    test('tiebreak by points can decide a MNPS tie in the leader\'s favor only when points are higher (final week)', () => {
        // Zero weeks left, teams 5 and 6 tied on MNPS (60). Tiebreak is points.
        const teams = [
            { rosterId: '1', totalMNPS: 100, totalPoints: 1000 },
            { rosterId: '2', totalMNPS: 90, totalPoints: 900 },
            { rosterId: '3', totalMNPS: 80, totalPoints: 800 },
            { rosterId: '4', totalMNPS: 70, totalPoints: 700 },
            { rosterId: '5', totalMNPS: 60, totalPoints: 650 },
            { rosterId: '6', totalMNPS: 60, totalPoints: 600 }
        ];
        const withTb = computeClinchStatus(teams, { ...base, weeksRemaining: 0, qualifiers: 5, tiebreak: 'points' });
        expect(withTb['5'].status).toBe('clinched');
        expect(withTb['6'].status).toBe('eliminated');
        // With no tiebreak the tie is unresolved: neither clinched nor eliminated.
        const noTb = computeClinchStatus(teams, { ...base, weeksRemaining: 0, qualifiers: 5, tiebreak: 'none' });
        expect(noTb['5'].status).toBe('in-hunt');
        expect(noTb['6'].status).toBe('in-hunt');
    });

    test('fully tied teams (same MNPS and points) stay in the hunt', () => {
        const teams = [
            { rosterId: '1', totalMNPS: 100, totalPoints: 1000 },
            { rosterId: '2', totalMNPS: 50, totalPoints: 500 },
            { rosterId: '3', totalMNPS: 50, totalPoints: 500 }
        ];
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 0, qualifiers: 2 });
        expect(r['1'].status).toBe('clinched');
        expect(r['2'].status).toBe('in-hunt');
        expect(r['3'].status).toBe('in-hunt');
    });

    test('a bigger scoring ceiling is more conservative', () => {
        const teams = mk(100, 99, 98, 97, 96, 80, 70, 60, 50, 40, 30, 20);
        const loose = computeClinchStatus(teams, { ...base, weeksRemaining: 1, qualifiers: 5, maxPointsPerWeek: 100 });
        const tight = computeClinchStatus(teams, { ...base, weeksRemaining: 1, qualifiers: 5, maxPointsPerWeek: 200 });
        expect(loose['5'].status).toBe('clinched');
        expect(tight['5'].status).toBe('in-hunt');
    });

    test('returns counts for debugging / tooltips', () => {
        const teams = mk(100, 90, 80);
        const r = computeClinchStatus(teams, { ...base, weeksRemaining: 0, qualifiers: 2 });
        expect(r['3']).toMatchObject({ status: 'eliminated', teamsAlreadyAhead: 2 });
    });
});

describe('getCompletedWeeks', () => {
    const regular = (week) => ({ season: '2026', season_type: 'regular', week });

    test('without NFL state, the latest scored week is treated as in progress', () => {
        expect(getCompletedWeeks({ nflState: null, season: '2026', currentWeekNumber: 14 })).toBe(13);
        expect(getCompletedWeeks({ nflState: null, season: '2026', currentWeekNumber: 1 })).toBe(0);
    });

    test('while Sleeper is still on the latest scored week, that week is not final', () => {
        expect(getCompletedWeeks({ nflState: regular(14), season: '2026', currentWeekNumber: 14 })).toBe(13);
    });

    test('once Sleeper rolls to the next week, the scored week is final even before new scores exist', () => {
        expect(getCompletedWeeks({ nflState: regular(15), season: '2026', currentWeekNumber: 14 })).toBe(14);
        expect(getCompletedWeeks({ nflState: regular(9), season: '2026', currentWeekNumber: 8 })).toBe(8);
    });

    test('never counts weeks we have no data for, and never more than the regular season', () => {
        expect(getCompletedWeeks({ nflState: regular(12), season: '2026', currentWeekNumber: 8 })).toBe(8);
        expect(getCompletedWeeks({ nflState: regular(17), season: '2026', currentWeekNumber: 17 })).toBe(14);
    });

    test('ignores state for a different season and handles post/pre season', () => {
        expect(getCompletedWeeks({ nflState: { ...regular(15), season: '2025' }, season: '2026', currentWeekNumber: 14 })).toBe(13);
        expect(getCompletedWeeks({ nflState: { season: '2026', season_type: 'post', week: 1 }, season: '2026', currentWeekNumber: 14 })).toBe(14);
        expect(getCompletedWeeks({ nflState: { season: '2026', season_type: 'pre', week: 1 }, season: '2026', currentWeekNumber: 1 })).toBe(0);
    });
});

describe('getLastFinalWeek (whole season, weeks 1-17)', () => {
    const regular = (week, season = '2026') => ({ season, season_type: 'regular', week });

    test('week 17 is not final while Sleeper is still on week 17', () => {
        expect(getLastFinalWeek({ nflState: regular(17), season: '2026', currentWeekNumber: 17 })).toBe(16);
    });

    test('week 17 is final once Sleeper moves past it (week 18) or the season is post/off', () => {
        expect(getLastFinalWeek({ nflState: regular(18), season: '2026', currentWeekNumber: 17 })).toBe(17);
        expect(getLastFinalWeek({ nflState: { season: '2026', season_type: 'post', week: 1 }, season: '2026', currentWeekNumber: 17 })).toBe(17);
        expect(getLastFinalWeek({ nflState: { season: '2026', season_type: 'off', week: 1 }, season: '2026', currentWeekNumber: 17 })).toBe(17);
    });

    test('a later Sleeper season means the displayed season is over', () => {
        expect(getLastFinalWeek({ nflState: regular(3, '2027'), season: '2026', currentWeekNumber: 17 })).toBe(17);
    });

    test('without usable state, the latest scored week is in progress', () => {
        expect(getLastFinalWeek({ nflState: null, season: '2026', currentWeekNumber: 17 })).toBe(16);
        expect(getLastFinalWeek({ nflState: regular(18, '2025'), season: '2026', currentWeekNumber: 16 })).toBe(15);
    });

    test('matches getCompletedWeeks during the regular season', () => {
        expect(getLastFinalWeek({ nflState: regular(15), season: '2026', currentWeekNumber: 14 })).toBe(14);
        expect(getLastFinalWeek({ nflState: regular(16), season: '2026', currentWeekNumber: 16 })).toBe(15);
    });

    test('isWeekInProgress flags only the scored-but-not-final week', () => {
        expect(isWeekInProgress(16, 15, 16)).toBe(true);
        expect(isWeekInProgress(15, 15, 16)).toBe(false);
        expect(isWeekInProgress(17, 15, 16)).toBe(false);
    });
});
