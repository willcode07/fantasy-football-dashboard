// src/components/FantasyDashboard.js
import React, { useState, useEffect } from 'react';
import axios from 'axios';
import './FantasyDashboard.css';
import {
    applyAutoSubs,
    fetchAutoSubsByWeek,
    fetchPlayerNames,
    weekNeedsPlayedCheck
} from '../utils/autoSubs';
import { buildTeamTotals, computeClinchStatus, getCompletedWeeks, getLastFinalWeek, getQualifierCount, getWeeksRemaining } from '../utils/clinch';

// Stable league IDs mapping for each season and league type
const LEAGUE_IDS = {
    redraft: {
        '2026': '1377319553851228160',
        '2025': '1243379119207497728',
        '2024': '1094759154738130944',
        '2023': '974055073460396032',
        '2022': '845131315744473088',
        '2021': '652542582072619008',
        '2020': '518187294738378752',
        '2019': '387982074797166592',
        '2018': '329722904092631040'
    },
    dynasty: {
        '2026': '1317708035182858240',
        '2025': '1183127627483684864',
        '2024': '1183127627483684864',
        '2023': '1183127627483684864',
        '2022': '1183127627483684864',
        '2021': '1183127627483684864',
        '2020': '1183127627483684864',
        '2019': '1183127627483684864',
        '2018': '1183127627483684864'
    }
};

// v3 ignores totals cached before applied auto-subs were added to the team score.
function cacheKey(leagueType, season) {
    return `fantasy_v3_${leagueType}_${season}`;
}

async function attachAutoSubNames(seasonData) {
    const playerIds = new Set();
    seasonData.forEach((entry) => {
        (entry.appliedSubs || []).forEach((sub) => {
            playerIds.add(sub.starterId);
            playerIds.add(sub.subId);
        });
    });
    if (playerIds.size === 0) {
        return;
    }
    const names = await fetchPlayerNames(playerIds);
    seasonData.forEach((entry) => {
        (entry.appliedSubs || []).forEach((sub) => {
            sub.starterName = names[sub.starterId] || sub.starterId;
            sub.subName = names[sub.subId] || sub.subId;
        });
    });
}

function FantasyDashboard() {
    const [selectedSeason, setSelectedSeason] = useState(() => {
        return localStorage.getItem('selectedSeason') || '2026';
    });

    const [leagueType, setLeagueType] = useState(() => {
        return localStorage.getItem('leagueType') || 'redraft';
    });

    // Toggle for regular season average handicap in playoffs (default ON)
    // Uses a getter function to safely read from localStorage at render time
    const [useRegSeasonHandicap, setUseRegSeasonHandicap] = useState(() => {
        try {
            const stored = localStorage.getItem('useRegSeasonHandicap');
            return stored === null ? true : stored === 'true';
        } catch {
            return true;
        }
    });

    const [leagueId, setLeagueId] = useState(LEAGUE_IDS[leagueType][selectedSeason]);
    const [seasonData, setSeasonData] = useState([]);
    const [teamNames, setTeamNames] = useState({});
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState(null);
    const [loadingProgress, setLoadingProgress] = useState(0);
    const isDarkMode = true; // Set dark mode as default
    const isProjectedSeason = selectedSeason === new Date().getFullYear().toString();

    // Define sortConfig state - default to current week points for live data
    const [sortConfig, setSortConfig] = useState({
        key: 'totalMNPS',  // Default sorting key
        direction: 'desc'  // Default sorting direction
    });

    // Add refresh state for smooth updates
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [refreshTrigger, setRefreshTrigger] = useState(0);

    // Get current week by checking actual API data - more reliable than hardcoded dates
    const getCurrentWeekNumber = async () => {
        try {
            // Try to get the current week by checking for weeks with actual game data
            let currentWeek = 1;
            
            // Check weeks 1-18 to find the current week (not just any week with data)
            for (let week = 1; week <= 18; week++) {
                try {
                    const response = await axios.get(`https://api.sleeper.app/v1/league/${leagueId}/matchups/${week}`, {
                        timeout: 2000 // 2 second timeout for faster response
                    });
                    
                    if (response.data && response.data.length > 0) {
                        // Check if this week has actual matchup data with real scores
                        const hasValidData = response.data.some(matchup => 
                            matchup.points !== null && matchup.points !== undefined && matchup.points > 0
                        );
                        
                        if (hasValidData) {
                            currentWeek = week;
                        }
                    }
                } catch (error) {
                    // Week doesn't exist yet, stop checking
                    break;
                }
            }
            
            return currentWeek;
        } catch (error) {
            console.warn('Failed to get current week from API, using fallback calculation');
            
            // Fallback: Use date-based calculation for current year only
            const now = new Date();
            const currentYear = now.getFullYear().toString();
            
            if (selectedSeason === currentYear) {
                // For current season, use a more dynamic approach
                const estOffset = -5; // EST is UTC-5
                const estTime = new Date(now.getTime() + (estOffset * 60 * 60 * 1000));
                
                // Assume NFL season starts around first Thursday of September
                const septemberFirst = new Date(selectedSeason, 8, 1); // Month is 0-indexed
                const firstThursday = new Date(septemberFirst);
                
                // Find the first Thursday of September
                while (firstThursday.getDay() !== 4) {
                    firstThursday.setDate(firstThursday.getDate() + 1);
                }
                
                // NFL season typically starts the Thursday of the first week of September
                const seasonStart = new Date(firstThursday);
                seasonStart.setDate(seasonStart.getDate() - 4); // Start counting from the previous Tuesday
                
                const weeksSinceStart = Math.floor((estTime - seasonStart) / (7 * 24 * 60 * 60 * 1000));
                return Math.max(1, Math.min(18, weeksSinceStart + 1));
            }
            
            // For past seasons, use a conservative estimate
            return selectedSeason === currentYear ? 1 : 17;
        }
    };

    const [currentWeekNumber, setCurrentWeekNumber] = useState(1);

    // Sleeper's NFL state tells us when a week is final (it advances on Tuesday), so a clinch
    // lock can show before the next week's games start. Refetched on every auto-refresh.
    const [nflState, setNflState] = useState(null);
    useEffect(() => {
        if (!isProjectedSeason) return undefined;
        let cancelled = false;
        (async () => {
            try {
                const response = await axios.get('https://api.sleeper.app/v1/state/nfl', { timeout: 3000 });
                if (!cancelled && response?.data && typeof response.data === 'object' && !Array.isArray(response.data)) {
                    setNflState(response.data);
                }
            } catch (stateError) {
                // Non-fatal: lock logic falls back to the latest week with points.
            }
        })();
        return () => { cancelled = true; };
    }, [isProjectedSeason, refreshTrigger]);

    // Fetch current week number
    useEffect(() => {
        const fetchCurrentWeek = async () => {
            try {
                const week = await getCurrentWeekNumber();
                setCurrentWeekNumber(week);
                
                // Update sort config to current week points for live data
                setSortConfig({
                    key: `week_${week}`,
                    direction: 'desc'
                });
            } catch (error) {
                console.error('Error fetching current week:', error);
                // Keep default value of 1
            }
        };

        fetchCurrentWeek();
    }, [leagueId, selectedSeason]);

    // Load cached data immediately
    useEffect(() => {
        const cacheVersion = "v3"; // Increment when MNPS calculation logic changes
        const cachedData = localStorage.getItem(cacheKey(leagueType, selectedSeason));
        if (cachedData) {
            const parsed = JSON.parse(cachedData);
            const cachedSeasonData = parsed.seasonData || [];
            
            // Check cache version - if outdated, force refresh
            if (parsed.version !== cacheVersion) {
                console.log('Cache version outdated, forcing refresh for MNPS calculation fix');
                localStorage.removeItem(cacheKey(leagueType, selectedSeason));
                setLoading(true);
                return;
            }
            
            // Check if we need to refresh data for the current week
            const hasCurrentWeekData = cachedSeasonData.some(entry => entry.week === currentWeekNumber);
            const shouldRefresh = isProjectedSeason && !hasCurrentWeekData;
            
            setTeamNames(parsed.teamNames || {});
            setSeasonData(cachedSeasonData);
            setLoading(shouldRefresh); // Set loading to true if we need to fetch current week data
        } else {
            setLoading(true); // Set loading to true if no cached data
        }
    }, [selectedSeason, leagueType, currentWeekNumber, isProjectedSeason]);

    // Update leagueId when selectedSeason or leagueType changes
    useEffect(() => {
        setLeagueId(LEAGUE_IDS[leagueType][selectedSeason]);
    }, [selectedSeason, leagueType]);

    // Dynasty seasons with their own league are 2025 and 2026. Older years share no separate dynasty league.
    useEffect(() => {
        if (leagueType === 'dynasty' && selectedSeason !== '2026' && selectedSeason !== '2025') {
            setSelectedSeason('2026');
            localStorage.setItem('selectedSeason', '2026');
        }
    }, [leagueType, selectedSeason]);

    // Fetch fresh data
    useEffect(() => {
        let isMounted = true;
        
        const fetchSeasonData = async () => {
            try {
                setLoadingProgress(0);
                
                // Fetch basic data with optimized timeouts
                const [rostersResponse, usersResponse] = await Promise.all([
                    axios.get(`https://api.sleeper.app/v1/league/${leagueId}/rosters`, {
                        timeout: 3000 // 3 second timeout
                    }),
                    axios.get(`https://api.sleeper.app/v1/league/${leagueId}/users`, {
                        timeout: 3000 // 3 second timeout
                    })
                ]);

                if (!isMounted) return;

                // Process team names
                const names = {};
                rostersResponse.data.forEach(roster => {
                    const user = usersResponse.data.find(u => u.user_id === roster.owner_id);
                    names[roster.roster_id] = user?.display_name || `Team ${roster.roster_id}`;
                });
                setTeamNames(names);

                // Fetch weeks in smaller batches
                // For projected seasons, fetch up to current week only (no future weeks)
                // For completed seasons, fetch all 17 weeks
                const maxWeeksToFetch = isProjectedSeason ? Math.max(1, currentWeekNumber) : 17;
                const weeks = Array.from({ length: maxWeeksToFetch }, (_, i) => i + 1);
                const processedData = [];
                const multiplier = getMNPSMultiplier(selectedSeason);

                // Process 3 weeks at a time
                for (let i = 0; i < weeks.length; i += 3) {
                    if (!isMounted) return;

                    const batchWeeks = weeks.slice(i, i + 3);
                    const responses = await Promise.all(
                        batchWeeks.map(week => 
                            axios.get(`https://api.sleeper.app/v1/league/${leagueId}/matchups/${week}`, {
                                timeout: 2000 // 2 second timeout for faster response
                            })
                        )
                    );

                    let subsByWeek = {};
                    try {
                        subsByWeek = await fetchAutoSubsByWeek(leagueId, batchWeeks);
                    } catch (subsError) {
                        console.warn('Failed to load auto-sub pairings', subsError);
                    }

                    const statsByWeek = {};
                    for (let responseIndex = 0; responseIndex < responses.length; responseIndex += 1) {
                        const week = batchWeeks[responseIndex];
                        const matchups = responses[responseIndex].data;
                        if (!weekNeedsPlayedCheck(matchups, subsByWeek[week])) {
                            continue;
                        }
                        try {
                            const statsResponse = await axios.get(
                                `https://api.sleeper.app/v1/stats/nfl/regular/${selectedSeason}/${week}`,
                                { timeout: 8000 }
                            );
                            statsByWeek[week] = statsResponse.data || {};
                        } catch (statsError) {
                            console.warn(`Failed to load week ${week} stats for auto-subs`, statsError);
                            statsByWeek[week] = null;
                        }
                    }

                    responses.forEach((response, index) => {
                        const week = batchWeeks[index];
                        const matchups = response.data;

                        // Only process weeks that have actual matchup data
                        if (matchups && matchups.length > 0) {
                            const teamScores = matchups.map(matchup => {
                                const rosterSubs = subsByWeek[week]?.[String(matchup.roster_id)];
                                const stats = statsByWeek[week];
                                if (!rosterSubs || !stats) {
                                    return {
                                        roster_id: matchup.roster_id,
                                        points: matchup.points || 0,
                                        appliedSubs: []
                                    };
                                }
                                const adjusted = applyAutoSubs(matchup, rosterSubs, stats);
                                return {
                                    roster_id: matchup.roster_id,
                                    points: adjusted.points,
                                    appliedSubs: adjusted.appliedSubs
                                };
                            });

                            // Only calculate top teams and MNPS if we have valid scores
                            if (teamScores.length > 0) {
                                // Don't award top finishes until at least one point has been scored
                                // (Sleeper creates 0-point matchup stubs before games begin)
                                const hasScoringStarted = teamScores.some(team => team.points > 0);
                                const sortedScores = [...teamScores].sort((a, b) => b.points - a.points);
                                // Dynasty: top 5, Redraft: top 6
                                const topCount = leagueType === 'dynasty' ? 5 : 6;
                                const topIds = hasScoringStarted
                                    ? sortedScores.slice(0, topCount).map(team => team.roster_id)
                                    : [];

                                const weekData = teamScores.map(({ roster_id, points, appliedSubs }) => {
                                    const isTop = hasScoringStarted && points > 0 && topIds.includes(roster_id);
                                    // If points = 0, null, or undefined, MNPS should be 0 regardless of top status
                                    const mnps = (!points || points === 0) ? 0 : (isTop ? 5 + (points * multiplier) : (points * multiplier));
                                    const entry = { week, roster_id: roster_id.toString(), points, mnps, isTop };
                                    if (appliedSubs && appliedSubs.length > 0) {
                                        entry.appliedSubs = appliedSubs;
                                    }
                                    return entry;
                                });

                                // Add week data, avoiding duplicates
                                weekData.forEach(newEntry => {
                                    const existingIndex = processedData.findIndex(existing => 
                                        existing.week === newEntry.week && existing.roster_id === newEntry.roster_id
                                    );
                                    if (existingIndex === -1) {
                                        processedData.push(newEntry);
                                    }
                                });
                            }
                        }
                        // If no matchups data, skip this week entirely - don't create empty entries
                    });

                    // Update progress and data incrementally
                    const progress = Math.min(100, ((i + 3) / weeks.length) * 100);
                    setLoadingProgress(progress);
                    setSeasonData([...processedData]);

                    // Minimal delay between batches for faster loading
                    await new Promise(resolve => setTimeout(resolve, 10));
                }

                await attachAutoSubNames(processedData);
                if (isMounted) {
                    setSeasonData([...processedData]);
                }

                // Cache the final data. v3 drops totals that were saved before auto-subs were included.
                localStorage.setItem(cacheKey(leagueType, selectedSeason), JSON.stringify({
                    version: "v3", // Cache version for MNPS calculation logic
                    teamNames: names,
                    seasonData: processedData,
                    timestamp: Date.now()
                }));

                setLoading(false);
                setLoadingProgress(100);

            } catch (error) {
                console.error('Error fetching season data:', error);
                if (isMounted) {
                    setError('Failed to load data. Please try again later.');
                    setLoading(false);
                }
            }
        };

        fetchSeasonData();

        return () => {
            isMounted = false;
        };
    }, [leagueId, selectedSeason, leagueType, currentWeekNumber, isProjectedSeason, refreshTrigger]);

    // Smooth refresh function without hard reload
    const triggerSmoothRefresh = async (newWeek = null) => {
        try {
            setIsRefreshing(true);
            
            // Clear cache to force fresh data fetch
            localStorage.removeItem(cacheKey(leagueType, selectedSeason));
            
            // Update current week if new week detected
            if (newWeek && newWeek > currentWeekNumber) {
                console.log(`New week detected: ${newWeek}, refreshing data`);
                setCurrentWeekNumber(newWeek);
                // Update sort to new current week
                setSortConfig({
                    key: `week_${newWeek}`,
                    direction: 'desc'
                });
            } else {
                console.log('Refreshing live data for current week');
            }
            
            // Trigger data refetch by incrementing refresh trigger
            setRefreshTrigger(prev => prev + 1);
            
        } catch (error) {
            console.error('Error in smooth refresh:', error);
        } finally {
            // Reset refreshing state after a brief delay for visual feedback
            setTimeout(() => setIsRefreshing(false), 500);
        }
    };

    // Auto-refresh data every minute for maximum live data
    useEffect(() => {
        if (!isProjectedSeason) return; // Only auto-refresh for current season

        const refreshInterval = setInterval(async () => {
            try {
                // Check if we need to refresh by getting current week
                const latestWeek = await getCurrentWeekNumber();
                if (latestWeek > currentWeekNumber) {
                    await triggerSmoothRefresh(latestWeek);
                } else {
                    // Even if same week, refresh data for live score updates
                    await triggerSmoothRefresh();
                }
            } catch (error) {
                console.error('Error in auto-refresh:', error);
            }
        }, 60 * 1000); // 1 minute for maximum live data updates

        return () => clearInterval(refreshInterval);
    }, [isProjectedSeason, currentWeekNumber, leagueType, selectedSeason]);

    // Get MNPS multiplier helper function
    const getMNPSMultiplier = (season) => {
        return parseInt(season) >= 2024 ? 0.0653 : 0.082;
    };

    // Removed unused seasonTotals calculation to satisfy linter

    // Get top teams by MNPS from regular season (weeks 1-14)
    // Dynasty: top 4, Redraft: top 5
    const getTopTeamsRegularSeasonByMNPS = () => {
        const regularSeasonStats = {};
        
        // Regular season is always weeks 1-14, regardless of current week
        // This ensures playoff weeks (15-17) are never included in regular season stats
        const maxWeek = 14;
        
        // Calculate regular season totals
        seasonData.forEach(entry => {
            if (entry.week > maxWeek) return;
            
            const rosterId = entry.roster_id.toString();
            if (!regularSeasonStats[rosterId]) {
                regularSeasonStats[rosterId] = {
                    teamName: teamNames[rosterId],
                    totalPoints: 0,
                    totalMNPS: 0,
                    weekCount: 0
                };
            }
            regularSeasonStats[rosterId].totalPoints += entry.points;
            regularSeasonStats[rosterId].totalMNPS += entry.mnps;
            regularSeasonStats[rosterId].weekCount += 1;
        });

        // Get top teams by MNPS (Dynasty: 4, Redraft: 5)
        const topCount = leagueType === 'dynasty' ? 4 : 5;
        return Object.entries(regularSeasonStats)
            .sort(([, a], [, b]) => b.totalMNPS - a.totalMNPS) // Sort by MNPS instead of points
            .slice(0, topCount)
            .map(([rosterId, data]) => ({
                rosterId,
                regularSeasonMNPS: data.totalMNPS, // Store regular season MNPS for display
                regularSeasonTotalPoints: data.totalPoints,
                regularSeasonWeekCount: data.weekCount,
                regSeasonAvg: data.weekCount > 0 ? data.totalPoints / data.weekCount : 0 // Average points per week
            }));
    };

    // Calculate championship data for top teams
    // NEW: Includes regular season average as a handicap in the playoff total (when toggle is ON)
    const getChampionshipData = (topTeams, includeHandicap = true) => {
        const championshipStats = {};
        const topRosterIds = topTeams.map(team => team.rosterId);
        const playoffStartWeek = 15;
        const playoffEndWeek = 17;
        const isInPlayoffChampionship = isProjectedSeason && currentWeekNumber >= playoffStartWeek;
        
        // Build a map of regular season average for each top team
        const regSeasonAvgMap = {};
        topTeams.forEach(team => {
            regSeasonAvgMap[team.rosterId] = team.regSeasonAvg || 0;
        });
        
        // For projected season during weeks 15-17, show Playoff Championship with Reg Szn Avg handicap
        if (isInPlayoffChampionship) {
            // Include ONLY the top MNPS teams from regular season for championship
            topRosterIds.forEach(rosterId => {
                const regSeasonAvg = regSeasonAvgMap[rosterId] || 0;
                const handicapValue = includeHandicap ? regSeasonAvg : 0;
                championshipStats[rosterId] = {
                    teamName: teamNames[rosterId] || `Team ${rosterId}`,
                    regSeasonAvg: regSeasonAvg, // Always store the actual value for display
                    weeks: {},
                    playoffWeeksTotal: 0, // Sum of W15 + W16 + W17
                    totalPoints: handicapValue, // Total starts at handicap (or 0 if toggle off)
                    totalMNPS: 0,
                    isProjected: true
                };
                
                // Only count weeks 15-17 for championship
                const playoffData = seasonData.filter(entry => 
                    entry.roster_id.toString() === rosterId && 
                    entry.week >= playoffStartWeek && 
                    entry.week <= Math.min(playoffEndWeek, currentWeekNumber)
                );
                
                playoffData.forEach(entry => {
                    championshipStats[rosterId].weeks[entry.week] = {
                        points: entry.points,
                        mnps: entry.mnps,
                        isTop: entry.isTop,
                        isHighest: false // Initialize
                    };
                    championshipStats[rosterId].playoffWeeksTotal += entry.points;
                    championshipStats[rosterId].totalPoints += entry.points; // Add playoff week points to total
                    championshipStats[rosterId].totalMNPS += entry.mnps;
                });
            });
            
            // Highlight highest scores for each week
            const highestScores = {};
            Object.entries(championshipStats).forEach(([rosterId, data]) => {
                for (let week = playoffStartWeek; week <= Math.min(playoffEndWeek, currentWeekNumber); week++) {
                    if (data.weeks[week]) {
                        const weekPoints = data.weeks[week].points;
                        if (!highestScores[week] || weekPoints > highestScores[week].points) {
                            highestScores[week] = { points: weekPoints, rosterId };
                        }
                    }
                }
            });
            
            // Mark the highest scores
            Object.entries(championshipStats).forEach(([rosterId, data]) => {
                for (let week = playoffStartWeek; week <= Math.min(playoffEndWeek, currentWeekNumber); week++) {
                    if (data.weeks[week] && data.weeks[week].points === highestScores[week]?.points) {
                        data.weeks[week].isHighest = true;
                    }
                }
            });
            
            // Sort by total points (Reg Szn Avg + playoff weeks)
            return Object.entries(championshipStats)
                .sort(([, a], [, b]) => b.totalPoints - a.totalPoints);
        }
        
        // For projected season before week 15, show current top teams with their current stats
        if (isProjectedSeason) {
            topTeams.forEach(team => {
                const rosterId = team.rosterId;
                const regSeasonAvg = team.regSeasonAvg || 0;
                const handicapValue = includeHandicap ? regSeasonAvg : 0;
                championshipStats[rosterId] = {
                    teamName: teamNames[rosterId],
                    regSeasonAvg: regSeasonAvg, // Always store the actual value for display
                    regularSeasonAverageMNPS: team.regularSeasonMNPS / Math.max(1, seasonData.filter(entry => 
                        entry.roster_id.toString() === rosterId && entry.week <= currentWeekNumber && entry.week <= 14
                    ).length), // Calculate average based on games played
                    weeks: {},
                    playoffWeeksTotal: 0,
                    totalPoints: handicapValue, // Total starts at handicap (or 0 if toggle off)
                    totalMNPS: team.regularSeasonMNPS,
                    isProjected: true
                };
                
                // Show current week data if available (for preview)
                const teamData = seasonData.filter(entry => 
                    entry.roster_id.toString() === rosterId && entry.week <= currentWeekNumber && entry.week <= 14
                );
                
                teamData.forEach(entry => {
                    championshipStats[rosterId].weeks[entry.week] = {
                        points: entry.points,
                        mnps: entry.mnps,
                        isTop: entry.isTop
                    };
                });
            });
            
            // Sort by total points (which is just Reg Szn Avg before playoffs start)
            return Object.entries(championshipStats)
                .sort(([, a], [, b]) => b.totalPoints - a.totalPoints);
        }
        
        // For completed seasons, get actual playoff weeks data for top teams with Reg Szn Avg handicap
        // Playoff weeks are typically 15-17, but can vary by season
        
        // First, initialize all top teams with their Reg Szn Avg
        topRosterIds.forEach(rosterId => {
            const teamData = topTeams.find(team => team.rosterId === rosterId);
            const regSeasonAvg = teamData?.regSeasonAvg || 0;
            const handicapValue = includeHandicap ? regSeasonAvg : 0;
            championshipStats[rosterId] = {
                teamName: teamNames[rosterId],
                regSeasonAvg: regSeasonAvg, // Always store the actual value for display
                regularSeasonAverageMNPS: teamData?.regularSeasonMNPS ? teamData.regularSeasonMNPS / (teamData.regularSeasonWeekCount || 14) : 0,
                weeks: {},
                playoffWeeksTotal: 0,
                totalPoints: handicapValue, // Total starts at handicap (or 0 if toggle off)
                totalMNPS: 0
            };
        });
        
        seasonData.forEach(entry => {
            if (entry.week < playoffStartWeek || entry.week > playoffEndWeek) return;
            
            const rosterId = entry.roster_id.toString();
            if (!topRosterIds.includes(rosterId)) return;
            
            championshipStats[rosterId].weeks[entry.week] = {
                points: entry.points,
                mnps: entry.mnps,
                isTop: true // Treat all as top for scoring
            };
            championshipStats[rosterId].playoffWeeksTotal += entry.points;
            championshipStats[rosterId].totalPoints += entry.points; // Add to Reg Szn Avg base
            championshipStats[rosterId].totalMNPS += entry.mnps;
        });

        // Highlight only the highest score for each week
        Object.values(championshipStats).forEach(team => {
            for (let week = playoffStartWeek; week <= playoffEndWeek; week++) {
                if (team.weeks[week]) {
                    const weekData = team.weeks[week];
                    weekData.isHighest = false; // Initialize as not highest
                }
            }
        });

        // Determine highest scores for each week
        const highestScores = {};
        Object.entries(championshipStats).forEach(([rosterId, data]) => {
            for (let week = playoffStartWeek; week <= playoffEndWeek; week++) {
                if (data.weeks[week]) {
                    const weekPoints = data.weeks[week].points;
                    if (!highestScores[week] || weekPoints > highestScores[week].points) {
                        highestScores[week] = { points: weekPoints, rosterId };
                    }
                }
            }
        });

        // Mark the highest scores
        Object.entries(championshipStats).forEach(([rosterId, data]) => {
            for (let week = playoffStartWeek; week <= playoffEndWeek; week++) {
                if (data.weeks[week] && data.weeks[week].points === highestScores[week].points) {
                    data.weeks[week].isHighest = true; // Mark as highest
                }
            }
        });

        // Sort by total points (Reg Szn Avg + playoff weeks), not MNPS
        return Object.entries(championshipStats)
            .sort(([, a], [, b]) => b.totalPoints - a.totalPoints);
    };

    // Only calculate these if we have data
    const topTeams = seasonData.length > 0 ? getTopTeamsRegularSeasonByMNPS() : [];
    const championshipData = seasonData.length > 0 ? getChampionshipData(topTeams, useRegSeasonHandicap) : [];
    const champion = championshipData.length > 0 ? championshipData[0] : null;

    // Playoff clinch status (lock badge). Only meaningful while regular-season weeks remain.
    // Computed from live standings on every render: a team is locked when fewer than the number of
    // playoff spots can still catch it. The in-progress week is treated as not final, so a clinch
    // is never shown early; a finished week counts as final once Sleeper rolls to the next week.
    const clinchStatuses = (() => {
        if (!isProjectedSeason || currentWeekNumber >= 15 || seasonData.length === 0) return {};
        const completedWeeks = getCompletedWeeks({ nflState, season: selectedSeason, currentWeekNumber });
        const totals = buildTeamTotals(seasonData, completedWeeks, Object.keys(teamNames || {}));
        return computeClinchStatus(totals, {
            weeksRemaining: getWeeksRemaining(completedWeeks),
            qualifiers: getQualifierCount(leagueType),
            multiplier: getMNPSMultiplier(selectedSeason)
        });
    })();

    // Week finality for display (live / provisional markers, champion badge). Completed seasons are
    // always final. For the current season, a week is final once Sleeper's NFL state has moved past
    // it; if that state is unavailable the latest week with points counts as still in progress.
    const lastFinalWeek = isProjectedSeason
        ? getLastFinalWeek({ nflState, season: selectedSeason, currentWeekNumber })
        : 17;
    const liveWeek = isProjectedSeason && currentWeekNumber > lastFinalWeek ? currentWeekNumber : null;
    const isWeekLive = (week) => liveWeek !== null && week === liveWeek;
    // Week 17 is final (or the season is a completed one), so the champion is decided.
    const championDecided = !isProjectedSeason || lastFinalWeek >= 17;
    const showChampion = championDecided;
    const showLeader = isProjectedSeason && !championDecided && currentWeekNumber >= 15;
    const regularSeasonHasLiveWeek = liveWeek !== null && liveWeek <= 14;
    const liveTotalsNote = regularSeasonHasLiveWeek ? 'Includes Week ' + liveWeek + ', which is still in progress' : undefined;

    // Organize team data with sorting capability
    const organizeTeamData = () => {
        const teamStats = {};
        
        // Regular season is always weeks 1-14, regardless of current week
        // This ensures playoff weeks (15-17) are never included in regular season stats
        const maxWeek = 14;
        
        // Initialize team data
        seasonData.forEach(entry => {
            if (entry.week > maxWeek) return;
            
            const rosterId = entry.roster_id.toString();
            if (!teamStats[rosterId]) {
                teamStats[rosterId] = {
                    teamName: teamNames[rosterId],
                    weeklyData: {},
                    totalPoints: 0,
                    totalMNPS: 0,
                    topCount: 0,  // Add counter for top finishes
                    regularSeasonGames: 0 // Track number of games for average calculation
                };
            }
            
            teamStats[rosterId].weeklyData[entry.week] = {
                points: entry.points,
                mnps: entry.mnps,
                isTop: entry.isTop,
                appliedSubs: entry.appliedSubs || []
            };
            
            teamStats[rosterId].totalPoints += entry.points;
            teamStats[rosterId].totalMNPS += entry.mnps;
            teamStats[rosterId].regularSeasonGames += 1; // Increment game count
            if (entry.isTop) {
                teamStats[rosterId].topCount += 1;  // Increment top counter
            }
        });

        // Ensure teams appear even if there is no weekly data yet (e.g., pre-draft)
        Object.keys(teamNames || {}).forEach((rid) => {
            const rosterId = rid.toString();
            if (!teamStats[rosterId]) {
                teamStats[rosterId] = {
                    teamName: teamNames[rosterId],
                    weeklyData: {},
                    totalPoints: 0,
                    totalMNPS: 0,
                    topCount: 0,
                    regularSeasonGames: 0
                };
            }
        });

        // Calculate average MNPS for each team
        Object.values(teamStats).forEach(team => {
            team.regularSeasonAverageMNPS = team.regularSeasonGames > 0 ? (team.totalMNPS / team.regularSeasonGames) : 0; // Calculate MNPS average
        });

        return teamStats;
    };

    const sortData = (data, sortConfig) => {
        const sortedEntries = Object.entries(data).sort((a, b) => {
            if (sortConfig.key === 'teamName') {
                return sortConfig.direction === 'asc' 
                    ? a[1].teamName.localeCompare(b[1].teamName)
                    : b[1].teamName.localeCompare(a[1].teamName);
            }
            
            if (sortConfig.key === 'totalPoints' || 
                sortConfig.key === 'totalMNPS' || 
                sortConfig.key === 'topCount') {  // Add sorting for topCount
                return sortConfig.direction === 'asc'
                    ? a[1][sortConfig.key] - b[1][sortConfig.key]
                    : b[1][sortConfig.key] - a[1][sortConfig.key];
            }
            
            // Sort by specific week
            if (sortConfig.key.startsWith('week')) {
                const weekNum = parseInt(sortConfig.key.split('_')[1]);
                const aValue = a[1].weeklyData[weekNum]?.points || 0;
                const bValue = b[1].weeklyData[weekNum]?.points || 0;
                return sortConfig.direction === 'asc' ? aValue - bValue : bValue - aValue;
            }
            
            return 0;
        });
        
        return sortedEntries;
    };

    const handleSort = (key) => {
        setSortConfig(prevConfig => ({
            key,
            direction: prevConfig.key === key && prevConfig.direction === 'desc' ? 'asc' : 'desc'
        }));
    };

    const getSortIcon = (key) => {
        if (sortConfig.key !== key) return '↕️';
        return sortConfig.direction === 'desc' ? '↓' : '↑';
    };

    const teamData = organizeTeamData();
    const sortedTeams = sortData(teamData, sortConfig);
    
    // Regular season table always shows weeks 1-14, regardless of current week
    // This ensures playoff weeks (15-17) are never shown in the regular season table
    const weekNumbers = (() => {
        // Get weeks that have actual data, but only weeks 1-14 (regular season)
        const weeksWithData = seasonData.length > 0 
            ? [...new Set(seasonData.map(entry => entry.week))]
                .filter(week => week <= 14) // Only regular season weeks
                .sort((a, b) => a - b)
            : [];
        
        // For projected seasons, show weeks 1-14 that have data
        // For completed seasons, always show weeks 1-14
        if (weeksWithData.length > 0) {
            return weeksWithData;
        } else {
            // If no data yet, show all weeks 1-14
            return Array.from({ length: 14 }, (_, i) => i + 1);
        }
    })();


    return (
        <div className={`fantasy-dashboard-wrapper ${isDarkMode ? 'dark-mode' : ''}`}>
            <div className="fantasy-dashboard">
                <h1>Fantasy Football MNPS Dashboard</h1>
                
                <div className="league-type-selector">
                    <label>
                        League Type:
                        <div className="league-toggle">
                            <button 
                                className={leagueType === 'redraft' ? 'active' : ''}
                                onClick={() => {
                                    setLeagueType('redraft');
                                    localStorage.setItem('leagueType', 'redraft');
                                }}
                                disabled={loading && loadingProgress < 100}
                            >
                                Redraft
                            </button>
                            <button 
                                className={leagueType === 'dynasty' ? 'active' : ''}
                                onClick={() => {
                                    setLeagueType('dynasty');
                                    localStorage.setItem('leagueType', 'dynasty');
                                }}
                                disabled={loading && loadingProgress < 100}
                            >
                                Dynasty
                            </button>
                        </div>
                    </label>
                </div>
                
                <div className="season-selector">
                    <label>
                        Select Season:
                        <select 
                            value={selectedSeason} 
                            onChange={(e) => {
                                setSelectedSeason(e.target.value);
                                localStorage.setItem('selectedSeason', e.target.value);
                            }}
                            className="season-select"
                            disabled={loading && loadingProgress < 100}
                        >
                            <option value="2026">2026 Season (0.0653)</option>
                            <option value="2025">2025 Season (0.0653)</option>
                            <option 
                                value="2024" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2024 Season (0.0653) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                            <option 
                                value="2023" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2023 Season (0.082) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                            <option 
                                value="2022" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2022 Season (0.082) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                            <option 
                                value="2021" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2021 Season (0.082) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                            <option 
                                value="2020" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2020 Season (0.082) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                            <option 
                                value="2019" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2019 Season (0.082) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                            <option 
                                value="2018" 
                                disabled={leagueType === 'dynasty'}
                                style={leagueType === 'dynasty' ? { color: '#888888' } : {}}
                            >
                                2018 Season (0.082) {leagueType === 'dynasty' ? '(Not Available)' : ''}
                            </option>
                        </select>
                    </label>
                    {loading && loadingProgress < 100 && (
                        <div className="loading-progress">
                            <div 
                                className="progress-bar" 
                                style={{ width: `${loadingProgress}%` }}
                            />
                            <div className="progress-text">
                                Loading... {Math.round(loadingProgress)}%
                            </div>
                        </div>
                    )}
                    {error && <div className="error-message">{error}</div>}
                    <div className="refresh-controls">
                        <button 
                            onClick={() => triggerSmoothRefresh()}
                            className="refresh-button"
                            disabled={(loading && loadingProgress < 100) || isRefreshing}
                        >
                            {isRefreshing ? '🔄 Refreshing...' : '🔄 Refresh Data'}
                        </button>
                    </div>
                </div>

                {loading ? (
                    <div className="loading-container">
                        <div className="loading-spinner"></div>
                        <p>Loading {selectedSeason} season data...</p>
                    </div>
                ) : error ? (
                    <div className="error-container">
                        <p>{error}</p>
                        <button onClick={() => triggerSmoothRefresh()}>
                            {isRefreshing ? 'Retrying...' : 'Retry'}
                        </button>
                    </div>
                ) : (
                    <>
                        <h2 className="playoff-header">
                            {isProjectedSeason && currentWeekNumber >= 15
                                ? `Playoff Championship - Weeks 15-17 (May the Best Team Win!)`
                                : isProjectedSeason
                                ? `Current Playoff Picture - Top ${leagueType === 'dynasty' ? '4' : '5'} MNPS Leaders (Rolling Preview)`
                                : `Championship Playoffs - Top ${leagueType === 'dynasty' ? '4' : '5'} MNPS Qualifiers (Weeks 15-17)`}
                        </h2>
                        
                        {/* Regular Season Average Handicap Toggle */}
                        <div className="handicap-toggle-container">
                            <label className="handicap-toggle-label">
                                <input
                                    type="checkbox"
                                    checked={useRegSeasonHandicap}
                                    onChange={(e) => {
                                        setUseRegSeasonHandicap(e.target.checked);
                                        localStorage.setItem('useRegSeasonHandicap', e.target.checked.toString());
                                    }}
                                    className="handicap-toggle-checkbox"
                                />
                                <span className="handicap-toggle-slider"></span>
                                <span className="handicap-toggle-text">
                                    Reg Szn Avg Handicap {useRegSeasonHandicap ? 'ON' : 'OFF'}
                                </span>
                            </label>
                            <span className="handicap-toggle-hint">
                                {useRegSeasonHandicap 
                                    ? 'Total = Reg Szn Avg + Playoff Weeks' 
                                    : 'Total = Playoff Weeks Only'}
                            </span>
                        </div>
                        
                        <div className="playoff-data">
                            <div className="table-wrapper">
                                <table className="playoff-table">
                                    <thead>
                                        <tr>
                                            <th>Team</th>
                                            {useRegSeasonHandicap && (
                                                <th className="reg-szn-avg-col">Reg Szn Avg</th>
                                            )}
                                            {isProjectedSeason && currentWeekNumber >= 15 ? (
                                                <>
                                                    {[15, 16, 17].map(week => (
                                                        <th key={week} className={isWeekLive(week) ? 'live-week' : ''}>
                                                            W{week}{isWeekLive(week) ? ' (Live)' : ''}
                                                        </th>
                                                    ))}
                                                </>
                                            ) : isProjectedSeason ? (
                                                <>
                                                    <th>Last</th>
                                                    <th>Best</th>
                                                    <th>Average</th>
                                                </>
                                            ) : (
                                                <>
                                                    <th>W15</th>
                                                    <th>W16</th>
                                                    <th>W17</th>
                                                </>
                                            )}
                                            <th className={isProjectedSeason && currentWeekNumber >= 15 && liveWeek !== null && liveWeek >= 15 ? 'provisional-total' : ''}>
                                                Total{isProjectedSeason && currentWeekNumber >= 15 && liveWeek !== null && liveWeek >= 15 ? ' (Live)' : ''}
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {championshipData.map(([rosterId, data]) => (
                                            <tr key={rosterId} className={showChampion && rosterId === champion?.[0] ? 'champion-row' : ''}>
                                                <td className="team-name">
                                                    {data.teamName}
                                                    {clinchStatuses[rosterId]?.status === 'clinched' && (
                                                        <span className="clinch-lock" title="Clinched playoff berth" aria-label="Clinched playoff berth" role="img">🔒</span>
                                                    )}
                                                    {showChampion && rosterId === champion?.[0] && 
                                                        <span className="champion-badge">🏆 Champion</span>
                                                    }
                                                    {showLeader && rosterId === champion?.[0] && (
                                                        <span
                                                            className="leading-badge"
                                                            title={liveWeek !== null ? 'Provisional: Week ' + liveWeek + ' is still in progress' : 'Provisional until Week 17 is final'}
                                                        >
                                                            Leading
                                                        </span>
                                                    )}
                                                </td>
                                                {useRegSeasonHandicap && (
                                                    <td className="reg-szn-avg-col">
                                                        <div className="points">{data.regSeasonAvg.toFixed(2)}</div>
                                                    </td>
                                                )}
                                                {isProjectedSeason && currentWeekNumber >= 15 ? (
                                                    [15, 16, 17].map(week => (
                                                        <td 
                                                            key={week} 
                                                            className={[
                                                                data.weeks[week] && data.weeks[week].isHighest ? 'top-6' : '',
                                                                isWeekLive(week) ? 'provisional' : ''
                                                            ].join(' ').trim()}
                                                            title={isWeekLive(week) ? 'Week ' + week + ' is live: scores and highlight are provisional' : undefined}
                                                        >
                                                            {data.weeks[week] ? (
                                                                <div className="points">
                                                                    {data.weeks[week].points.toFixed(2)}
                                                                </div>
                                                            ) : '-'}
                                                        </td>
                                                    ))
                                                ) : isProjectedSeason ? (
                                                    <>
                                                        <td className="last-week">
                                                            {(() => {
                                                                const lastWeek = Math.max(...Object.keys(data.weeks).map(Number));
                                                                const weekData = data.weeks[lastWeek];
                                                                return weekData ? (
                                                                    <div className="points">
                                                                        {weekData.points.toFixed(2)}
                                                                    </div>
                                                                ) : '-';
                                                            })()}
                                                        </td>
                                                        <td className="best-performance">
                                                            {(() => {
                                                                const weekData = Object.values(data.weeks);
                                                                const bestWeek = weekData.reduce((best, current) => {
                                                                    return current.points > best.points ? current : best;
                                                                }, { points: 0 });
                                                                return (
                                                                    <div className="points">
                                                                        {bestWeek.points.toFixed(2)}
                                                                    </div>
                                                                );
                                                            })()}
                                                        </td>
                                                        <td className="season-average">
                                                            {(() => {
                                                                const totalGames = Object.keys(data.weeks).length;
                                                                const avgPoints = totalGames > 0 ? (data.regSeasonAvg || 0) : 0;
                                                                return (
                                                                    <div className="points">
                                                                        {avgPoints.toFixed(2)}
                                                                    </div>
                                                                );
                                                            })()}
                                                        </td>
                                                    </>
                                                ) : (
                                                    [15, 16, 17].map(week => (
                                                        <td 
                                                            key={week} 
                                                            className={[
                                                                data.weeks[week] && data.weeks[week].isHighest ? 'top-6' : '',
                                                                isWeekLive(week) ? 'provisional' : ''
                                                            ].join(' ').trim()}
                                                            title={isWeekLive(week) ? 'Week ' + week + ' is live: scores and highlight are provisional' : undefined}
                                                        >
                                                            {data.weeks[week] ? (
                                                                <div className="points">
                                                                    {data.weeks[week].points.toFixed(2)}
                                                                </div>
                                                            ) : '-'}
                                                        </td>
                                                    ))
                                                )}
                                                <td className="total-points playoff-total">
                                                    {data.totalPoints.toFixed(2)}
                                                </td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>

                        <h2 className="season-header">Regular Season Results (Weeks 1-14)</h2>
                        <div className="season-data">
                            <div className="table-wrapper">
                                <table className="season-table">
                                    <thead>
                                        <tr>
                                            <th className="sticky-col sortable" onClick={() => handleSort('teamName')}>
                                                Team {getSortIcon('teamName')}
                                            </th>
                                            {weekNumbers.map(week => {
                                                const isCurrentWeek = week === currentWeekNumber;
                                                const weekLive = isWeekLive(week);
                                                const weekLabel = weekLive ? '(Live)' : isCurrentWeek && isProjectedSeason ? '(Final)' : isCurrentWeek ? '(Current)' : '';
                                                return (
                                                    <th 
                                                        key={week} 
                                                        className={'sortable' + (weekLive ? ' live-week' : '')}
                                                        onClick={() => handleSort(`week_${week}`)}
                                                        title={weekLive ? 'Week in progress: scores, MNPS and top finishes are provisional' : undefined}
                                                    >
                                                        Week {week} {weekLabel} {getSortIcon(`week_${week}`)}
                                                    </th>
                                                );
                                            })}
                                            <th 
                                                className={'total-col sortable' + (regularSeasonHasLiveWeek ? ' provisional-total' : '')}
                                                onClick={() => handleSort('topCount')}
                                                title={liveTotalsNote}
                                            >
                                                Top {leagueType === 'dynasty' ? '5s' : '6s'} {getSortIcon('topCount')}{regularSeasonHasLiveWeek ? ' (Live)' : ''}
                                            </th>
                                            <th 
                                                className={'total-col sortable' + (regularSeasonHasLiveWeek ? ' provisional-total' : '')}
                                                onClick={() => handleSort('totalPoints')}
                                                title={liveTotalsNote}
                                            >
                                                Total Points {getSortIcon('totalPoints')}{regularSeasonHasLiveWeek ? ' (Live)' : ''}
                                            </th>
                                            <th 
                                                className={'total-col sortable' + (regularSeasonHasLiveWeek ? ' provisional-total' : '')}
                                                onClick={() => handleSort('totalMNPS')}
                                                title={liveTotalsNote}
                                            >
                                                Total MNPS {getSortIcon('totalMNPS')}{regularSeasonHasLiveWeek ? ' (Live)' : ''}
                                            </th>
                                        </tr>
                                    </thead>
                                    <tbody>
                                        {sortedTeams.map(([rosterId, data]) => (
                                            <tr key={rosterId}>
                                                <td className="sticky-col">{data.teamName}</td>
                                                {weekNumbers.map(week => {
                                                    const weekData = data.weeklyData[week];
                                                    const shouldShowTop = weekData && weekData.isTop;
                                                    const weekLive = isWeekLive(week);
                                                    
                                                    return (
                                                        <td 
                                                            key={week} 
                                                            className={(shouldShowTop ? 'top-6' : '') + (weekLive ? ' provisional' : '')}
                                                            title={weekLive ? 'Week ' + week + ' is live: score' + (shouldShowTop ? ' and top finish' : '') + ' provisional' : undefined}
                                                        >
                                                            {weekData ? (
                                                                <>
                                                                    <div className="points">
                                                                        {weekData.points.toFixed(2)}
                                                                    </div>
                                                                    <div className="mnps">
                                                                        {weekData.mnps.toFixed(2)}
                                                                    </div>
                                                                </>
                                                            ) : '-'}
                                                        </td>
                                                    );
                                                })}
                                                <td className="total-col top-count">
                                                    {data.topCount}
                                                </td>
                                                <td className="total-col">{data.totalPoints.toFixed(2)}</td>
                                                <td className="total-col mnps-total">{data.totalMNPS.toFixed(2)}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}

export default FantasyDashboard;
